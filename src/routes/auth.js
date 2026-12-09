import { Router } from "express";
import {
  authConfigured,
  consumeOAuthState,
  createSession,
  destroySession,
  exchangeHackClubCode,
  startOAuth,
  upsertUser,
  requireCsrf,
  userRoles,
} from "../auth.js";
import { nowIso, randomId, safeReturnTo, setFlash } from "../utils.js";

export function authRoutes({ store, config, notifier }) {
  const router = Router();
  const attempts = new Map();
  const rateLimit = (req, res, next) => {
    const key = `${req.ip}:${req.path}`; const now = Date.now();
    const recent = (attempts.get(key) || []).filter((time) => now - time < 60_000);
    if (recent.length >= 30) return res.status(429).send("Too many authentication attempts. Try again shortly.");
    recent.push(now); attempts.set(key, recent); return next();
  };

  router.get("/login", rateLimit, async (req, res) => {
    const returnTo = safeReturnTo(req.query.return_to, "/explore");
    const forceReauth = req.forceReauth || req.query.reauth === "1";
    if (req.user && !forceReauth) return res.redirect(returnTo);
    if (authConfigured(config)) return res.redirect(await startOAuth(store, config, returnTo, { forceReauth }));
    res.status(503).render("auth/setup", {
      title: "Sign in setup",
      returnTo,
      devAuthBypass: config.devAuthBypass,
    });
  });

  router.get("/callback", rateLimit, async (req, res) => {
    const oauthState = await consumeOAuthState(store, req.query.state);
    if (req.query.error && oauthState?.purpose === "cq_nps") {
      return res.status(400).type("text/plain").send("Hack Club sign-in was cancelled.");
    }
    if (req.query.error) {
      return res.status(400).render("error", {
        title: "Sign in cancelled",
        message: String(req.query.error_description || req.query.error),
      });
    }
    if (!oauthState || !req.query.code) {
      return res.status(400).render("error", {
        title: "Sign in expired",
        message: "Please start the Hack Club sign-in again.",
      });
    }
    try {
      const profile = await exchangeHackClubCode(config, String(req.query.code), oauthState, fetch, { requireEmail: oauthState.purpose !== "cq_nps" });
      if (oauthState.purpose === "cq_nps") {
        const slackId = String(profile.slack_id || "").trim();
        if (!/^U[A-Z0-9]+$/i.test(slackId)) return res.status(422).type("text/plain").send("Your Hack Club Auth account does not have a Slack ID.");
        const destination = new URL("https://forms.hackclub.com/ysws-cq-nps");
        destination.searchParams.set("slackid", slackId);
        return res.redirect(destination.toString());
      }
      const user = await upsertUser(store, config, profile);
      await createSession(store, config, res, user.id);
      if (user.cqChannelInviteState === "pending" || (user.cqChannelInviteState === "invited" && !user.cqChannelWelcomeSentAt)) {
        try { await notifier?.inviteToCq?.(user); }
        catch (error) { req.app.locals.logger.error("CQ channel invite failed", error); }
      }
      setFlash(res, "success", `Welcome to CQ, ${user.name}.`);
      const programSettings = await store.get("setting", "program");
      if (programSettings?.loginNotice) setFlash(res, "success", programSettings.loginNotice);
      res.redirect(safeReturnTo(oauthState.return_to, "/explore"));
    } catch (error) {
      req.app.locals.logger.error("Hack Club Auth callback failed", error);
      if (oauthState.purpose === "cq_nps") return res.status(502).type("text/plain").send("Hack Club Auth did not complete successfully. Please try again.");
      res.status(502).render("error", {
        title: "Could not sign you in",
        message: "Hack Club Auth did not complete successfully. Please try again.",
      });
    }
  });

  router.post("/logout", requireCsrf, async (req, res) => {
    await destroySession(store, config, req, res);
    res.redirect("/");
  });

  router.post("/dev-login", rateLimit, async (req, res) => {
    if (!config.devAuthBypass) return res.sendStatus(404);
    const timestamp = nowIso();
    const email = String(req.body.email || "radio-maker@example.com").trim().toLowerCase();
    const name = String(req.body.name || "Radio Maker").trim().slice(0, 100);
    const users = await store.list("user");
    const existing = users.find((user) => user.email === email);
    const id = existing?.id ?? randomId("user_");
    const roles = config.adminEmails.includes(email)
      ? ["participant", "admin"]
      : [...new Set(["participant", ...userRoles(existing || {}).filter((role) => role !== "participant")])];
    await store.put("user", id, {
      id,
      hackClubId: existing?.hackClubId ?? `dev!${id}`,
      email,
      name,
      firstName: existing?.firstName ?? "Admin",
      lastName: existing?.lastName ?? "Radio",
      birthday: existing?.birthday ?? "2009-01-01",
      addressLine1: existing?.addressLine1 ?? "1 Test Road",
      addressLine2: existing?.addressLine2 ?? "",
      city: existing?.city ?? "Hobart",
      region: existing?.region ?? "Tasmania",
      postalCode: existing?.postalCode ?? "7000",
      addressCountry: existing?.addressCountry ?? "Australia",
      slackId: existing?.slackId ?? "UDEVLOCAL",
      verificationStatus: "verified",
      yswsEligible: true,
      hertz: existing?.hertz ?? 200,
      roles,
      role: roles.includes("admin") ? "admin" : "participant",
      createdAt: existing?.createdAt ?? timestamp,
      updatedAt: timestamp,
    });
    await createSession(store, config, res, id);
    res.redirect(safeReturnTo(req.body.return_to, "/explore"));
  });

  return router;
}
