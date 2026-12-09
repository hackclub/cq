import assert from "node:assert/strict";
import crypto from "node:crypto";
import test from "node:test";
import request from "supertest";
import { createApp } from "../src/app.js";
import { getConfig } from "../src/config.js";
import { createSlackNotifier } from "../src/slack.js";
import { LocalEncryptedStore } from "../src/store.js";

function fixture() {
  const config = getConfig({
    nodeEnv: "test", slackBotToken: "xoxb-test", slackCqChannelId: "C123456",
    slackSigningSecret: "signing-test", dataEncryptionKey: Buffer.alloc(32, 3).toString("base64"),
  });
  const store = new LocalEncryptedStore(config, { memory: true });
  const calls = [];
  let inviteError = null;
  let kickError = null;
  const notifier = createSlackNotifier(config, store, async (url, options) => {
    const method = url.split("/").pop();
    calls.push({ method, body: JSON.parse(options.body) });
    const error = method === "conversations.invite" ? inviteError : method === "conversations.kick" ? kickError : null;
    if (error) return new Response(JSON.stringify({ ok: false, error }), { status: 200 });
    return new Response(JSON.stringify({ ok: true, channel: { id: "D123456" }, ts: "123.456" }), { status: 200 });
  });
  const user = { id: "user_1", name: "Maker", email: "maker@example.com", slackId: "U123456", cqChannelInviteState: "pending" };
  return { config, store, calls, notifier, user, setInviteError: (value) => { inviteError = value; }, setKickError: (value) => { kickError = value; } };
}

test("a new account is invited once, receives a leave button, and keeps its state", async () => {
  const f = fixture();
  await f.store.put("user", f.user.id, f.user);
  const result = await f.notifier.inviteToCq(f.user);
  assert.equal(result.notification, "sent");
  assert.deepEqual(f.calls.map((call) => call.method), ["conversations.invite", "conversations.open", "chat.postMessage"]);
  assert.equal(f.calls[2].body.blocks[1].elements[0].action_id, "cq_leave_channel");
  assert.equal((await f.store.get("user", f.user.id)).cqChannelInviteState, "invited");
  assert.ok((await f.store.get("user", f.user.id)).cqChannelWelcomeSentAt);
  await f.notifier.inviteToCq(f.user);
  assert.equal(f.calls.length, 3);
});

test("backfill wording is used, and an existing channel member receives no added DM", async () => {
  const f = fixture();
  await f.store.put("user", f.user.id, { ...f.user, cqChannelInviteState: null });
  await f.notifier.inviteToCq(f.user, { backfill: true });
  assert.match(f.calls[2].body.text, /signed up for CQ before/);
  const other = { ...f.user, id: "user_2", slackId: "U654321", cqChannelInviteState: null };
  await f.store.put("user", other.id, other);
  f.setInviteError("already_in_channel");
  assert.equal((await f.notifier.inviteToCq(other, { backfill: true })).skipped, "already_member");
  assert.equal(f.calls.filter((call) => call.method === "chat.postMessage").length, 1);
});

test("a signed leave click removes its Slack user and logs the leave; invalid signatures are rejected", async () => {
  const f = fixture();
  await f.store.put("user", f.user.id, { ...f.user, cqChannelInviteState: "invited" });
  const app = await createApp({ config: f.config, store: f.store, slackNotifier: f.notifier, logger: { info() {}, error() {} } });
  const payload = { type: "block_actions", user: { id: f.user.slackId }, channel: { id: "D123456" }, message: { ts: "123.456" }, actions: [{ action_id: "cq_leave_channel" }] };
  const body = new URLSearchParams({ payload: JSON.stringify(payload) }).toString();
  const timestamp = String(Math.floor(Date.now() / 1000));
  const signature = `v0=${crypto.createHmac("sha256", f.config.slackSigningSecret).update(`v0:${timestamp}:${body}`).digest("hex")}`;
  await request(app).post("/slack/actions").set("Content-Type", "application/x-www-form-urlencoded").set("X-Slack-Request-Timestamp", timestamp).set("X-Slack-Signature", "v0=invalid").send(body).expect(401);
  await request(app).post("/slack/actions").set("Content-Type", "application/x-www-form-urlencoded").set("X-Slack-Request-Timestamp", timestamp).set("X-Slack-Signature", signature).send(body).expect(200);
  for (let attempt = 0; attempt < 20 && !(await f.store.get("user", f.user.id)).cqChannelLeftAt; attempt++) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.ok((await f.store.get("user", f.user.id)).cqChannelLeftAt);
  assert.deepEqual(f.calls.find((call) => call.method === "conversations.kick").body, { channel: "C123456", user: "U123456" });
  assert.equal((await f.store.list("audit")).filter((entry) => entry.action === "cq.channel.left").length, 1);
});

test("failed removal does not record a leave", async () => {
  const f = fixture();
  await f.store.put("user", f.user.id, { ...f.user, cqChannelInviteState: "invited" });
  f.setKickError("not_in_channel");
  await assert.rejects(f.notifier.leaveCq(f.user.slackId), /not_in_channel/);
  assert.equal((await f.store.get("user", f.user.id)).cqChannelLeftAt, undefined);
});
