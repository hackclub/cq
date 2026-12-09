import { getConfig } from "../src/config.js";
import { createSlackNotifier } from "../src/slack.js";
import { createStore } from "../src/store.js";

const apply = process.argv.includes("--apply");
if (process.argv.some((argument) => !["--apply"].includes(argument))) {
  console.error("Usage: node scripts/sync-cq-channel.js [--apply]");
  process.exit(2);
}

const config = getConfig();
if (!config.airtablePat || !config.airtableBaseId) {
  console.error("Set AIRTABLE_PAT and AIRTABLE_BASE_ID for the platform data before syncing.");
  process.exit(2);
}
if (apply && (!config.slackBotToken || !config.slackCqChannelId || !config.slackSigningSecret)) {
  console.error("Set SLACK_BOT_TOKEN, SLACK_CQ_CHANNEL_ID, and SLACK_SIGNING_SECRET before applying.");
  process.exit(2);
}

const store = await createStore(config);
const users = await store.list("user");
const candidates = users.filter((user) =>
  /^U[A-Z0-9]+$/i.test(user.slackId || "")
  && !user.banned && !user.mergedIntoUserId && !user.cqChannelLeftAt
  && (!user.cqChannelInviteState || user.cqChannelInviteState === "pending"
    || (user.cqChannelInviteState === "invited" && !user.cqChannelWelcomeSentAt)));

console.info(`${candidates.length} eligible CQ account(s) out of ${users.length}.`);
if (!apply) {
  console.info("Dry run. Pass --apply to invite members and send their DMs.");
} else {
  const notifier = createSlackNotifier(config, store);
  const counts = { invited: 0, already_member: 0, failed: 0, skipped: 0 };
  for (const [index, user] of candidates.entries()) {
    try {
      const result = await notifier.inviteToCq(user, { backfill: true });
      if (result.invited && result.notification === "sent") counts.invited += 1;
      else if (result.invited) counts.failed += 1;
      else if (result.skipped === "already_member") counts.already_member += 1;
      else counts.skipped += 1;
    } catch (error) {
      counts.failed += 1;
      console.error(`Failed to sync ${user.id}: ${error.message}`);
    }
    if (index < candidates.length - 1) await new Promise((resolve) => setTimeout(resolve, 1250));
  }
  console.info(counts);
  if (counts.failed) process.exitCode = 1;
}
