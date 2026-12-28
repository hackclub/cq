import { Router } from "express";
import multer from "multer";
import { hasPermission, requireOrganizer, requirePermission, requireCsrf, roleDefinitions, userRoles } from "../auth.js";
import { writeAudit } from "../audit.js";
import { nowIso, randomId, setFlash } from "../utils.js";
import { ANALYTICS_RANGES, buildAnalytics } from "../analytics.js";
import { formatUsd, grantProgramValue, makerFundingSummaries, orderProgramValue } from "../order-funding.js";

function sortNewest(items) {
  return [...items].sort((a, b) => String(b.updatedAt || b.createdAt).localeCompare(String(a.updatedAt || a.createdAt)));
}

function shippedSubmissions(submissions, projectId) {
  return sortNewest(submissions.filter((item) => item.projectId === projectId && !["withdrawn", "error"].includes(item.phase)));
}

const DEFAULT_FEEDBACK_BLOCKS = {
  blocks: [
    { type: "section", text: { type: "mrkdwn", text: "hello! if you have a minute, could you please share some feedback about cq? less than 10% of people who signed up have started a project, and i'd like to know why, and what i need to improve. thanks!" } },
    { type: "actions", elements: [{ type: "button", text: { type: "plain_text", text: "share feedback", emoji: true }, style: "primary", url: "https://cq.hackclub.com/api/cq-nps", action_id: "cq_feedback" }] },
    { type: "context", elements: [{ type: "mrkdwn", text: "your feedback will be used to help improve the platform and program. <https://cq.hackclub.com/api/nps-optout|opt out of optional messages>" }] },
  ],
};

const MESSAGE_PRESETS = [
  { id: "feedback", label: "CQ feedback request", payload: DEFAULT_FEEDBACK_BLOCKS },
  { id: "start_project", label: "Start your first project", payload: { blocks: [
    { type: "section", text: { type: "mrkdwn", text: "hello! you signed up for cq but haven't started a project yet. if anything is getting in the way, we'd love to help you get building." } },
    { type: "actions", elements: [{ type: "button", text: { type: "plain_text", text: "start a project", emoji: true }, style: "primary", url: "https://cq.hackclub.com/app/projects/new", action_id: "cq_start_project" }] },
    { type: "context", elements: [{ type: "mrkdwn", text: "<https://cq.hackclub.com/api/nps-optout|opt out of optional messages>" }] },
  ] } },
  { id: "post_devlog", label: "Post a project update", payload: { blocks: [
    { type: "section", text: { type: "mrkdwn", text: "how's your cq project going? post a devlog with what you've built so far and your Hackatime progress." } },
    { type: "actions", elements: [{ type: "button", text: { type: "plain_text", text: "open my projects", emoji: true }, style: "primary", url: "https://cq.hackclub.com/app/projects", action_id: "cq_post_devlog" }] },
    { type: "context", elements: [{ type: "mrkdwn", text: "<https://cq.hackclub.com/api/nps-optout|opt out of optional messages>" }] },
  ] } },
  { id: "ship_project", label: "Ship your project", payload: { blocks: [
    { type: "section", text: { type: "mrkdwn", text: "your cq project has progress but hasn't been shipped yet. when the demo, source, and devlogs are ready, submit it for review." } },
    { type: "actions", elements: [{ type: "button", text: { type: "plain_text", text: "open my projects", emoji: true }, style: "primary", url: "https://cq.hackclub.com/app/projects", action_id: "cq_ship_project" }] },
    { type: "context", elements: [{ type: "mrkdwn", text: "<https://cq.hackclub.com/api/nps-optout|opt out of optional messages>" }] },
  ] } },
  { id: "announcement", label: "Blank announcement", payload: { blocks: [
    { type: "section", text: { type: "mrkdwn", text: "write your announcement here" } },
    { type: "context", elements: [{ type: "mrkdwn", text: "<https://cq.hackclub.com/api/nps-optout|opt out of optional messages>" }] },
  ] } },
];

function buildMessageAudiences(users, projects, journals, submissions) {
  const slackUsers = users.filter((user) => !user.mergedIntoUserId && !user.optionalCommunicationsOptOutAt && /^U[A-Z0-9]+$/i.test(String(user.slackId || "")));
  const eligibleUsers = slackUsers.filter((user) => {
    const roles = Array.isArray(user.roles) ? user.roles : [user.role || "participant"];
    return roles.every((role) => role === "participant");
  });
  const projectUserIds = new Set(projects.map((project) => project.userId));
  const projectById = new Map(projects.map((project) => [project.id, project]));
  const devlogUserIds = new Set(journals.map((journal) => projectById.get(journal.projectId)?.userId).filter(Boolean));
  const submittedUserIds = new Set(submissions.filter((submission) => !["withdrawn", "error"].includes(submission.phase)).map((submission) => projectById.get(submission.projectId)?.userId || submission.userId).filter(Boolean));
  return {
    no_project: { label: "Signed up without a project", users: eligibleUsers.filter((user) => !projectUserIds.has(user.id)) },
    project_no_devlog: { label: "Started a project without a devlog", users: eligibleUsers.filter((user) => projectUserIds.has(user.id) && !devlogUserIds.has(user.id)) },
    devlog_not_submitted: { label: "Posted a devlog without submitting", users: eligibleUsers.filter((user) => devlogUserIds.has(user.id) && !submittedUserIds.has(user.id)) },
    submitted: { label: "Submitted a project", users: eligibleUsers.filter((user) => submittedUserIds.has(user.id)) },
    all: { label: "All signed-up Slack users", users: eligibleUsers },
    admins: { label: "Administrators only", users: slackUsers.filter((user) => userRoles(user).includes("admin")) },
  };
}

function messageRecipients(users) {
  return users
    .filter((user) => !user.mergedIntoUserId && !user.optionalCommunicationsOptOutAt && /^U[A-Z0-9]+$/i.test(String(user.slackId || "")))
    .sort((a, b) => String(a.name || a.email).localeCompare(String(b.name || b.email)));
}

function sessionIsActive(session) {
  return !session.revokedAt && new Date(session.expiresAt).getTime() > Date.now();
}

async function recordProgramFunding(store, id, entry) {
  const existing = await store.get("program_funding", id);
  await store.put("program_funding", id, { id, ...existing, ...entry, updatedAt: nowIso() });
}

async function revokeSessions(store, sessions, actor) {
  const revokedAt = nowIso();
  for (const session of sessions.filter(sessionIsActive)) {
    await store.put("session", session.id, {
      ...session,
      revokedAt,
      revokedBy: actor.id,
    });
  }
  return sessions.filter(sessionIsActive).length;
}

function journalsForReview(submission, journals) {
  if (Array.isArray(submission.journalSnapshots)) return structuredClone(submission.journalSnapshots);
  const projectJournals = journals.filter((item) => item.projectId === submission.projectId);
  if (submission.journalIds?.length) {
    const included = new Set(submission.journalIds);
    return projectJournals.filter((item) => included.has(item.id));
  }
  return projectJournals.filter((item) => !submission.createdAt || String(item.createdAt || "") <= submission.createdAt);
}

function reviewMinutes(journals) {
  return Math.round(journals.reduce((sum, item) => sum + Math.max(0, Number(item.minutes) || 0), 0));
}

function trackedTime(seconds) {
  const value = Math.max(0, Number(seconds) || 0);
  if (value < 60) return `${Math.round(value)} sec`;
  const minutes = Math.round((value / 60) * 100) / 100;
  if (minutes < 60) return `${minutes} min`;
  const roundedMinutes = Math.round(value / 60);
  const hours = Math.floor(roundedMinutes / 60);
  const remainder = roundedMinutes % 60;
  return remainder ? `${hours} hr ${remainder} min` : `${hours} hr`;
}

export function buildHackatimeDiagnostics(project, journals, hackatime) {
  const linkedNames = Array.isArray(project.hackatimeProjects) ? project.hackatimeProjects : [];
  const baseline = project.hackatimeBaseline || {};
  const snapshotJournal = journals.find((journal) => journal.hackatimeSnapshot && Object.keys(journal.hackatimeSnapshot).length);
  const comparison = snapshotJournal?.hackatimeSnapshot || baseline;
  const available = new Map((hackatime.projects || []).map((item) => [item.name, item]));
  const projects = linkedNames.map((name) => {
    const current = available.get(name);
    const baselineSeconds = Math.max(0, Number(baseline[name]) || 0);
    const comparisonSeconds = Math.max(0, Number(comparison[name]) || 0);
    const currentSeconds = current ? Math.max(0, Number(current.totalSeconds) || 0) : null;
    const unloggedSeconds = currentSeconds === null ? null : Math.max(0, currentSeconds - comparisonSeconds);
    return {
      name,
      baselineSeconds,
      baselineMinutes: Math.round((baselineSeconds / 60) * 100) / 100,
      baselineLabel: trackedTime(baselineSeconds),
      comparisonLabel: trackedTime(comparisonSeconds),
      currentLabel: currentSeconds === null ? "Unavailable" : trackedTime(currentSeconds),
      unloggedSeconds,
      unloggedLabel: unloggedSeconds === null ? "Unavailable" : trackedTime(unloggedSeconds),
      mostRecentHeartbeat: current?.mostRecentHeartbeat || null,
      languages: current?.languages || [],
    };
  });
  const snapshots = journals
    .filter((journal) => journal.hackatimeSnapshot && Object.keys(journal.hackatimeSnapshot).length)
    .map((journal) => ({
      id: journal.id,
      title: journal.title || "Project update",
      entryDate: journal.entryDate,
      minutes: Math.max(0, Number(journal.minutes) || 0),
      values: linkedNames.map((name) => ({ name, label: trackedTime(journal.hackatimeSnapshot[name]) })),
    }));
  const status = !linkedNames.length ? "not-linked"
    : !hackatime.configured ? "unavailable"
      : !hackatime.connected ? "disconnected"
        : hackatime.error || "current";
  const totalsAvailable = projects.every((item) => item.unloggedSeconds !== null);
  const unloggedSeconds = totalsAvailable ? projects.reduce((sum, item) => sum + item.unloggedSeconds, 0) : null;
  return {
    status,
    account: hackatime.account || null,
    connectedAt: hackatime.connectedAt || null,
    fetchedAt: hackatime.fetchedAt || null,
    selectionUpdatedAt: project.hackatimeSelectionUpdatedAt || null,
    comparisonJournal: snapshotJournal || null,
    projects,
    snapshots,
    unloggedLabel: unloggedSeconds === null ? "Unavailable" : trackedTime(unloggedSeconds),
  };
}

function projectForReview(submission, currentProject) {
  if (submission.projectSnapshot) return structuredClone(submission.projectSnapshot);
  const payload = submission.payload || {};
  return {
    ...currentProject,
    title: payload.title || currentProject.title,
    description: payload.description || currentProject.description,
    repoUrl: payload.repo_url || currentProject.repoUrl,
    demoUrl: payload.demo_url || currentProject.demoUrl,
    thumbnailUrl: payload.thumbnail_url || currentProject.thumbnailUrl,
    track: payload.track || currentProject.track,
    projectType: payload.meta?.["Project type"] || currentProject.projectType,
    radioRelevance: payload.meta?.["Ham radio relevance"] || currentProject.radioRelevance,
    hackatimeProjects: payload.hackatime_projects || currentProject.hackatimeProjects || [],
    aiStatement: payload.meta?.["AI statement"] || currentProject.aiStatement,
  };
}

export function adminRoutes({ store, config, ariClient, hackatimeClient, githubClient, cdnClient, notifier }) {
  const router = Router();
  router.use(requireOrganizer);
  router.post("/session/verify", requireCsrf, async (req, res) => {
    if (!req.session) return res.sendStatus(401);
    const verifiedAt = nowIso();
    await store.put("session", req.session.id, { ...req.session, organizerVerifiedAt: verifiedAt });
    req.app.locals.logger.info(`${req.user.id} acknowledged the organizer confidentiality notice`);
    await writeAudit(store, req.user, {
      action: "organizer.session_verified", entityType: "session", entityId: req.session.id,
      summary: "Acknowledged the organizer confidentiality notice.", metadata: { verifiedAt },
    });
    res.redirect("/admin");
  });
  router.use((req, res, next) => {
    if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)) return next();
    res.once('finish', () => {
      const outcome = res.statusCode >= 200 && res.statusCode < 400 ? "completed" : `failed with HTTP ${res.statusCode}`;
      req.app.locals.logger.info(`${req.user.id} ${outcome} admin action: ${req.method} ${req.originalUrl}`);
      notifier.securityAlert?.(req.user, {
        method: req.method, path: req.originalUrl, status: res.statusCode,
        description: res.locals.securityAlertDescription || null,
      }).catch(() => {});
    });
    next();
  });
  const productImageUpload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 8 * 1024 * 1024, files: 1 },
    fileFilter: (req, file, callback) => callback(null, ["image/jpeg", "image/png", "image/webp", "image/gif"].includes(file.mimetype)),
  });

  router.post("/uploads/images", requirePermission("shop.manage"), productImageUpload.single("image"), requireCsrf, async (req, res) => {
    if (!req.file) return res.status(422).json({ error: "Choose a JPG, PNG, WebP, or GIF image." });
    try {
      const image = await uploadProductImage(cdnClient, req.file);
      return res.json({ image });
    } catch (error) {
      req.app.locals.logger.error("Shop image upload failed", { name: error.name, code: error.Code || error.code, message: error.message, bucketConfigured: Boolean(cdnClient?.configured?.()) });
      return res.status(503).json({ error: error.message || "The image upload failed." });
    }
  });

  router.get("/", async (req, res) => {
    const canUsers = hasPermission(req.user, "users.manage");
    const canReview = hasPermission(req.user, "projects.review");
    const canOrders = hasPermission(req.user, "orders.manage");
    const canShop = hasPermission(req.user, "shop.manage");
    const [users, projects, orders, submissions, deliveries, products, fundingRequests] = await Promise.all([
      canUsers ? store.list("user") : [], canReview ? store.list("project") : [], canOrders ? store.list("order") : [],
      canReview ? store.list("submission") : [], canUsers ? store.list("delivery") : [], canShop ? store.list("product") : [],
      canReview ? store.list("funding_request") : [],
    ]);
    res.render("admin/index", {
      title: "Admin dashboard",
      stats: {
        users: users.length,
        activeProjects: projects.filter((item) => !["archived", "approved"].includes(item.status)).length,
        pendingReviews: submissions.filter((item) => !item.decision && !["withdrawn", "error"].includes(item.phase)).length,
        pendingFunding: fundingRequests.filter((item) => ["submitted", "under_review", "second_pass", "approved_internal"].includes(item.status)).length,
        openOrders: orders.filter((item) => !["fulfilled", "cancelled"].includes(item.status)).length,
      },
      recentProjects: sortNewest(projects).slice(0, 8),
      recentOrders: sortNewest(orders).slice(0, 8),
      deliveries: sortNewest(deliveries).slice(0, 8),
      lowStock: products.filter((item) => item.stock <= 10).sort((a, b) => a.stock - b.stock),
      reviewMode: ariClient.configured() ? "Ari sync + local review" : "Local review",
    });
  });

  router.get("/settings", requirePermission("users.manage"), async (req, res) => {
    const launchGate = await store.get("setting", "launch_gate") || { enabled: false, message: "Coming soon", until: "" };
    const program = await store.get("setting", "program") || {};
    res.render("admin/settings", { title: "Organizer settings", launchGate, program });
  });

  router.get("/analytics", requirePermission("users.manage"), async (req, res) => {
    const requestedDays = Number(req.query.days);
    const days = ANALYTICS_RANGES.includes(requestedDays) ? requestedDays : 30;
    const [users, projects, journals, submissions, orders, products, ledgers, activityResult, fundingRequests] = await Promise.all([
      store.list("user"), store.list("project"), store.list("journal"), store.list("submission"), store.list("order"),
      store.list("product"), store.list("ledger"),
      store.list("activity").then((records) => ({ records, error: null })).catch((error) => ({ records: [], error: error.message })),
      store.list("funding_request"),
    ]);
    res.render("admin/analytics", {
      title: "Program analytics", days, ranges: ANALYTICS_RANGES,
      analytics: buildAnalytics({ users, projects, journals, submissions, orders, products, ledgers, activities: activityResult.records, fundingRequests }, days),
      activityTracking: {
        ...req.app.locals.activityTracking,
        tablePrefix: config.airtableTablePrefix,
        readError: activityResult.error,
      },
    });
  });

  router.post("/settings", requirePermission("users.manage"), requireCsrf, async (req, res) => {
    const launchGate = { id: "launch_gate", enabled: req.body.launch_gate === "on", message: String(req.body.message || "Coming soon").trim().slice(0, 120), until: String(req.body.until || "").trim().slice(0, 80), updatedAt: nowIso() };
    await store.put("setting", "launch_gate", launchGate);
    await store.put("setting", "program", { id: "program", loginNotice: String(req.body.login_notice || "").trim().slice(0, 500), shopClosed: req.body.shop_closed === "on", shopMessage: String(req.body.shop_message || "").trim().slice(0, 200), submissionsClosed: req.body.submissions_closed === "on", submissionsMessage: String(req.body.submissions_message || "").trim().slice(0, 200), hardwareClosed: req.body.hardware_closed === "on", hardwareMessage: String(req.body.hardware_message || "").trim().slice(0, 200), updatedAt: nowIso() });
    await writeAudit(store, req.user, { action: "settings.launch_gate", entityType: "setting", entityId: "launch_gate", summary: `${launchGate.enabled ? "Enabled" : "Disabled"} the homepage launch gate.`, after: launchGate });
    setFlash(res, "success", "Homepage launch setting saved.");
    res.redirect("/admin/settings");
  });

  router.get("/funding", requirePermission("projects.review"), async (req, res) => {
    const [requests, projects, users] = await Promise.all([store.list("funding_request"), store.list("project"), store.list("user")]);
    const rows = sortNewest(requests).map((request) => ({
      ...request,
      project: projects.find((project) => project.id === request.projectId),
      maker: users.find((user) => user.id === request.userId),
      reviewer: users.find((user) => user.id === request.reviewerId),
    }));
    res.render("admin/funding", { title: "Hardware funding", requests: rows });
  });

  router.get("/funding/:id", requirePermission("projects.review"), async (req, res) => {
    const request = await store.get("funding_request", req.params.id);
    if (!request) return res.sendStatus(404);
    const [project, maker, actions, projects, submissions, grants, orders] = await Promise.all([
      store.get("project", request.projectId), store.get("user", request.userId), store.list("review_action"),
      store.list("project"), store.list("submission"), store.list("funding_request"), store.list("order"),
    ]);
    const grantIssuers = new Set((config.grantIssuerEmails.length ? config.grantIssuerEmails : config.adminEmails));
    const canIssueFunding = grantIssuers.has(String(req.user.email || "").toLowerCase());
    const makerFunding = makerFundingSummaries({ projects, submissions, grants, orders }).get(request.userId);
    res.render("admin/funding-detail", { title: "Hardware funding review", request, project, maker, canIssueFunding, makerFunding, programValue: grantProgramValue(request), formatUsd, actions: sortNewest(actions.filter((item) => item.fundingRequestId === request.id)) });
  });

  router.post("/funding/:id/decision", requirePermission("projects.review"), requireCsrf, async (req, res) => {
    const request = await store.get("funding_request", req.params.id);
    if (!request) return res.sendStatus(404);
    if (!['submitted', 'under_review', 'changes_requested'].includes(request.status)) {
      setFlash(res, "error", "This funding request already has a final decision.");
      return res.redirect(`/admin/funding/${request.id}`);
    }
    const decision = ["approved", "changes", "rejected"].includes(req.body.decision) ? req.body.decision : "";
    const noteToMaker = String(req.body.note_to_maker || "").trim().slice(0, 3000);
    const internalNote = String(req.body.internal_note || "").trim().slice(0, 3000);
    const designChecked = req.body.design_checked === "1";
    const bomChecked = req.body.bom_checked === "1";
    const planChecked = req.body.plan_checked === "1";
    const requested = Math.max(0, Number(request.requestedUsd ?? request.requestedHertz) || 0);
    const bomTotal = Math.round((request.bomItems || []).reduce((sum, item) => sum + (Number(item.quantity) || 0) * (Number(item.unitCost) || 0), 0) * 100) / 100;
    if (Number(req.body.approved_usd ?? req.body.approved_hertz) > requested) {
      setFlash(res, "error", "Approved funding cannot exceed the amount supported by the documented design time.");
      return res.redirect(`/admin/funding/${request.id}`);
    }
    const approvedUsd = Math.min(requested, Math.max(0, Math.round((Number(req.body.approved_usd ?? req.body.approved_hertz) || 0) * 100) / 100));
    if (!decision || (["changes", "rejected"].includes(decision) && noteToMaker.length < 5)) {
      setFlash(res, "error", "Choose a decision and give useful feedback when returning or declining a request.");
      return res.redirect(`/admin/funding/${request.id}`);
    }
    if (decision === "approved" && (!designChecked || !bomChecked || !planChecked || approvedUsd <= 0)) {
      setFlash(res, "error", "Check the design, BOM, and plan, then enter the approved funding amount.");
      return res.redirect(`/admin/funding/${request.id}`);
    }
    if (decision === "approved" && request.bomItems?.length && Math.abs(approvedUsd - bomTotal) > 0.009) {
      setFlash(res, "error", `Approved funding must equal the exact BOM total ($${bomTotal.toFixed(2)}).`);
      return res.redirect(`/admin/funding/${request.id}`);
    }
    const before = structuredClone(request);
    const project = await store.get("project", request.projectId);
    const maker = await store.get("user", request.userId);
    const timestamp = nowIso();
    request.status = "second_pass";
    request.reviewerId = req.user.id; request.reviewerName = req.user.name;
    request.firstPass = { decision, noteToMaker, internalNote, approvedUsd: decision === "approved" ? approvedUsd : 0, criteria: { designChecked, bomChecked, planChecked }, reviewerId: req.user.id, reviewerName: req.user.name, reviewedAt: timestamp };
    request.updatedAt = timestamp;
    await store.put("funding_request", request.id, request);
    await addReviewAction(store, { id: request.id, projectId: request.projectId }, req.user, "funding_first_pass", { fundingRequestId: request.id, decision, noteToMaker, internalNote, approvedUsd });
    await writeAudit(store, req.user, { action: "funding.first_pass", entityType: "funding_request", entityId: request.id, summary: `Completed first pass for hardware funding for ${project?.title || request.projectId}.`, before, after: request, metadata: { decision, approvedUsd } });
    setFlash(res, "success", "First pass saved. A second-pass reviewer must confirm it before the maker is notified.");
    res.redirect(`/admin/funding/${request.id}`);
  });

  router.post("/funding/:id/second-pass", requirePermission("reviews.second_pass"), requireCsrf, async (req, res) => {
    const request = await store.get("funding_request", req.params.id);
    if (!request) return res.sendStatus(404);
    if (request.status !== "second_pass" || !request.firstPass) {
      setFlash(res, "error", "This funding request is not waiting for second pass.");
      return res.redirect(`/admin/funding/${request.id}`);
    }
    if (request.firstPass.reviewerId === req.user.id && !hasPermission(req.user, "users.manage")) {
      setFlash(res, "error", "A different organizer must complete second pass.");
      return res.redirect(`/admin/funding/${request.id}`);
    }
    const decision = ["approved", "changes", "rejected"].includes(req.body.decision) ? req.body.decision : request.firstPass.decision;
    const noteToMaker = String(req.body.note_to_maker || request.firstPass.noteToMaker || "").trim().slice(0, 3000);
    const internalNote = String(req.body.internal_note || "").trim().slice(0, 3000);
    if (Number(req.body.approved_usd ?? req.body.approved_hertz) > Number(request.requestedUsd ?? request.requestedHertz)) {
      setFlash(res, "error", "Approved funding cannot exceed the amount supported by the documented design time.");
      return res.redirect(`/admin/funding/${request.id}`);
    }
    if (["changes", "rejected"].includes(decision) && noteToMaker.length < 5) {
      setFlash(res, "error", "Include useful participant feedback when returning or declining a request.");
      return res.redirect(`/admin/funding/${request.id}`);
    }
    const approvedUsd = decision === "approved" ? Math.min(Math.max(0, Number(request.requestedUsd ?? request.requestedHertz) || 0), Math.max(0, Math.round((Number(req.body.approved_usd ?? request.firstPass.approvedUsd ?? request.firstPass.approvedHertz) || 0) * 100) / 100)) : 0;
    const bomTotal = Math.round((request.bomItems || []).reduce((sum, item) => sum + (Number(item.quantity) || 0) * (Number(item.unitCost) || 0), 0) * 100) / 100;
    if (decision === "approved" && approvedUsd <= 0) {
      setFlash(res, "error", "Enter the approved funding amount.");
      return res.redirect(`/admin/funding/${request.id}`);
    }
    if (decision === "approved" && request.bomItems?.length && Math.abs(approvedUsd - bomTotal) > 0.009) {
      setFlash(res, "error", `Approved funding must equal the exact BOM total ($${bomTotal.toFixed(2)}).`);
      return res.redirect(`/admin/funding/${request.id}`);
    }
    const before = structuredClone(request); const timestamp = nowIso();
    const [project, maker] = await Promise.all([store.get("project", request.projectId), store.get("user", request.userId)]);
    request.status = { approved: "approved_internal", changes: "changes_requested", rejected: "rejected" }[decision];
    request.review = { decision, noteToMaker, internalNote, approvedUsd, criteria: request.firstPass.criteria, firstPass: request.firstPass, secondPass: { reviewerId: req.user.id, reviewerName: req.user.name, reviewedAt: timestamp, note: internalNote } };
    request.secondPass = request.review.secondPass; request.updatedAt = timestamp;
    await store.put("funding_request", request.id, request);
    if (decision === "approved") await recordProgramFunding(store, `grant_${request.id}`, { type: "hardware_grant", sourceId: request.id, projectId: request.projectId, generatedUsd: 0, allocatedUsd: approvedUsd, availableUsd: -approvedUsd, status: "allocated", issued: false });
    if (project) await store.put("project", project.id, {
      ...project,
      status: { approved: "funding_submitted", changes: "funding_changes", rejected: "funding_rejected" }[decision],
      fundedDesignJournalIds: decision === "approved" ? (request.designJournalIds || []) : [],
      updatedAt: timestamp,
    });
    await addReviewAction(store, { id: request.id, projectId: request.projectId }, req.user, `funding_second_pass_${decision}`, { fundingRequestId: request.id, noteToMaker, internalNote, approvedUsd });
    await writeAudit(store, req.user, { action: `funding.second_pass.${decision}`, entityType: "funding_request", entityId: request.id, summary: `Completed second pass for hardware funding for ${project?.title || request.projectId}.`, before, after: request, metadata: { decision, approvedUsd } });
    if (decision !== "approved" && maker && project) await notifier.fundingDecision?.(maker, project, request);
    setFlash(res, "success", decision === "approved" ? "Approved internally and submitted for program funding." : "Second pass confirmed and the participant was notified.");
    res.redirect(`/admin/funding/${request.id}`);
  });

  router.post("/funding/:id/approve", requirePermission("projects.review"), requireCsrf, async (req, res) => {
    const grantIssuers = new Set((config.grantIssuerEmails.length ? config.grantIssuerEmails : config.adminEmails));
    if (!grantIssuers.has(String(req.user.email || "").toLowerCase())) {
      setFlash(res, "error", "Only an authorised grant issuer can confirm program funding.");
      return res.redirect(`/admin/funding/${req.params.id}`);
    }
    const result = await store.withLock(`funding:${req.params.id}`, async () => {
      const request = await store.get("funding_request", req.params.id);
      if (!request) return "missing";
      if (request.status !== "approved_internal") return "not_pending";
      const timestamp = nowIso();
      const [project, maker] = await Promise.all([store.get("project", request.projectId), store.get("user", request.userId)]);
      const before = structuredClone(request);
      request.status = "approved";
      request.fundingReceivedAt = timestamp; request.fundingReceivedById = req.user.id; request.updatedAt = timestamp;
      await store.put("funding_request", request.id, request);
      if (project) await store.put("project", project.id, { ...project, status: "funding_approved", updatedAt: timestamp });
      await addReviewAction(store, { id: request.id, projectId: request.projectId }, req.user, "funding_program_approved", { fundingRequestId: request.id });
      await writeAudit(store, req.user, { action: "funding.program_approved", entityType: "funding_request", entityId: request.id, summary: `Confirmed program funding for ${project?.title || request.projectId}.`, before, after: request });
      if (maker && project) await notifier.fundingDecision?.(maker, project, request);
      return "approved";
    });
    if (result === "missing") return res.sendStatus(404);
    if (result === "not_pending") {
      setFlash(res, "error", "This funding request is not awaiting program funding.");
      return res.redirect(`/admin/funding/${req.params.id}`);
    }
    setFlash(res, "success", "Program funding confirmed and the participant was notified.");
    res.redirect(`/admin/funding/${req.params.id}`);
  });

  router.post("/funding/:id/issue", requirePermission("projects.review"), requireCsrf, async (req, res) => {
    const grantIssuers = new Set((config.grantIssuerEmails.length ? config.grantIssuerEmails : config.adminEmails));
    if (!grantIssuers.has(String(req.user.email || "").toLowerCase())) {
      setFlash(res, "error", "Only an authorised grant issuer can issue hardware funding.");
      return res.redirect(`/admin/funding/${req.params.id}`);
    }
    const request = await store.get("funding_request", req.params.id);
    if (!request) return res.sendStatus(404);
    if (request.status !== "approved") {
      setFlash(res, "error", "Only an approved funding request can be marked issued.");
      return res.redirect(`/admin/funding/${request.id}`);
    }
    const timestamp = nowIso(); const project = await store.get("project", request.projectId); const maker = await store.get("user", request.userId);
    const before = structuredClone(request);
    request.status = "issued"; request.issuedAt = timestamp; request.issuedById = req.user.id;
    request.hcbGrantReference = String(req.body.hcb_grant_reference || "").trim().slice(0, 200); request.updatedAt = timestamp;
    await store.put("funding_request", request.id, request);
    await recordProgramFunding(store, `grant_${request.id}`, { status: "issued", issued: true, issuedAt: timestamp, issuedById: req.user.id });
    if (project) await store.put("project", project.id, { ...project, status: "funding_issued", updatedAt: timestamp });
    await writeAudit(store, req.user, { action: "funding.issued", entityType: "funding_request", entityId: request.id, summary: `Marked funding issued for ${project?.title || request.projectId}.`, before, after: request });
    if (maker && project) await notifier.fundingIssued?.(maker, project, request);
    setFlash(res, "success", "Funding marked issued. The maker can now build and ship the finished project.");
    res.redirect(`/admin/funding/${request.id}`);
  });

  router.get("/users", requirePermission("users.manage"), async (req, res) => {
    const [storedUsers, sessions] = await Promise.all([store.list("user"), store.list("session")]);
    const users = sortNewest(storedUsers)
      .map((item) => ({
        ...item,
        roleKeys: userRoles(item),
        activeSessionCount: sessions.filter((session) => session.userId === item.id && sessionIsActive(session)).length,
      }));
    res.render("admin/users", { title: "Manage users", users, roleDefinitions });
  });

  router.post("/users/sessions/revoke-all", requirePermission("users.manage"), requireCsrf, async (req, res) => {
    const count = await revokeSessions(store, await store.list("session"), req.user);
    await writeAudit(store, req.user, {
      action: "sessions.revoked_all", entityType: "session", entityId: "all",
      summary: `Signed everyone out of CQ (${count} active session${count === 1 ? "" : "s"}).`,
      metadata: { count },
    });
    setFlash(res, "success", `Signed everyone out of CQ. ${count} session${count === 1 ? "" : "s"} will require Hack Club Auth again.`);
    res.redirect("/admin/users");
  });

  router.post("/users/:id/sessions/revoke", requirePermission("users.manage"), requireCsrf, async (req, res) => {
    const user = await store.get("user", req.params.id);
    if (!user) return res.sendStatus(404);
    const sessions = (await store.list("session")).filter((session) => session.userId === user.id);
    const count = await revokeSessions(store, sessions, req.user);
    await writeAudit(store, req.user, {
      action: "user.sessions_revoked", entityType: "user", entityId: user.id,
      summary: `Signed ${user.name} out of CQ (${count} active session${count === 1 ? "" : "s"}).`,
      metadata: { count },
    });
    setFlash(res, "success", `${user.name} will need to sign in with Hack Club Auth again.`);
    res.redirect("/admin/users");
  });

  router.post("/users/:id", requirePermission("users.manage"), requireCsrf, async (req, res) => {
    const user = await store.get("user", req.params.id);
    if (!user) return res.sendStatus(404);
    if (req.user.id === user.id && req.body.banned === "on") {
      setFlash(res, "error", "You cannot ban your own account.");
      return res.redirect("/admin/users");
    }
    const before = structuredClone(user);
    const hertzDelta = Number.parseFloat(req.body.hertz_delta || "0");
    if (Number.isFinite(hertzDelta) && hertzDelta !== 0) {
      user.hertz = Math.max(0, Math.round((user.hertz + hertzDelta) * 100) / 100);
    }
    const selected = Array.isArray(req.body.roles) ? req.body.roles : [req.body.roles].filter(Boolean);
    let roles = [...new Set(["participant", ...selected.filter((role) => roleDefinitions[role])])];
    if (config.adminEmails.includes(user.email)) roles = [...new Set([...roles, "admin"])];
    if (user.id === req.user.id && userRoles(req.user).includes("admin")) roles = [...new Set([...roles, "admin"])];
    user.roles = roles;
    user.banned = req.body.banned === "on";
    user.role = roles.includes("admin") ? "admin" : "participant";
    user.updatedAt = nowIso();
    await store.put("user", user.id, user);
    const beforeRoles = new Set(userRoles(before));
    const afterRoles = new Set(userRoles(user));
    const addedRoles = [...afterRoles].filter((role) => !beforeRoles.has(role));
    const removedRoles = [...beforeRoles].filter((role) => !afterRoles.has(role));
    const changes = [
      ...addedRoles.map((role) => `added permission: ${role}`),
      ...removedRoles.map((role) => `removed permission: ${role}`),
      ...(Number.isFinite(hertzDelta) && hertzDelta !== 0 ? [`adjusted hertz by ${hertzDelta}`] : []),
    ];
    const roleLabels = userRoles(user)
      .filter((role) => role !== "participant")
      .map((role) => roleDefinitions[role]?.label || role);
    if (addedRoles.length || removedRoles.length) {
      const verb = addedRoles.includes("admin") ? "Upgraded" : removedRoles.includes("admin") ? "Downgraded" : "Changed roles for";
      res.locals.securityAlertDescription = `${verb} user ${user.name} to: ${roleLabels.join(", ") || "Participant"}`;
    } else if (Number.isFinite(hertzDelta) && hertzDelta !== 0) {
      res.locals.securityAlertDescription = `Adjusted ${user.name}’s Hertz balance by ${hertzDelta}`;
    } else {
      res.locals.securityAlertDescription = `Saved user settings for ${user.name}`;
    }
    req.app.locals.logger.info(`${req.user.id} changed permissions of ${user.id}${changes.length ? ` - ${changes.join("; ")}` : " - no effective change"}`);
    await writeAudit(store, req.user, {
      action: "user.updated", entityType: "user", entityId: user.id,
      summary: `Updated roles or hertz for ${user.name}.`, before, after: user,
      metadata: { hertzDelta: Number.isFinite(hertzDelta) ? hertzDelta : 0 },
    });
    setFlash(res, "success", `${user.name} updated.`);
    res.redirect("/admin/users");
  });

  router.get("/projects", requirePermission("projects.review"), async (req, res) => {
    const [projects, users, submissions] = await Promise.all([
      store.list("project"), store.list("user"), store.list("submission"),
    ]);
    const rows = sortNewest(projects).map((project) => ({
      ...project,
      maker: users.find((user) => user.id === project.userId),
      latestSubmission: sortNewest(submissions.filter((item) => item.projectId === project.id))[0],
    }));
    res.render("admin/projects", { title: "Manage projects", projects: rows });
  });

  router.get("/fraud-review", requirePermission("fraud.review"), async (req, res) => {
    const [projects, users, submissions] = await Promise.all([
      store.list("project"), store.list("user"), store.list("submission"),
    ]);
    const shipped = sortNewest(projects).map((project) => ({ project, submissions: shippedSubmissions(submissions, project.id) }))
      .filter((item) => item.submissions.length);
    const connections = new Map(await Promise.all([...new Set(shipped.map((item) => item.project.userId))]
      .map(async (userId) => [userId, await hackatimeClient.connection(userId)])));
    const rows = shipped.map(({ project, submissions: projectSubmissions }) => ({
      ...project,
      maker: users.find((user) => user.id === project.userId),
      latestSubmission: projectSubmissions[0],
      hackatimeAccount: connections.get(project.userId)?.account || null,
    }));
    res.render("admin/fraud-projects", { title: "Fraud review", projects: rows });
  });

  router.get("/fraud-review/:id", requirePermission("fraud.review"), async (req, res) => {
    const project = await store.get("project", req.params.id);
    if (!project) return res.sendStatus(404);
    const [maker, journals, submissions, hackatime] = await Promise.all([
      store.get("user", project.userId), store.list("journal"), store.list("submission"), hackatimeClient.projects(project.userId),
    ]);
    const projectSubmissions = shippedSubmissions(submissions, project.id);
    if (!projectSubmissions.length) return res.sendStatus(404);
    const projectJournals = journals.filter((item) => item.projectId === project.id && !item.deletedAt).sort((a, b) =>
      String(b.entryDate || "").localeCompare(String(a.entryDate || "")) || String(b.createdAt || "").localeCompare(String(a.createdAt || "")));
    res.render("admin/fraud-project-detail", {
      title: project.title,
      project,
      maker,
      journals: projectJournals,
      submissions: projectSubmissions,
      latestSubmission: projectSubmissions[0],
      hackatimeDiagnostics: buildHackatimeDiagnostics(project, projectJournals, hackatime),
    });
  });

  router.post("/fraud-review/:id/approve", requirePermission("fraud.review"), requireCsrf, async (req, res) => {
    const project = await store.get("project", req.params.id);
    if (!project) return res.sendStatus(404);
    const submissions = shippedSubmissions(await store.list("submission"), project.id);
    const submission = submissions[0];
    if (!submission) return res.sendStatus(404);
    if (submission.fraudReview?.decision === "approved") {
      setFlash(res, "success", "This submission has already passed fraud review.");
      return res.redirect(`/admin/fraud-review/${project.id}`);
    }
    const before = structuredClone(submission);
    const reviewedAt = nowIso();
    submission.fraudReview = {
      decision: "approved",
      reviewerId: req.user.id,
      reviewerName: req.user.name,
      reviewedAt,
    };
    submission.updatedAt = reviewedAt;
    await store.put("submission", submission.id, submission);
    await addReviewAction(store, submission, req.user, "fraud_approved", { decision: "approved" });
    await writeAudit(store, req.user, {
      action: "review.fraud_approved", entityType: "submission", entityId: submission.id,
      summary: `Approved the fraud check for ${project.title}.`, before, after: submission,
      metadata: { projectId: project.id },
    });
    res.locals.securityAlertDescription = `Approved the fraud check for ${project.title}`;
    setFlash(res, "success", "Fraud review approved.");
    return res.redirect(`/admin/fraud-review/${project.id}`);
  });

  router.get("/projects/:id", requirePermission("projects.review"), async (req, res) => {
    const project = await store.get("project", req.params.id);
    if (!project) return res.sendStatus(404);
    const [maker, country, journals, submissions, hackatime] = await Promise.all([
      store.get("user", project.userId),
      store.get("country", project.countryCode),
      store.list("journal"),
      store.list("submission"),
      hackatimeClient.projects(project.userId),
    ]);
    const projectJournals = journals.filter((item) => item.projectId === project.id).sort((a, b) =>
      String(b.entryDate || "").localeCompare(String(a.entryDate || "")) || String(b.createdAt || "").localeCompare(String(a.createdAt || "")));
    res.render("admin/project-detail", {
      title: project.title,
      project,
      maker,
      country,
      journals: projectJournals,
      submissions: sortNewest(submissions.filter((item) => item.projectId === project.id)),
      hackatimeDiagnostics: buildHackatimeDiagnostics(project, projectJournals, hackatime),
    });
  });

  router.post("/projects/:id/hackatime-start", requirePermission("projects.review"), requireCsrf, async (req, res) => {
    const project = await store.get("project", req.params.id);
    if (!project) return res.sendStatus(404);
    const projectName = String(req.body.project_name || "");
    if (!(project.hackatimeProjects || []).includes(projectName)) return res.sendStatus(404);
    const baselineMinutes = Number(req.body.baseline_minutes);
    const reason = String(req.body.reason || "").trim().slice(0, 2000);
    if (!Number.isFinite(baselineMinutes) || baselineMinutes < 0 || baselineMinutes > 100_000) {
      setFlash(res, "error", "Enter a valid non-negative starting total in minutes.");
      return res.redirect(`/admin/projects/${project.id}`);
    }
    if (!reason) {
      setFlash(res, "error", "Explain why the Hackatime tracking start needs to change.");
      return res.redirect(`/admin/projects/${project.id}`);
    }
    const oldBaselineSeconds = Math.max(0, Number(project.hackatimeBaseline?.[projectName]) || 0);
    const newBaselineSeconds = Math.round(baselineMinutes * 60);
    const projectBefore = structuredClone(project);
    const journals = (await store.list("journal"))
      .filter((journal) => journal.projectId === project.id && Number.isFinite(Number(journal.hackatimeSnapshot?.[projectName])))
      .sort((a, b) => String(a.createdAt || a.entryDate || "").localeCompare(String(b.createdAt || b.entryDate || "")));
    const firstJournal = journals[0] || null;
    let creditedMinutesDelta = 0;
    let journalBefore = null;
    if (firstJournal) {
      journalBefore = structuredClone(firstJournal);
      const firstSnapshotSeconds = Math.max(0, Number(firstJournal.hackatimeSnapshot[projectName]) || 0);
      const oldCreditedSeconds = Math.max(0, firstSnapshotSeconds - oldBaselineSeconds);
      const newCreditedSeconds = Math.max(0, firstSnapshotSeconds - newBaselineSeconds);
      creditedMinutesDelta = Math.round(((newCreditedSeconds - oldCreditedSeconds) / 60) * 100) / 100;
      firstJournal.minutes = Math.max(0, Math.round(((Number(firstJournal.minutes) || 0) + creditedMinutesDelta) * 100) / 100);
      firstJournal.hackatimeBaselineAdjustmentMinutes = Math.round(((Number(firstJournal.hackatimeBaselineAdjustmentMinutes) || 0) + creditedMinutesDelta) * 100) / 100;
      firstJournal.updatedAt = nowIso();
      await store.put("journal", firstJournal.id, firstJournal);
    }
    const timestamp = nowIso();
    project.hackatimeBaseline = { ...(project.hackatimeBaseline || {}), [projectName]: newBaselineSeconds };
    project.hackatimeBaselineAdjustedAt = timestamp;
    project.hackatimeBaselineAdjustments = [...(project.hackatimeBaselineAdjustments || []), {
      id: randomId("baseline_"), projectName, oldBaselineSeconds, newBaselineSeconds,
      creditedMinutesDelta, reason, journalId: firstJournal?.id || null,
      adjustedByUserId: req.user.id, adjustedByName: req.user.name, createdAt: timestamp,
    }];
    project.updatedAt = timestamp;
    await store.put("project", project.id, project);
    await writeAudit(store, req.user, {
      action: "project.hackatime_start_adjusted", entityType: "project", entityId: project.id,
      summary: `Changed the Hackatime tracking start for ${projectName}.`, before: projectBefore, after: project,
      metadata: { projectName, oldBaselineSeconds, newBaselineSeconds, creditedMinutesDelta, reason, journalBefore, journalAfter: firstJournal },
    });
    res.locals.securityAlertDescription = `Changed the Hackatime tracking start for ${project.title}/${projectName}`;
    const timeEffect = firstJournal
      ? `${Math.abs(creditedMinutesDelta)} minutes ${creditedMinutesDelta >= 0 ? "added to" : "removed from"} the first devlog.`
      : "No saved devlog snapshot was available to recalculate.";
    setFlash(res, "success", `Tracking start updated. ${timeEffect}`);
    return res.redirect(`/admin/projects/${project.id}`);
  });

  router.post("/projects/:id/time-adjustments", requirePermission("projects.review"), requireCsrf, async (req, res) => {
    const project = await store.get("project", req.params.id);
    if (!project) return res.sendStatus(404);
    const journal = await store.get("journal", String(req.body.journal_id || ""));
    if (!journal || journal.projectId !== project.id) return res.sendStatus(404);
    const minutes = Number(req.body.minutes);
    const reason = String(req.body.reason || "").trim().slice(0, 2000);
    if (!Number.isInteger(minutes) || minutes < 1 || minutes > 1440) {
      setFlash(res, "error", "Enter between 1 and 1,440 whole minutes.");
      return res.redirect(`/admin/projects/${project.id}`);
    }
    if (!reason) {
      setFlash(res, "error", "Explain why this time needs to be added.");
      return res.redirect(`/admin/projects/${project.id}`);
    }
    const before = structuredClone(journal);
    const timestamp = nowIso();
    const adjustment = {
      id: randomId("time_"), minutes, reason,
      addedByUserId: req.user.id, addedByName: req.user.name, createdAt: timestamp,
    };
    journal.minutes = Math.max(0, Number(journal.minutes) || 0) + minutes;
    journal.manualAdjustmentMinutes = Math.max(0, Number(journal.manualAdjustmentMinutes) || 0) + minutes;
    journal.manualTimeAdjustments = [...(journal.manualTimeAdjustments || []), adjustment];
    journal.updatedAt = timestamp;
    await store.put("journal", journal.id, journal);
    await writeAudit(store, req.user, {
      action: "project.time_adjusted", entityType: "journal", entityId: journal.id,
      summary: `Added ${minutes} minutes to ${project.title}.`, before, after: journal,
      metadata: { projectId: project.id, minutes, reason },
    });
    res.locals.securityAlertDescription = `Added ${minutes} minutes to ${project.title}: ${reason}`;
    setFlash(res, "success", `${minutes} minutes added to “${journal.title || "Project update"}”.`);
    return res.redirect(`/admin/projects/${project.id}`);
  });

  router.post("/projects/:id", requirePermission("projects.review"), requireCsrf, async (req, res) => {
    const project = await store.get("project", req.params.id);
    if (!project) return res.sendStatus(404);
    const before = structuredClone(project);
    const previousStatus = project.status;
    if (["building", "submitted", "archived"].includes(req.body.status)) {
      project.status = req.body.status;
    }
    if (previousStatus === "rejected" && project.status === "building") {
      project.isUpdate = true;
      project.updateMessage = project.updateMessage || "Reopened after review feedback.";
    }
    project.updatedAt = nowIso();
    await store.put("project", project.id, project);
    await writeAudit(store, req.user, {
      action: "project.status_updated", entityType: "project", entityId: project.id,
      summary: `Changed ${project.title} from ${previousStatus} to ${project.status}.`, before, after: project,
    });
    if (previousStatus !== project.status) {
      const user = await store.get("user", project.userId);
      const event = { submitted: "review.requeued", building: previousStatus === "rejected" ? "review.reopened" : null }[project.status];
      if (user && event) await notifier.projectDecision(user, project, event);
    }
    setFlash(res, "success", `${project.title} updated.`);
    res.redirect("/admin/projects");
  });

  router.get("/orders", requirePermission("orders.manage"), async (req, res) => {
    const canViewGrants = hasPermission(req.user, "projects.review");
    const [orders, users, grants, projects, submissions] = await Promise.all([
      store.list("order"), store.list("user"),
      canViewGrants ? store.list("funding_request") : Promise.resolve([]),
      canViewGrants ? store.list("project") : Promise.resolve([]),
      canViewGrants ? store.list("submission") : Promise.resolve([]),
    ]);
    const usersById = new Map(users.map((user) => [user.id, user]));
    const projectsById = new Map(projects.map((project) => [project.id, project]));
    const makerFunding = canViewGrants ? makerFundingSummaries({ projects, submissions, grants, orders }) : new Map();
    const entries = [
      ...orders.map((order) => ({
        id: order.id, type: "order", maker: usersById.get(order.userId),
        name: (order.items || []).map((item) => `${item.quantity} × ${item.name}`).join(", ") || order.id,
        status: order.status, finished: ["fulfilled", "cancelled"].includes(order.status),
        amount: `${order.total} hertz`, programValue: orderProgramValue(order), makerFunding: makerFunding.get(order.userId), date: order.createdAt,
        href: `/admin/orders/${encodeURIComponent(order.id)}`,
      })),
      ...grants.filter((grant) => ["approved", "issued"].includes(grant.status)).map((grant) => ({
        id: grant.id, type: "grant", maker: usersById.get(grant.userId),
        name: projectsById.get(grant.projectId)?.title || grant.projectId,
        status: grant.status, finished: grant.status === "issued",
        amount: `$${Number(grant.review?.approvedUsd ?? grant.review?.approvedHertz ?? grant.requestedUsd ?? 0).toFixed(2)} USD`,
        programValue: grantProgramValue(grant), makerFunding: makerFunding.get(grant.userId),
        date: grant.issuedAt || grant.fundingReceivedAt || grant.updatedAt || grant.createdAt,
        href: `/admin/funding/${encodeURIComponent(grant.id)}`,
      })),
    ].sort((a, b) => String(b.date || "").localeCompare(String(a.date || "")));
    const view = ["open", "finished", "all"].includes(req.query.view) ? req.query.view : "open";
    const type = canViewGrants && ["all", "order", "grant"].includes(req.query.type) ? req.query.type : "all";
    const query = String(req.query.q || "").trim().slice(0, 100);
    const matching = entries.filter((entry) =>
      (type === "all" || entry.type === type) &&
      (!query || [entry.id, entry.name, entry.maker?.name, entry.maker?.email].some((value) => String(value || "").toLowerCase().includes(query.toLowerCase()))));
    const counts = { open: matching.filter((entry) => !entry.finished).length, finished: matching.filter((entry) => entry.finished).length, all: matching.length };
    const visible = matching.filter((entry) => view === "all" || entry.finished === (view === "finished"));
    res.render("admin/orders", { title: "Manage orders", entries: visible, counts, filters: { view, type, query }, canViewGrants, formatUsd });
  });

  router.get("/orders/:id", requirePermission("orders.manage"), async (req, res) => {
    const order = await store.get("order", req.params.id);
    if (!order) return res.sendStatus(404);
    const maker = await store.get("user", order.userId);
    const canViewFundingContext = hasPermission(req.user, "projects.review");
    const [projects, submissions, grants, orders] = canViewFundingContext
      ? await Promise.all([store.list("project"), store.list("submission"), store.list("funding_request"), store.list("order")])
      : [[], [], [], []];
    const makerFunding = canViewFundingContext ? makerFundingSummaries({ projects, submissions, grants, orders }).get(order.userId) : null;
    res.render("admin/order-detail", { title: `Order ${order.id}`, order, maker, makerFunding, programValue: orderProgramValue(order), formatUsd });
  });

  router.post("/orders/:id", requirePermission("orders.manage"), requireCsrf, async (req, res) => {
    const existing = await store.get("order", req.params.id);
    if (!existing) return res.sendStatus(404);
    const before = structuredClone(existing);
    const allowedStatuses = ["received", "packing", "shipped", "fulfilled", "cancelled"];
    const requestedStatus = allowedStatuses.includes(req.body.status) ? req.body.status : existing.status;
    if (existing.status === "cancelled" && requestedStatus !== "cancelled") {
      setFlash(res, "error", "A refunded order cannot be reopened. Create a new order instead.");
      return res.redirect(`/admin/orders/${encodeURIComponent(existing.id)}`);
    }
    const previousStatus = existing.status;
    const order = await store.withLock(`order:${existing.id}`, async () => {
      const current = await store.get("order", existing.id);
      const timestamp = nowIso();
      if (requestedStatus === "cancelled" && current.status !== "cancelled" && !current.refundedAt) {
        const user = await store.get("user", current.userId);
        if (user) {
          user.hertz = Math.round((user.hertz + current.total) * 100) / 100;
          user.updatedAt = timestamp;
          await store.put("user", user.id, user);
        }
        for (const item of current.items) {
          const product = await store.get("product", item.productId);
          if (product) {
            product.stock += item.quantity;
            await store.put("product", product.id, product);
          }
        }
        current.refundedAt = timestamp;
      }
      current.status = requestedStatus;
      if (requestedStatus === "fulfilled" && previousStatus !== "fulfilled") {
        current.fulfilledById = req.user.id;
        current.fulfilledByName = req.user.name;
        current.fulfilledAt = timestamp;
      }
      current.trackingUrl = String(req.body.tracking_url || "").trim().slice(0, 500);
      current.adminNote = String(req.body.admin_note || "").trim().slice(0, 1000);
      current.updatedAt = timestamp;
      await store.put("order", current.id, current);
      return current;
    });
    if (previousStatus !== order.status) {
      const user = await store.get("user", order.userId);
      if (user) await notifier.orderUpdated(user, order);
    }
    await writeAudit(store, req.user, {
      action: order.status === "cancelled" ? "order.cancelled" : "order.updated",
      entityType: "order", entityId: order.id,
      summary: `Updated order ${order.id} from ${previousStatus} to ${order.status}.`, before, after: order,
      metadata: { refunded: Boolean(order.refundedAt && !before.refundedAt) },
    });
    setFlash(res, "success", order.status === "cancelled" ? `Order ${order.id} cancelled and refunded.` : `Order ${order.id} updated.`);
    res.redirect(`/admin/orders/${encodeURIComponent(order.id)}`);
  });

  router.get("/shop", requirePermission("shop.manage"), async (req, res) => {
    const products = (await store.list("product")).sort((a, b) => a.sortOrder - b.sortOrder);
    res.render("admin/shop", { title: "Manage shop", products, imageUploadsConfigured: Boolean(cdnClient?.configured()) });
  });

  router.post("/shop", requirePermission("shop.manage"), requireCsrf, async (req, res) => {
    const id = randomId("product_");
    const product = productInput(req.body, id);
    await store.put("product", id, product);
    await writeAudit(store, req.user, {
      action: "product.created", entityType: "product", entityId: product.id,
      summary: `Added ${product.name} to the shop.`, after: product,
    });
    setFlash(res, "success", `${product.name} added to the shop.`);
    res.redirect("/admin/shop");
  });

  router.post("/shop/:id", requirePermission("shop.manage"), requireCsrf, async (req, res) => {
    const existing = await store.get("product", req.params.id);
    if (!existing) return res.sendStatus(404);
    const updated = { ...existing, ...productInput(req.body, existing.id, { image: req.body.image || existing.image }) };
    await store.put("product", existing.id, updated);
    await writeAudit(store, req.user, {
      action: "product.updated", entityType: "product", entityId: updated.id,
      summary: `Updated shop item ${updated.name}.`, before: existing, after: updated,
    });
    setFlash(res, "success", `${req.body.name} updated.`);
    res.redirect("/admin/shop");
  });

  router.post("/shop/:id/delete", requirePermission("shop.manage"), requireCsrf, async (req, res) => {
    const product = await store.get("product", req.params.id);
    if (!product) return res.sendStatus(404);
    await store.delete("product", product.id);
    await writeAudit(store, req.user, { action: "product.deleted", entityType: "product", entityId: product.id, summary: `Deleted shop item ${product.name}.`, before: product });
    setFlash(res, "success", `${product.name} deleted.`);
    res.redirect("/admin/shop");
  });

  router.get("/reviews", requirePermission("reviews.read"), async (req, res) => {
    const [submissions, projects, deliveries, users, journals] = await Promise.all([
      store.list("submission"), store.list("project"), store.list("delivery"), store.list("user"), store.list("journal"),
    ]);
    const view = ["open", "reviewed", "all"].includes(req.query.view) ? req.query.view : "open";
    const assignment = ["all", "mine", "unassigned"].includes(req.query.assignment) ? req.query.assignment : "all";
    const query = String(req.query.q || "").trim().slice(0, 100);
    const allRows = sortNewest(submissions).map((submission) => {
      const currentProject = projects.find((item) => item.id === submission.projectId);
      const project = currentProject ? projectForReview(submission, currentProject) : null;
      const submissionJournals = journalsForReview(submission, journals);
      return {
        ...submission, project,
        maker: users.find((user) => user.id === project?.userId),
        reviewer: users.find((user) => user.id === submission.assignedReviewerId),
        devlogCount: submissionJournals.length,
        claimedMinutes: reviewMinutes(submissionJournals),
      };
    });
    const counts = {
      open: allRows.filter((item) => !item.decision && !["withdrawn", "error"].includes(item.phase)).length,
      reviewed: allRows.filter((item) => Boolean(item.decision)).length,
      all: allRows.length,
    };
    const normalizedQuery = query.toLowerCase();
    const rows = allRows
      .filter((item) => view === "all"
        || (view === "reviewed" ? Boolean(item.decision) : !item.decision && !["withdrawn", "error"].includes(item.phase)))
      .filter((item) => assignment === "all"
        || (assignment === "mine" ? item.assignedReviewerId === req.user.id : !item.assignedReviewerId))
      .filter((item) => !normalizedQuery || [
        item.id, item.projectId, item.project?.title, item.maker?.name, item.maker?.email,
        item.decision, item.phase,
      ].some((value) => String(value || "").toLowerCase().includes(normalizedQuery)));
    res.render("admin/reviews", {
      title: "Project review queue",
      submissions: rows,
      counts,
      filters: { view, assignment, query },
      deliveries: sortNewest(deliveries),
      reviewMode: ariClient.configured() ? "Ari sync + local review" : "Local review",
    });
  });

  router.get("/reviews/:id", requirePermission("projects.review"), async (req, res) => {
    const submission = await store.get("submission", req.params.id);
    if (!submission) return res.sendStatus(404);
    const project = await store.get("project", submission.projectId);
    if (!project) return res.sendStatus(404);
    const reviewProject = projectForReview(submission, project);
    const [maker, country, journals, actions, reviewers, github] = await Promise.all([
      store.get("user", project.userId), store.get("country", project.countryCode),
      store.list("journal"), store.list("review_action"), store.list("user"),
      githubClient.repository(reviewProject.repoUrl),
    ]);
    const reviewJournals = journalsForReview(submission, journals).sort((a, b) => b.entryDate.localeCompare(a.entryDate));
    res.render("admin/review-detail", {
      title: `Review ${reviewProject.title}`, submission, project: reviewProject, maker, country,
      journals: reviewJournals,
      actions: sortNewest(actions.filter((item) => item.submissionId === submission.id)),
      reviewers,
      github,
      loggedMinutes: reviewMinutes(reviewJournals),
      canConfirmFunding: hasPermission(req.user, "users.manage"),
    });
  });

  router.post("/reviews/:id/claim", requirePermission("projects.review"), requireCsrf, async (req, res) => {
    const submission = await store.get("submission", req.params.id);
    if (!submission) return res.sendStatus(404);
    const before = structuredClone(submission);
    const release = req.body.action === "release";
    if (release && submission.assignedReviewerId && submission.assignedReviewerId !== req.user.id && !hasPermission(req.user, "users.manage")) {
      setFlash(res, "error", "Only the assigned reviewer or an administrator can release this submission.");
      return res.redirect(`/admin/reviews/${submission.id}`);
    }
    if (!release && submission.assignedReviewerId && submission.assignedReviewerId !== req.user.id && !hasPermission(req.user, "users.manage")) {
      setFlash(res, "error", "Another reviewer has already claimed this submission.");
      return res.redirect(`/admin/reviews/${submission.id}`);
    }
    submission.assignedReviewerId = release ? null : req.user.id;
    submission.assignedAt = release ? null : nowIso();
    if (!release && !submission.decision) submission.phase = "under_review";
    submission.updatedAt = nowIso();
    await store.put("submission", submission.id, submission);
    await addReviewAction(store, submission, req.user, release ? "released" : "claimed");
    await writeAudit(store, req.user, {
      action: release ? "review.released" : "review.claimed",
      entityType: "submission", entityId: submission.id,
      summary: `${release ? "Released" : "Claimed"} review ${submission.id}.`, before, after: submission,
    });
    setFlash(res, "success", release ? "Submission returned to the queue." : "Submission claimed.");
    res.redirect(`/admin/reviews/${submission.id}`);
  });

  router.post("/reviews/:id/decision", requirePermission("projects.review"), requireCsrf, async (req, res) => {
    const submission = await store.get("submission", req.params.id);
    if (!submission) return res.sendStatus(404);
    const submissionBefore = structuredClone(submission);
    const secondPass = req.body.second_pass === "1";
    if (submission.decision) {
      setFlash(res, "error", "This review already has a final decision. Reopen the project before it can be shipped again.");
      return res.redirect(`/admin/reviews/${submission.id}`);
    }
    if (secondPass && (submission.phase !== "second_pass" || !submission.firstPass)) {
      setFlash(res, "error", "This review is not waiting for second pass.");
      return res.redirect(`/admin/reviews/${submission.id}`);
    }
    if (!secondPass && submission.phase === "second_pass") {
      setFlash(res, "error", "This review is waiting for second pass.");
      return res.redirect(`/admin/reviews/${submission.id}`);
    }
    if (secondPass && !hasPermission(req.user, "reviews.second_pass")) {
      return res.status(403).render("error", { title: "Second pass required", message: "Your account cannot complete second-pass reviews." });
    }
    if (secondPass && submission.firstPass.reviewer_id === req.user.id && !hasPermission(req.user, "users.manage")) {
      setFlash(res, "error", "A different organizer must complete second pass.");
      return res.redirect(`/admin/reviews/${submission.id}`);
    }
    if (!secondPass && submission.assignedReviewerId && submission.assignedReviewerId !== req.user.id && !hasPermission(req.user, "users.manage")) {
      setFlash(res, "error", "This submission is claimed by another reviewer.");
      return res.redirect(`/admin/reviews/${submission.id}`);
    }
    const decision = ["approved", "changes", "rejected"].includes(req.body.decision) ? req.body.decision : "";
    const prior = secondPass ? submission.firstPass : submission.review || {};
    const noteToMaker = String(req.body.note_to_maker || prior.note_to_maker || "").trim().slice(0, 3000);
    const internalNote = String(req.body.internal_note || "").trim().slice(0, 3000);
    const technicalNote = String(req.body.technical_note || prior.technical_note || "").trim().slice(0, 3000);
    const timeNote = String(req.body.time_note || prior.time_note || "").trim().slice(0, 2000);
    const reviewedProject = await store.get("project", submission.projectId);
    const hardwareChecks = reviewedProject?.track === "hardware" ? {
      repositoryManual: req.body.repository_manual === "1" || Boolean(prior.criteria?.hardwareChecks?.repositoryManual),
      designFiles: req.body.design_files === "1" || Boolean(prior.criteria?.hardwareChecks?.designFiles),
      structuredBom: req.body.structured_bom === "1" || Boolean(prior.criteria?.hardwareChecks?.structuredBom),
      firmware: req.body.firmware === "1" || Boolean(prior.criteria?.hardwareChecks?.firmware),
      firmwareNotApplicable: req.body.firmware_na === "1" || Boolean(prior.criteria?.hardwareChecks?.firmwareNotApplicable),
      schematicCad: req.body.schematic_cad === "1" || Boolean(prior.criteria?.hardwareChecks?.schematicCad),
      schematicCadNotApplicable: req.body.schematic_cad_na === "1" || Boolean(prior.criteria?.hardwareChecks?.schematicCadNotApplicable),
      buildEvidence: req.body.build_evidence === "1" || Boolean(prior.criteria?.hardwareChecks?.buildEvidence),
      finalTest: req.body.final_test === "1" || Boolean(prior.criteria?.hardwareChecks?.finalTest),
    } : {};
    const criteria = {
      radioRelated: req.body.radio_related === "1" || Boolean(prior.criteria?.radioRelated),
      shipped: req.body.shipped === "1" || Boolean(prior.criteria?.shipped),
      publicSource: req.body.public_source === "1" || Boolean(prior.criteria?.publicSource),
      reproducible: req.body.reproducible === "1" || Boolean(prior.criteria?.reproducible),
      evidenceSufficient: req.body.evidence_sufficient === "1" || Boolean(prior.criteria?.evidenceSufficient),
      eligibleWork: req.body.eligible_work === "1" || Boolean(prior.criteria?.eligibleWork),
      distinctHours: req.body.distinct_hours === "1" || Boolean(prior.criteria?.distinctHours),
      hardwareEvidence: reviewedProject?.track !== "hardware" || (
        hardwareChecks.repositoryManual && hardwareChecks.designFiles && hardwareChecks.structuredBom
        && (hardwareChecks.firmware || hardwareChecks.firmwareNotApplicable)
        && (hardwareChecks.schematicCad || hardwareChecks.schematicCadNotApplicable)
        && hardwareChecks.buildEvidence && hardwareChecks.finalTest
      ),
      hardwareChecks,
    };
    if (!decision || (["changes", "rejected"].includes(decision) && noteToMaker.length < 5)) {
      setFlash(res, "error", "Choose a decision and include useful participant feedback when returning or denying a project.");
      return res.redirect(`/admin/reviews/${submission.id}`);
    }
    if (decision === "approved" && (!Object.values(criteria).every(Boolean) || technicalNote.length < 5)) {
      setFlash(res, "error", "Confirm all approval checks and record the technical basis for approval.");
      return res.redirect(`/admin/reviews/${submission.id}`);
    }
    const precheckJournals = journalsForReview(submission, await store.list("journal"));
    const precheckMinutes = reviewMinutes(precheckJournals);
    const perJournalMinutes = Object.fromEntries(precheckJournals.map((journal, index) => [journal.id, Math.min(Number(journal.minutes) || 0, Math.max(0, Math.round(Number(req.body[`journal_minutes_${journal.id}`] ?? req.body[`journal_minutes_${index}`]) || 0)))]));
    const requestedMinutes = Math.min(precheckMinutes, Math.max(0, Object.values(perJournalMinutes).some((value) => value > 0) ? Object.values(perJournalMinutes).reduce((sum, value) => sum + value, 0) : Math.round(Number(req.body.approved_minutes) || 0)));
    if (decision === "approved" && requestedMinutes < precheckMinutes && timeNote.length < 5) {
      setFlash(res, "error", "Explain why the approved time was reduced from the tracked time.");
      return res.redirect(`/admin/reviews/${submission.id}`);
    }
    if (!secondPass) {
      const timestamp = nowIso();
      submission.phase = "second_pass";
      submission.firstPass = {
        decision, approved_minutes: decision === "approved" ? requestedMinutes : 0,
        approved_hours: Math.round(((decision === "approved" ? requestedMinutes : 0) / 60) * 100) / 100,
        note_to_maker: noteToMaker, internal_note: internalNote, technical_note: technicalNote, time_note: timeNote, criteria,
        reviewer_id: req.user.id, reviewer_name: req.user.name, reviewed_at: timestamp,
      };
      submission.assignedReviewerId = req.user.id;
      submission.updatedAt = timestamp;
      await store.put("submission", submission.id, submission);
      await addReviewAction(store, submission, req.user, "first_pass", { decision, noteToMaker, internalNote, technicalNote, timeNote, criteria, approvedMinutes: submission.firstPass.approved_minutes });
      await writeAudit(store, req.user, { action: "review.first_pass", entityType: "submission", entityId: submission.id, summary: `Completed first pass for ${submission.id}.`, before: submissionBefore, after: submission, metadata: { projectId: submission.projectId, decision } });
      setFlash(res, "success", "First pass saved. A different second-pass reviewer must confirm the decision.");
      return res.redirect(`/admin/reviews/${submission.id}`);
    }
    await store.withLock(`review:${submission.id}`, async () => {
      const project = await store.get("project", submission.projectId);
      const journals = journalsForReview(submission, await store.list("journal"));
      const loggedMinutes = reviewMinutes(journals);
      const approvedMinutes = decision === "approved"
        ? Math.min(loggedMinutes, Math.max(0, Object.values(perJournalMinutes).some((value) => value > 0) ? Object.values(perJournalMinutes).reduce((sum, value) => sum + value, 0) : Math.round(Number(req.body.approved_minutes) || 0)))
        : 0;
      const timestamp = nowIso();
      submission.phase = decision === "approved" ? "awaiting_unified" : "reviewed";
      submission.decision = decision === "approved" ? "project_approved_internal" : decision;
      submission.event = `review.${submission.decision}`;
      submission.review = {
        ...(submission.review || {}), approved_minutes: approvedMinutes,
        approved_hours: Math.round((approvedMinutes / 60) * 100) / 100,
        note_to_maker: noteToMaker, internal_note: internalNote,
        technical_note: technicalNote, time_note: timeNote, criteria,
        reviewer_id: req.user.id, reviewer_name: req.user.name, reviewed_at: timestamp,
        first_pass: submission.firstPass,
        second_pass: { reviewer_id: req.user.id, reviewer_name: req.user.name, reviewed_at: timestamp, internal_note: internalNote },
      };
      submission.assignedReviewerId = req.user.id;
      submission.updatedAt = timestamp;
      await store.put("submission", submission.id, submission);
      project.status = { approved: "project_approved_internal", changes: "needs_changes", rejected: "rejected" }[decision];
      project.updatedAt = timestamp;
      await store.put("project", project.id, project);

      const existingLedger = await store.get("ledger", submission.id);
      // Final review time becomes spendable Hertz after Unified funding arrives.
      const desiredHertz = 0;
      const previousHertz = Math.max(0, Number(existingLedger?.delta) || 0);
      const maker = await store.get("user", project.userId);
      if (maker && desiredHertz !== previousHertz) {
        maker.hertz = Math.max(0, Math.round((maker.hertz + desiredHertz - previousHertz) * 100) / 100);
        maker.updatedAt = timestamp;
        await store.put("user", maker.id, maker);
      }
      if (desiredHertz > 0) {
        await store.put("ledger", submission.id, {
          id: submission.id, userId: project.userId, submissionId: submission.id,
          delta: desiredHertz, reason: `CQ review by ${req.user.name}`, createdAt: existingLedger?.createdAt || timestamp, updatedAt: timestamp,
        });
      } else if (existingLedger) await store.delete("ledger", submission.id);
      await addReviewAction(store, submission, req.user, `second_pass_${decision}`, {
        noteToMaker, internalNote, technicalNote, timeNote, criteria, approvedMinutes,
      });
      await writeAudit(store, req.user, {
        action: `review.second_pass.${decision}`, entityType: "submission", entityId: submission.id,
        summary: `Completed second pass with a ${decision} decision for ${project.title}.`,
        before: submissionBefore, after: submission,
        metadata: { projectId: project.id, approvedMinutes, previousHertz, awardedHertz: desiredHertz },
      });
      if (decision !== "approved" && maker) await notifier.projectDecision(maker, project, submission.event, submission.review);
    });
    setFlash(res, "success", decision === "approved" ? "Approved internally. Record Unified submission after it has been sent." : "Second pass saved and the participant was notified.");
    res.redirect(`/admin/reviews/${submission.id}`);
  });

  router.post("/reviews/:id/submit-to-unified", requirePermission("projects.review"), requireCsrf, async (req, res) => {
    if (!hasPermission(req.user, "users.manage")) {
      setFlash(res, "error", "Only an administrator can record Unified submission.");
      return res.redirect(`/admin/reviews/${req.params.id}`);
    }
    const result = await store.withLock(`review:${req.params.id}`, async () => {
      const submission = await store.get("submission", req.params.id);
      if (!submission) return "missing";
      if (submission.decision !== "project_approved_internal" || submission.phase !== "awaiting_unified") return "not_pending";
      const project = await store.get("project", submission.projectId);
      if (!project) return "missing";
      const before = structuredClone(submission);
      const timestamp = nowIso();
      submission.decision = "submitted_to_unified";
      submission.phase = "awaiting_funding";
      submission.submittedToUnifiedAt = timestamp;
      submission.submittedToUnifiedById = req.user.id;
      submission.updatedAt = timestamp;
      await store.put("submission", submission.id, submission);
      project.status = "submitted_to_unified";
      project.updatedAt = timestamp;
      await store.put("project", project.id, project);
      await addReviewAction(store, submission, req.user, "submitted_to_unified");
      await writeAudit(store, req.user, {
        action: "review.submitted_to_unified", entityType: "submission", entityId: submission.id,
        summary: `Recorded Unified submission for ${project.title}.`, before, after: submission,
        metadata: { projectId: project.id },
      });
      return "submitted";
    });
    if (result === "missing") return res.sendStatus(404);
    if (result === "not_pending") {
      setFlash(res, "error", "This review is not awaiting Unified submission.");
      return res.redirect(`/admin/reviews/${req.params.id}`);
    }
    setFlash(res, "success", "Unified submission recorded. The project is awaiting funding.");
    res.redirect(`/admin/reviews/${req.params.id}`);
  });

  router.post("/reviews/:id/confirm-funding", requirePermission("projects.review"), requireCsrf, async (req, res) => {
    if (!hasPermission(req.user, "users.manage")) {
      setFlash(res, "error", "Only an administrator can confirm Unified funding.");
      return res.redirect(`/admin/reviews/${req.params.id}`);
    }
    const result = await store.withLock(`review:${req.params.id}`, async () => {
      const submission = await store.get("submission", req.params.id);
      if (!submission) return "missing";
      if (submission.decision !== "submitted_to_unified" || submission.phase !== "awaiting_funding") return "not_pending";
      const project = await store.get("project", submission.projectId);
      if (!project) return "missing_project";
      const maker = await store.get("user", project.userId);
      const before = structuredClone(submission);
      const timestamp = nowIso();
      const approvedMinutes = Math.max(0, Number(submission.review?.approved_minutes) || 0);
      const desiredHertz = Math.round(((approvedMinutes * 5) / 60) * 100) / 100;
      const existingLedger = await store.get("ledger", submission.id);
      const previousHertz = Math.max(0, Number(existingLedger?.delta) || 0);
      submission.phase = "reviewed";
      submission.decision = "approved";
      submission.event = "review.approved";
      submission.fundingReceivedAt = timestamp;
      submission.fundingReceivedById = req.user.id;
      submission.updatedAt = timestamp;
      await store.put("submission", submission.id, submission);
      project.status = "approved";
      project.updatedAt = timestamp;
      await store.put("project", project.id, project);
      await recordProgramFunding(store, `hours_${submission.id}`, {
        type: "approved_hours", sourceId: submission.id, projectId: project.id,
        approvedMinutes, generatedUsd: desiredHertz, allocatedUsd: 0,
        availableUsd: desiredHertz, status: "available", createdAt: timestamp,
      });
      if (maker && desiredHertz !== previousHertz) {
        maker.hertz = Math.max(0, Math.round(((Number(maker.hertz) || 0) + desiredHertz - previousHertz) * 100) / 100);
        maker.updatedAt = timestamp;
        await store.put("user", maker.id, maker);
      }
      if (desiredHertz > 0) {
        await store.put("ledger", submission.id, {
          id: submission.id, userId: project.userId, submissionId: submission.id,
          delta: desiredHertz, reason: `CQ review by ${req.user.name}`,
          createdAt: existingLedger?.createdAt || timestamp, updatedAt: timestamp,
        });
      } else if (existingLedger) await store.delete("ledger", submission.id);
      await addReviewAction(store, submission, req.user, "funding_confirmed", { approvedMinutes, awardedHertz: desiredHertz });
      await writeAudit(store, req.user, {
        action: "review.funding_confirmed", entityType: "submission", entityId: submission.id,
        summary: `Confirmed Unified funding and approved ${project.title}.`, before, after: submission,
        metadata: { projectId: project.id, approvedMinutes, previousHertz, awardedHertz: desiredHertz },
      });
      if (maker) await notifier.projectDecision(maker, project, submission.event, submission.review);
      return "approved";
    });
    if (result === "missing" || result === "missing_project") return res.sendStatus(404);
    if (result === "not_pending") {
      setFlash(res, "error", "This review is not awaiting Unified funding.");
      return res.redirect(`/admin/reviews/${req.params.id}`);
    }
    setFlash(res, "success", "Unified funding confirmed. The project is approved and the participant was notified.");
    res.redirect(`/admin/reviews/${req.params.id}`);
  });

  router.get("/countries", requirePermission("countries.manage"), async (req, res) => {
    const countries = (await store.list("country")).sort((a, b) => a.sortOrder - b.sortOrder);
    res.render("admin/countries", { title: "Country policies", countries });
  });

  router.get("/notifications", requirePermission("notifications.read"), async (req, res) => {
    const [notifications, users, projects, journals, submissions] = await Promise.all([
      store.list("notification"), store.list("user"), store.list("project"), store.list("journal"), store.list("submission"),
    ]);
    const audiences = buildMessageAudiences(users, projects, journals, submissions);
    const broadcastNotices = notifications.filter((notice) => notice.kind === "admin.broadcast");
    const broadcasts = [...broadcastNotices.reduce((groups, notice) => {
      const id = notice.entityId || notice.id;
      const group = groups.get(id) || { id, text: notice.text, sent: 0, failed: 0, skipped: 0, recipients: 0, updatedAt: notice.updatedAt };
      group.recipients += 1;
      group[notice.status] = (group[notice.status] || 0) + 1;
      if (String(notice.updatedAt) > String(group.updatedAt)) group.updatedAt = notice.updatedAt;
      groups.set(id, group);
      return groups;
    }, new Map()).values()].sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
    res.render("admin/notifications", {
      title: "Slack notifications",
      broadcasts,
      slackConfigured: notifier.configured(),
      audiences: Object.entries(audiences).map(([id, audience]) => ({ id, label: audience.label, count: audience.users.length })),
      messageRecipients: messageRecipients(users),
      defaultPayload: JSON.stringify(DEFAULT_FEEDBACK_BLOCKS, null, 2),
      messagePresets: MESSAGE_PRESETS.map((preset) => ({ ...preset, payload: JSON.stringify(preset.payload, null, 2) })),
    });
  });

  router.post("/notifications/broadcast", requirePermission("notifications.send"), requireCsrf, async (req, res) => {
    const audienceId = String(req.body.audience || "");
    const rawPayload = String(req.body.payload || "");
    let payload;
    try { payload = JSON.parse(rawPayload); } catch {
      setFlash(res, "error", "The Block Kit payload is not valid JSON.");
      return res.redirect("/admin/notifications");
    }
    if (!Array.isArray(payload?.blocks) || !payload.blocks.length || rawPayload.length > 50_000) {
      setFlash(res, "error", "Provide a Block Kit payload with a non-empty blocks array under 50 KB.");
      return res.redirect("/admin/notifications");
    }
    const [users, projects, journals, submissions] = await Promise.all([
      store.list("user"), store.list("project"), store.list("journal"), store.list("submission"),
    ]);
    const audiences = buildMessageAudiences(users, projects, journals, submissions);
    let audience = audiences[audienceId];
    if (audienceId === "specific") {
      const selected = Array.isArray(req.body.recipient_ids) ? req.body.recipient_ids : [req.body.recipient_ids].filter(Boolean);
      const selectedIds = new Set(selected.map(String));
      audience = { label: "selected people", users: messageRecipients(users).filter((user) => selectedIds.has(user.id)) };
      if (!audience.users.length) {
        setFlash(res, "error", "Choose at least one Slack-connected person.");
        return res.redirect("/admin/notifications");
      }
    }
    if (!audience) {
      setFlash(res, "error", "Choose a valid recipient group.");
      return res.redirect("/admin/notifications");
    }
    const broadcastId = randomId("broadcast_");
    const fallbackText = String(payload.text || payload.blocks.find((block) => block.type === "section")?.text?.text || "Message from CQ organizers").slice(0, 4000);
    const results = await notifier.broadcastMessage(audience.users, { text: fallbackText, blocks: payload.blocks, entityId: broadcastId });
    const sent = results.filter((result) => result.status === "sent").length;
    const failed = results.filter((result) => result.status === "failed").length;
    const skipped = results.length - sent - failed;
    await writeAudit(store, req.user, {
      action: "notifications.broadcast", entityType: "broadcast", entityId: broadcastId,
      summary: `Sent a Slack broadcast to ${audience.label}.`,
      metadata: { audience: audienceId, recipients: results.length, sent, failed, skipped },
    });
    res.locals.securityAlertDescription = `Sent a Slack broadcast to ${audience.label} (${results.length} recipients)`;
    setFlash(res, failed ? "error" : "success", `Broadcast finished: ${sent} sent, ${failed} failed, ${skipped} skipped.`);
    return res.redirect("/admin/notifications");
  });

  router.get("/audit", requirePermission("audit.read"), async (req, res) => {
    const entries = sortNewest(await store.list("audit"));
    res.render("admin/audit", { title: "Audit log", entries });
  });

  router.post("/countries", requirePermission("countries.manage"), requireCsrf, async (req, res) => {
    const code = String(req.body.code || "").trim().toUpperCase().replace(/[^A-Z0-9_-]/g, "").slice(0, 10);
    if (!code || !String(req.body.name || "").trim()) {
      setFlash(res, "error", "Country code and name are required.");
      return res.redirect("/admin/countries");
    }
    const country = countryInput(req.body, code);
    await store.put("country", code, country);
    await writeAudit(store, req.user, {
      action: "country.created", entityType: "country", entityId: code,
      summary: `Added the ${country.name} country policy.`, after: country,
    });
    setFlash(res, "success", `${req.body.name} added.`);
    res.redirect("/admin/countries");
  });

  router.post("/countries/:id", requirePermission("countries.manage"), requireCsrf, async (req, res) => {
    const existing = await store.get("country", req.params.id);
    if (!existing) return res.sendStatus(404);
    const updated = countryInput(req.body, existing.id);
    await store.put("country", existing.id, updated);
    await writeAudit(store, req.user, {
      action: "country.updated", entityType: "country", entityId: existing.id,
      summary: `Updated the ${updated.name} country policy.`, before: existing, after: updated,
    });
    setFlash(res, "success", `${req.body.name} policy updated.`);
    res.redirect("/admin/countries");
  });

  return router;
}

async function addReviewAction(store, submission, reviewer, action, details = {}) {
  const timestamp = nowIso();
  const record = {
    id: randomId("review_"), submissionId: submission.id, projectId: submission.projectId,
    reviewerId: reviewer.id, reviewerName: reviewer.name, action, ...details,
    createdAt: timestamp, updatedAt: timestamp,
  };
  await store.put("review_action", record.id, record);
  return record;
}

async function uploadProductImage(cdnClient, file, fallback = "") {
  if (!file) return fallback;
  if (!cdnClient?.configured()) throw new Error("Product image uploads are not configured. Add the R2 upload environment variables first.");
  const image = await cdnClient.upload(file);
  return image.url;
}

function productInput(body, id, { image = "" } = {}) {
  return {
    id,
    name: String(body.name || "").trim().slice(0, 120),
    description: String(body.description || "").trim().slice(0, 1000),
    price: Math.max(0, Number.parseInt(body.price || "0", 10) || 0),
    stock: Math.max(0, Number.parseInt(body.stock || "0", 10) || 0),
    image: String(image || body.image || "").trim().slice(0, 500),
    category: String(body.category || "gear").trim().slice(0, 80),
    sortOrder: Number.parseInt(body.sort_order || "100", 10) || 100,
    active: body.active === "1",
  };
}

function countryInput(body, id) {
  const fulfilmentModes = ["local", "standard", "customs", "restricted", "manual_review"];
  return {
    id,
    code: id,
    name: String(body.name || "").trim().slice(0, 120),
    ownershipRule: String(body.ownership_rule || "").trim().slice(0, 1200),
    transmissionRule: String(body.transmission_rule || "").trim().slice(0, 1200),
    fulfilmentMode: fulfilmentModes.includes(body.fulfilment_mode) ? body.fulfilment_mode : "manual_review",
    fulfilmentNote: String(body.fulfilment_note || "").trim().slice(0, 1200),
    sourceUrl: String(body.source_url || "").trim().slice(0, 500),
    sortOrder: Number.parseInt(body.sort_order || "100", 10) || 100,
    active: body.active === "1",
    updatedAt: nowIso(),
  };
}
