import { nowIso, randomId, publicUrl } from "./utils.js";
import { writeAudit } from "./audit.js";

export function createSlackNotifier(config, store, fetchImpl = fetch) {
  const configured = () => Boolean(config.slackBotToken);

  async function slackRequest(method, body) {
    const response = await fetchImpl(`https://slack.com/api/${method}`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${config.slackBotToken}`,
        "Content-Type": "application/json; charset=utf-8",
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(10_000),
    });
    const result = await response.json();
    if (!response.ok || !result.ok) throw new Error(result.error || `Slack returned ${response.status}.`);
    return result;
  }

  async function directMessageChannel(channel) {
    if (!String(channel).startsWith("U")) return channel;
    const result = await slackRequest("conversations.open", { users: channel });
    if (!result.channel?.id) throw new Error("Slack did not return a direct-message channel.");
    return result.channel.id;
  }

  async function post(channel, text, blocks = null) {
    if (!configured() || !channel) return { skipped: true };
    const directChannel = await directMessageChannel(channel);
    return slackRequest("chat.postMessage", {
      channel: directChannel,
      text,
      ...(Array.isArray(blocks) ? { blocks } : {}),
      unfurl_links: false,
      unfurl_media: false,
    });
  }

  async function deliver({ userId = null, channel, kind, text, blocks = null, entityId = null }) {
    const notification = {
      id: randomId("notice_"),
      userId,
      channel,
      kind,
      text,
      blocks,
      entityId,
      status: "pending",
      error: null,
      createdAt: nowIso(),
      updatedAt: nowIso(),
    };
    try {
      const result = await post(channel, text, blocks);
      notification.status = result.skipped ? "skipped" : "sent";
      notification.slackTimestamp = result.ts ?? null;
      if (!result.skipped) console.info("slack_notification", { kind, entityId, status: notification.status });
    } catch (error) {
      notification.status = "failed";
      notification.error = error.message;
      console.error("slack_notification", { kind, entityId, status: "failed", error: error.message });
    }
    notification.updatedAt = nowIso();
    try {
      await store.put("notification", notification.id, notification);
    } catch {
      // A notification audit-write failure must not roll back the project or order event.
    }
    return notification;
  }

  async function userMessage(user, kind, text, entityId) {
    return deliver({ userId: user.id, channel: user.slackId, kind, text, entityId });
  }

  async function saveChannelState(user, fields) {
    const current = await store.get("user", user.id);
    if (!current) return null;
    const updated = { ...current, ...fields, updatedAt: nowIso() };
    await store.put("user", user.id, updated);
    return updated;
  }

  async function inviteToCq(user, { backfill = false } = {}) {
    if (!configured() || !config.slackCqChannelId || !config.slackSigningSecret) return { skipped: "not_configured" };
    if (!/^U[A-Z0-9]+$/i.test(user.slackId || "") || user.banned || user.mergedIntoUserId) return { skipped: "ineligible" };
    return store.withLock(`cq-channel:${user.id}`, async () => {
      let current = await store.get("user", user.id);
      if (!current || current.cqChannelLeftAt || current.cqChannelInviteState === "left" || current.cqChannelInviteState === "already_member") return { skipped: "already_handled" };
      if (!backfill && !["pending", "invited"].includes(current.cqChannelInviteState)) return { skipped: "not_new_signup" };
      if (current.cqChannelInviteState === "invited" && current.cqChannelWelcomeSentAt) return { skipped: "already_handled" };

      const source = current.cqChannelInviteState === "invited"
        ? current.cqChannelInviteSource || "signup"
        : backfill ? "backfill" : "signup";
      if (current.cqChannelInviteState !== "invited") {
        try {
          await slackRequest("conversations.invite", { channel: config.slackCqChannelId, users: current.slackId });
        } catch (error) {
          if (error.message !== "already_in_channel") throw error;
          await saveChannelState(current, { cqChannelInviteState: "already_member", cqChannelJoinedAt: nowIso() });
          return { skipped: "already_member" };
        }
        current = await saveChannelState(current, {
          cqChannelInviteState: "invited", cqChannelInviteSource: source, cqChannelJoinedAt: nowIso(),
        });
        await writeAudit(store, current, {
          action: "cq.channel.invited", entityType: "user", entityId: current.id,
          summary: `Added ${current.name} to #cq`, metadata: { source },
        });
      }

      const text = source === "backfill"
        ? "You were added to #cq because you signed up for CQ before. You can leave the channel whenever you want."
        : "Welcome to CQ! You were added to #cq. You can leave the channel whenever you want.";
      const blocks = [
        { type: "section", text: { type: "mrkdwn", text } },
        { type: "actions", elements: [{ type: "button", action_id: "cq_leave_channel", text: { type: "plain_text", text: "Leave #cq" }, style: "danger" }] },
      ];
      const notice = await deliver({ userId: current.id, channel: current.slackId, kind: "cq.channel.welcome", text, blocks });
      if (notice.status === "sent") await saveChannelState(current, { cqChannelWelcomeSentAt: nowIso() });
      return { invited: true, notification: notice.status };
    });
  }

  async function leaveCq(slackUserId, message = {}) {
    if (!configured() || !config.slackCqChannelId) throw new Error("CQ channel is not configured.");
    const users = await store.list("user");
    const user = users.find((candidate) => candidate.slackId === slackUserId && !candidate.mergedIntoUserId);
    if (!user) throw new Error("No CQ account matches this Slack member.");
    return store.withLock(`cq-channel:${user.id}`, async () => {
      const current = await store.get("user", user.id);
      if (current.cqChannelLeftAt) return { alreadyLeft: true };
      await slackRequest("conversations.kick", { channel: config.slackCqChannelId, user: slackUserId });
      await saveChannelState(current, { cqChannelInviteState: "left", cqChannelLeftAt: nowIso() });
      await writeAudit(store, current, {
        action: "cq.channel.left", entityType: "user", entityId: current.id,
        summary: `${current.name} left #cq`, metadata: { source: "dm_button" },
      });
      if (/^D[A-Z0-9]+$/i.test(message.channel || "") && /^\d+\.\d+$/.test(message.ts || "")) {
        try {
          await slackRequest("chat.update", {
            channel: message.channel, ts: message.ts,
            text: "You left #cq. You can rejoin from Slack whenever you want.",
            blocks: [{ type: "section", text: { type: "mrkdwn", text: "You left #cq. You can rejoin from Slack whenever you want." } }],
          });
        } catch (error) { console.error("cq_channel_message_update_failed", error); }
      }
      return { left: true };
    });
  }

  async function securityRecipients() {
    // Routine organizer activity belongs in the operations log, not in a
    // person's DMs. A direct recipient remains a fallback for installations
    // that have not configured the operations channel yet.
    if (config.slackAdminChannelId) return [config.slackAdminChannelId];
    if (config.slackSecurityUserId) return [config.slackSecurityUserId];
    const users = await store.list("user");
    return [...new Set(users
      .filter((user) => config.adminEmails.includes(String(user.email || "").toLowerCase()))
      .map((user) => user.slackId)
      .filter(Boolean))];
  }

  return {
    configured,
    inviteToCq,
    leaveCq,
    async broadcastMessage(users, { text, blocks, entityId }) {
      const recipients = users.filter((user) => user?.slackId);
      const results = new Array(recipients.length);
      let cursor = 0;
      const workers = Array.from({ length: Math.min(5, recipients.length) }, async () => {
        while (cursor < recipients.length) {
          const index = cursor;
          cursor += 1;
          const user = recipients[index];
          results[index] = await deliver({
            userId: user.id, channel: user.slackId, kind: "admin.broadcast", text, blocks, entityId,
          });
        }
      });
      await Promise.all(workers);
      return results;
    },
    async securityAlert(actor, { method, path, status, description = null }) {
      const recipients = await securityRecipients();
      if (!recipients.length) return { skipped: true };
      const outcome = status >= 200 && status < 400 ? "completed" : "was rejected or failed";
      const detail = description || `${method} ${path}`;
      const text = `🔐 *CQ security alert*\n${actor?.name || actor?.id || "Unknown organizer"} ${outcome} an organizer action: ${detail}.\nHTTP ${status}`;
      const results = await Promise.all(recipients.map((channel) => deliver({
        userId: actor?.id || null, channel, kind: "security.organizer_action", text,
      })));
      return { recipients: results.length, results };
    },
    projectSubmitted(user, project) {
      return userMessage(
        user,
        "project.submitted",
        `📡 *${project.title}* has been shipped! We’ll message you when there’s an update.\n${publicUrl(config, `/app/projects/${project.id}`)}`,
        project.id,
      );
    },
    fundingSubmitted(user, project, request) {
      return userMessage(user, "funding.submitted", `🧰 Your hardware funding request for *${project.title}* ($${Number(request.requestedUsd ?? request.requestedHertz ?? 0).toFixed(2)}) is in the CQ review queue.`, request.id);
    },
    fundingDecision(user, project, request) {
      const messages = {
        approved: `✅ Funding for *${project.title}* was approved for $${Number(request.review?.approvedUsd ?? request.review?.approvedHertz ?? 0).toFixed(2)}. We’ll message you when it has been issued.`,
        changes_requested: `🛠️ Your funding request for *${project.title}* needs changes.${request.review?.noteToMaker ? `\n> ${request.review.noteToMaker}` : ""}`,
        rejected: `⛔ Funding for *${project.title}* was declined.${request.review?.noteToMaker ? `\n> ${request.review.noteToMaker}` : ""}`,
      };
      return userMessage(user, `funding.${request.status}`, messages[request.status] ?? `There is an update on funding for *${project.title}*.`, request.id);
    },
    fundingIssued(user, project, request) {
      return userMessage(user, "funding.issued", `🎉 $${Number(request.review?.approvedUsd ?? request.review?.approvedHertz ?? 0).toFixed(2)} in funding for *${project.title}* has been issued. You can now build, document your progress, and ship the finished project.`, request.id);
    },
    projectDecision(user, project, event, review = {}) {
      const messages = {
        "review.approved": project.track === "software"
          ? `✅ *${project.title}* was approved! Open CQ to see the review and any hertz awarded for approved time.`
          : `✅ *${project.title}* passed its final build review! Great work shipping it — approved build time has been added to your Hertz balance.`,
        "review.changes": `🛠️ *${project.title}* was returned for changes.${review.note_to_maker ? `\n> ${review.note_to_maker}` : ""}`,
        "review.rejected": `⛔ Oh no! Unfortunately, *${project.title}* was denied. ${review.note_to_maker ? `\n> ${review.note_to_maker}` : ""}`,
        "review.reverted": `↩️ The decision on *${project.title}* was reverted. Any reward from that decision has been removed while it is reconsidered.`,
        "review.requeued": `🔁 *${project.title}* is back in the review queue for a fresh look.`,
        "review.reopened": `🔁 *${project.title}* has been reopened so you can continue working and ship it again when ready.`,
        "review.fraud": `🛡️ An additional integrity check finished for *${project.title}*. The CQ organizers will follow up if anything is needed.`,
      };
      return userMessage(user, event, messages[event] ?? `There is an update on *${project.title}*.`, project.id);
    },
    orderPurchased(user, order) {
      return userMessage(
        user,
        "order.purchased",
        `🛒 Order *${order.id}* was received for ${order.total} hertz. We’ll message you again when its fulfilment status changes.`,
        order.id,
      );
    },
    orderUpdated(user, order) {
      const tracking = order.trackingUrl ? `\nTrack it: ${order.trackingUrl}` : "";
      return userMessage(user, `order.${order.status}`, `📦 Order *${order.id}* is now *${order.status}*.${tracking}`, order.id);
    },
    adminPurchase(user, order) {
      if (!config.slackAdminChannelId) return Promise.resolve({ skipped: true });
      return deliver({
        channel: config.slackAdminChannelId,
        kind: "admin.order.purchased",
        text: `🛒 New CQ order *${order.id}* from ${user.name} (${user.email}) for ${order.total} hertz.\n${publicUrl(config, "/admin/orders")}`,
        entityId: order.id,
      });
    },
  };
}
