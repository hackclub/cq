import crypto from "node:crypto";
import { Router, raw } from "express";

export function verifySlackSignature(secret, body, timestamp, signature) {
  const seconds = Number(timestamp);
  if (!secret || !Buffer.isBuffer(body) || !Number.isInteger(seconds) || Math.abs(Date.now() / 1000 - seconds) > 300) return false;
  const expected = `v0=${crypto.createHmac("sha256", secret).update(`v0:${timestamp}:`).update(body).digest("hex")}`;
  const actual = String(signature || "");
  return actual.length === expected.length && crypto.timingSafeEqual(Buffer.from(actual), Buffer.from(expected));
}

export function slackActionRoutes({ config, notifier, logger = console }) {
  const router = Router();
  router.post("/", raw({ type: "application/x-www-form-urlencoded", limit: "64kb" }), (req, res) => {
    if (!verifySlackSignature(config.slackSigningSecret, req.body, req.get("x-slack-request-timestamp"), req.get("x-slack-signature"))) {
      return res.sendStatus(401);
    }
    let payload;
    try { payload = JSON.parse(new URLSearchParams(req.body.toString("utf8")).get("payload") || ""); }
    catch { return res.sendStatus(400); }
    if (payload.type !== "block_actions" || !payload.actions?.some((action) => action.action_id === "cq_leave_channel") || !/^U[A-Z0-9]+$/i.test(payload.user?.id || "")) {
      return res.sendStatus(400);
    }
    res.status(200).json({});
    Promise.resolve().then(() => notifier.leaveCq(payload.user.id, {
      channel: payload.channel?.id,
      ts: payload.message?.ts,
    })).catch((error) => logger.error("CQ channel leave failed", error));
  });
  return router;
}
