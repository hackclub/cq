import assert from "node:assert/strict";
import test from "node:test";
import request from "supertest";
import { createApp } from "../src/app.js";
import { getConfig } from "../src/config.js";
import { LocalEncryptedStore } from "../src/store.js";
import { buildHackatimeDiagnostics } from "../src/routes/admin.js";

function csrf(html) {
  return html.match(/name="_csrf" value="([^"]+)"/)?.[1];
}

test("projects ship into local review when Ari is not configured", async () => {
  const config = getConfig({
    nodeEnv: "development", baseUrl: "http://localhost:3000", devAuthBypass: true,
    dataEncryptionKey: Buffer.alloc(32, 7).toString("base64"), adminEmails: "reviewer@example.com",
  });
  const store = new LocalEncryptedStore(config, { memory: true });
  const githubClient = { repository: async () => ({
    available: true, slug: "maker/receiver", defaultBranch: "main", description: "Receiver",
    pushedAt: "2026-08-31T00:00:00.000Z", license: "MIT", fork: false, archived: false,
    commits: [{ sha: "abc1234", message: "Ship receiver", author: "maker", date: "2026-08-31T00:00:00.000Z", url: "https://github.com/maker/receiver/commit/abc", verified: false }],
  }) };
  const app = await createApp({ config, store, githubClient, logger: { info() {}, error() {} } });
  const agent = request.agent(app);
  await agent.post("/auth/dev-login").type("form").send({ name: "Reviewer", email: "reviewer@example.com", return_to: "/app" });
  const user = (await store.list("user"))[0];
  const timestamp = "2026-08-31T00:00:00.000Z";
  await store.put("project", "cq_local", {
    id: "cq_local", userId: user.id, title: "Digital receiver", description: "A working digital amateur radio receiver.",
    repoUrl: "https://github.com/maker/receiver", demoUrl: "https://example.com/demo",
    thumbnailUrl: "https://example.com/receiver.jpg", hackatimeProjects: ["receiver"], hackatimeBaseline: { receiver: 4200 },
    evidence: ["commits", "elapsed", "devlog"], track: "software", status: "building", projectType: "sdr",
    radioRelevance: "It receives and decodes amateur radio signals from local repeaters.", countryCode: "AU",
    licenseGoal: "Foundation", callsign: "", aiStatement: "", tags: [], isUpdate: false, updateMessage: "",
    originalWork: true, notSchoolAssignment: true, notPaidHackClubWork: true, createdAt: timestamp, updatedAt: timestamp,
  });
  await store.put("journal", "log_local", {
    id: "log_local", projectId: "cq_local", title: "Finished decoding", text: "Decoded a real amateur-radio signal.",
    imageUrl: "https://example.com/progress.jpg", imageUrls: ["https://example.com/progress.jpg"],
    entryDate: "2026-08-31", minutes: 90, hackatimeSeconds: 5400, hackatimeSnapshot: { receiver: 9600 }, createdAt: timestamp, updatedAt: timestamp,
  });

  const projectList = await agent.get("/app/projects");
  const submit = await agent.post("/app/projects/cq_local/submit").type("form").send({ _csrf: csrf(projectList.text) });
  assert.equal(submit.status, 302);
  const submission = (await store.list("submission"))[0];
  assert.equal(submission.phase, "review");
  assert.equal(submission.ariId, null);
  assert.equal((await store.get("project", "cq_local")).status, "submitted");
  assert.equal((await store.list("audit")).some((item) => item.action === "project.shipped"), true);

  const shippedProject = await agent.get("/app/projects/cq_local");
  assert.match(shippedProject.text, /Under review/);
  assert.doesNotMatch(shippedProject.text, /Second pass/);
  const lockedEdit = await agent.post("/app/projects/cq_local/edit").type("form").send({ _csrf: csrf(shippedProject.text), title: "Changed after shipping" });
  assert.equal(lockedEdit.status, 302);
  assert.equal((await store.get("project", "cq_local")).title, "Digital receiver");
  const lockedDevlog = await agent.post("/app/projects/cq_local/journals/log_local/delete").type("form").send({ _csrf: csrf(shippedProject.text) });
  assert.equal(lockedDevlog.status, 302);
  assert.ok(await store.get("journal", "log_local"));

  const queue = await agent.get("/admin/reviews");
  assert.equal(queue.status, 200);
  assert.match(queue.text, /Local review active/);
  assert.match(queue.text, /Digital receiver/);
  assert.match(queue.text, /Start review/);
  assert.match(queue.text, /1\.5 hours claimed/);
  const review = await agent.get(`/admin/reviews/${submission.id}`);
  assert.equal(review.status, 200);
  assert.match(review.text, /GitHub activity/);
  assert.match(review.text, /Ship receiver/);
  assert.match(review.text, /90 minutes/);
  assert.match(review.text, /Finished decoding/);
  assert.match(review.text, /Open demo/);
  assert.match(review.text, /https:\/\/example\.com\/demo/);
  assert.match(review.text, /https:\/\/example\.com\/receiver\.jpg/);
  assert.match(review.text, /Thumbnail for Digital receiver/);
  const adminProject = await agent.get("/admin/projects/cq_local");
  assert.equal(adminProject.status, 200);
  assert.match(adminProject.text, /Hackatime diagnostics/);
  assert.match(adminProject.text, /Link baseline/);
  assert.match(adminProject.text, /Unavailable/);
  assert.match(adminProject.text, /Add missing time/);
  const adjustTime = await agent.post("/admin/projects/cq_local/time-adjustments").type("form").send({
    _csrf: csrf(adminProject.text), journal_id: "log_local", minutes: "60",
    reason: "Hackatime was connected after the first hour of verified work.",
  });
  assert.equal(adjustTime.status, 302);
  assert.equal(adjustTime.headers.location, "/admin/projects/cq_local");
  const adjustedJournal = await store.get("journal", "log_local");
  assert.equal(adjustedJournal.minutes, 150);
  assert.equal(adjustedJournal.manualAdjustmentMinutes, 60);
  assert.equal(adjustedJournal.manualTimeAdjustments[0].addedByUserId, user.id);
  assert.equal((await store.list("audit")).some((item) => item.action === "project.time_adjusted"), true);
  const adjustedProject = await agent.get("/admin/projects/cq_local");
  assert.match(adjustedProject.text, /60 min manually added/);
  assert.match(adjustedProject.text, /Hackatime was connected after the first hour/);
  const changeStart = await agent.post("/admin/projects/cq_local/hackatime-start").type("form").send({
    _csrf: csrf(adjustedProject.text), project_name: "receiver", baseline_minutes: "0",
    reason: "CQ was linked after the first 70 minutes of verified work.",
  });
  assert.equal(changeStart.status, 302);
  assert.equal(changeStart.headers.location, "/admin/projects/cq_local");
  const startAdjustedProject = await store.get("project", "cq_local");
  assert.equal(startAdjustedProject.hackatimeBaseline.receiver, 0);
  assert.equal(startAdjustedProject.hackatimeBaselineAdjustments[0].creditedMinutesDelta, 70);
  const startAdjustedJournal = await store.get("journal", "log_local");
  assert.equal(startAdjustedJournal.minutes, 220);
  assert.equal(startAdjustedJournal.hackatimeBaselineAdjustmentMinutes, 70);
  assert.equal((await store.list("audit")).some((item) => item.action === "project.hackatime_start_adjusted"), true);

  const projectPage = await agent.get("/app/projects/cq_local");
  assert.doesNotMatch(projectPage.text, /connect the project review service/i);
  assert.doesNotMatch(projectPage.text, /Refresh status/);
  assert.match(projectPage.text, /CQ review queue/);

  const withdraw = await agent.post("/app/projects/cq_local/withdraw").type("form").send({ _csrf: csrf(projectPage.text) });
  assert.equal(withdraw.status, 302);
  assert.equal((await store.get("project", "cq_local")).status, "building");
  assert.equal((await store.get("submission", submission.id)).phase, "withdrawn");
  const afterWithdraw = await agent.get("/app/projects/cq_local");
  const editAfterWithdraw = await agent.post("/app/projects/cq_local/journals/log_local/edit").type("form").send({
    _csrf: csrf(afterWithdraw.text), title: "Updated after withdrawal",
    text: "Changed the devlog after withdrawing the review.", image_url: "https://example.com/progress-2.jpg",
  });
  assert.equal(editAfterWithdraw.status, 302);
  assert.equal((await store.get("journal", "log_local")).title, "Updated after withdrawal");

  await store.put("submission", submission.id, { ...submission, phase: "reviewed", decision: "changes", event: "review.changes" });
  await store.put("project", "cq_local", { ...(await store.get("project", "cq_local")), status: "needs_changes", isUpdate: false, updateMessage: "" });
  const openReviews = await agent.get("/admin/reviews");
  assert.doesNotMatch(openReviews.text, /Digital receiver/);
  assert.match(openReviews.text, /REVIEWED \/ 1/);
  const reviewedReviews = await agent.get("/admin/reviews?view=reviewed");
  assert.equal(reviewedReviews.status, 200);
  assert.match(reviewedReviews.text, /Digital receiver/);
  assert.match(reviewedReviews.text, /View review/);
  const allReviews = await agent.get("/admin/reviews?view=all&q=digital&assignment=unassigned");
  assert.match(allReviews.text, /Digital receiver/);
  const noMatches = await agent.get("/admin/reviews?view=all&q=not-a-real-project");
  assert.match(noMatches.text, /No submissions match these filters/);
  await store.put("journal", "log_resubmit", {
    id: "log_resubmit", projectId: "cq_local", title: "Addressed review feedback",
    text: "Completed another decoding pass and documented the requested changes.",
    imageUrl: "https://example.com/resubmit.jpg", imageUrls: ["https://example.com/resubmit.jpg"],
    entryDate: "2026-09-01", minutes: 366, createdAt: "2026-09-01T00:00:00.000Z", updatedAt: "2026-09-01T00:00:00.000Z",
  });
  const changesPage = await agent.get("/app/projects/cq_local");
  assert.doesNotMatch(changesPage.text, /Mark this as an update/);
  assert.doesNotMatch(changesPage.text, /Before you can ship/);
  const resubmit = await agent.post("/app/projects/cq_local/submit").type("form").send({ _csrf: csrf(changesPage.text) });
  assert.equal(resubmit.status, 302);
  assert.equal((await store.list("submission")).length, 2);
  assert.equal((await store.get("project", "cq_local")).status, "submitted");
});

test("organizer Hackatime diagnostics explain the stored baseline and unlogged delta", () => {
  const diagnostics = buildHackatimeDiagnostics({
    hackatimeProjects: ["morse-trainer"],
    hackatimeBaseline: { "morse-trainer": 4200 },
    hackatimeSelectionUpdatedAt: "2026-10-23T11:00:00.000Z",
  }, [{
    id: "log_1", title: "First update", entryDate: "2026-10-23", minutes: 3.33,
    hackatimeSnapshot: { "morse-trainer": 4400 },
  }], {
    configured: true, connected: true, connectedAt: "2026-10-23T10:00:00.000Z",
    fetchedAt: "2026-10-23T11:05:00.000Z", account: { username: "maker" },
    projects: [{ name: "morse-trainer", totalSeconds: 8006, mostRecentHeartbeat: "2026-10-23T11:04:00.000Z", languages: ["Python"] }],
  });

  assert.equal(diagnostics.status, "current");
  assert.equal(diagnostics.projects[0].baselineLabel, "1 hr 10 min");
  assert.equal(diagnostics.projects[0].comparisonLabel, "1 hr 13 min");
  assert.equal(diagnostics.projects[0].currentLabel, "2 hr 13 min");
  assert.equal(diagnostics.projects[0].unloggedLabel, "1 hr");
  assert.equal(diagnostics.unloggedLabel, "1 hr");
  assert.equal(diagnostics.snapshots[0].values[0].label, "1 hr 13 min");
});

test("hardware funding is approved and issued before a final ship can enter review", async () => {
  const config = getConfig({ nodeEnv: "development", baseUrl: "http://localhost:3000", devAuthBypass: true, dataEncryptionKey: Buffer.alloc(32, 9).toString("base64"), adminEmails: "hardware@example.com" });
  const store = new LocalEncryptedStore(config, { memory: true });
  const notifications = [];
  const slackNotifier = {
    fundingSubmitted: () => notifications.push("submitted"),
    fundingDecision: (_maker, _project, fundingRequest) => notifications.push(fundingRequest.status),
    fundingIssued: () => notifications.push("issued"),
  };
  const app = await createApp({ config, store, slackNotifier, logger: { info() {}, error() {} } });
  const agent = request.agent(app);
  await agent.post("/auth/dev-login").type("form").send({ name: "Hardware reviewer", email: "hardware@example.com", return_to: "/app" });
  const user = (await store.list("user"))[0]; const initialHertz = user.hertz; const timestamp = "2026-09-01T00:00:00.000Z";
  await store.put("project", "cq_hardware", {
    id: "cq_hardware", userId: user.id, title: "Pocket receiver", description: "A portable amateur radio receiver with a simple RF front end.", repoUrl: "https://github.com/maker/receiver", demoUrl: "https://example.com/demo", thumbnailUrl: "https://example.com/receiver.jpg", hackatimeProjects: [], hackatimeBaseline: {}, evidence: ["commits", "elapsed", "devlog"], track: "hardware", status: "building", projectType: "radio-electronics", radioRelevance: "It receives amateur radio signals with an accessible portable receiver.", countryCode: "AU", licenseGoal: "Foundation", callsign: "", aiStatement: "", tags: [], isUpdate: false, updateMessage: "", originalWork: true, notSchoolAssignment: true, notPaidHackClubWork: true, buildPlan: "Design the RF front end, assemble the receiver, then test it with a local repeater.", bom: "Receiver IC — 1 — $55 — https://example.com/parts/receiver", bomItems: [{ name: "Receiver IC", purpose: "RF receiver", quantity: 1, unitCost: 55, link: "https://example.com/parts/receiver", distributor: "Example Parts" }], designUrl: "https://github.com/maker/receiver/tree/main/hardware", testPlan: "Receive a known local signal and document the measured output.", createdAt: timestamp, updatedAt: timestamp,
  });
  await store.put("journal", "log_hardware_design", { id: "log_hardware_design", projectId: "cq_hardware", title: "Designed receiver front end", text: "Documented the receiver front end and selected the exact parts for the build.", minutes: 720, entryDate: "2026-09-01", imageUrls: ["https://example.com/design.jpg"], createdAt: timestamp, updatedAt: timestamp });
  const page = await agent.get("/app/projects/cq_hardware");
  const requestFunding = await agent.post("/app/projects/cq_hardware/funding/submit").type("form").send({ _csrf: csrf(page.text) });
  assert.equal(requestFunding.status, 302);
  const funding = (await store.list("funding_request"))[0];
  assert.equal(funding.requestedUsd, 55);
  assert.equal(funding.fundingCapUsd, 60);
  assert.deepEqual(funding.designJournalIds, ["log_hardware_design"]);
  assert.equal((await store.get("project", "cq_hardware")).status, "funding_submitted");
  const fundingReview = await agent.get(`/admin/funding/${funding.id}`);
  assert.equal(fundingReview.status, 200);
  const approve = await agent.post(`/admin/funding/${funding.id}/decision`).type("form").send({ _csrf: csrf(fundingReview.text), decision: "approved", design_checked: "1", bom_checked: "1", plan_checked: "1", approved_usd: "55", note_to_maker: "Looks buildable." });
  assert.equal(approve.status, 302);
  assert.equal((await store.get("funding_request", funding.id)).status, "second_pass");
  const secondAgent = request.agent(app);
  await secondAgent.post("/auth/dev-login").type("form").send({ name: "Second pass", email: "second-pass@example.com", return_to: "/admin" });
  const secondUser = (await store.list("user")).find((item) => item.email === "second-pass@example.com");
  await store.put("user", secondUser.id, { ...secondUser, roles: ["participant", "second_pass_reviewer"], role: "participant" });
  const secondFundingReview = await secondAgent.get(`/admin/funding/${funding.id}`);
  const secondApprove = await secondAgent.post(`/admin/funding/${funding.id}/second-pass`).type("form").send({ _csrf: csrf(secondFundingReview.text), decision: "approved", approved_usd: "55", note_to_maker: "Looks buildable.", internal_note: "Confirmed." });
  assert.equal(secondApprove.status, 302);
  assert.equal((await store.get("funding_request", funding.id)).status, "approved_internal");
  assert.equal((await store.get("funding_request", funding.id)).review.approvedUsd, 55);
  assert.equal((await store.get("project", "cq_hardware")).status, "funding_submitted");
  assert.deepEqual((await store.get("project", "cq_hardware")).fundedDesignJournalIds, ["log_hardware_design"]);
  assert.equal((await store.get("user", user.id)).hertz, initialHertz);
  assert.deepEqual(notifications, ["submitted"]);
  const pendingPage = await agent.get(`/app/projects/cq_hardware`);
  assert.match(pendingPage.text, /Under review/);
  assert.doesNotMatch(pendingPage.text, /Looks buildable\./);
  const internalPage = await agent.get(`/admin/funding/${funding.id}`);
  assert.match(internalPage.text, /Approved internally · submitted/);
  const secondInternalPage = await secondAgent.get(`/admin/funding/${funding.id}`);
  assert.doesNotMatch(secondInternalPage.text, /Mark approved and notify maker/);
  const unauthorizedConfirm = await secondAgent.post(`/admin/funding/${funding.id}/approve`).type("form").send({ _csrf: csrf(secondInternalPage.text) });
  assert.equal(unauthorizedConfirm.status, 302);
  assert.equal((await store.get("funding_request", funding.id)).status, "approved_internal");
  assert.deepEqual(notifications, ["submitted"]);
  const confirmations = await Promise.all([
    agent.post(`/admin/funding/${funding.id}/approve`).type("form").send({ _csrf: csrf(internalPage.text) }),
    agent.post(`/admin/funding/${funding.id}/approve`).type("form").send({ _csrf: csrf(internalPage.text) }),
  ]);
  assert.deepEqual(confirmations.map((response) => response.status), [302, 302]);
  assert.equal((await store.get("funding_request", funding.id)).status, "approved");
  assert.equal((await store.get("project", "cq_hardware")).status, "funding_approved");
  assert.deepEqual(notifications, ["submitted", "approved"]);
  const approvedPage = await agent.get(`/admin/funding/${funding.id}`);
  const issue = await agent.post(`/admin/funding/${funding.id}/issue`).type("form").send({ _csrf: csrf(approvedPage.text), hcb_grant_reference: "grant-123" });
  assert.equal(issue.status, 302);
  assert.equal((await store.get("funding_request", funding.id)).status, "issued");
  assert.equal((await store.get("project", "cq_hardware")).status, "funding_issued");
  assert.equal((await store.get("program_funding", `grant_${funding.id}`)).status, "issued");
  assert.equal((await store.get("program_funding", `grant_${funding.id}`)).issued, true);
  assert.deepEqual(notifications, ["submitted", "approved", "issued"]);
});

test("Unified funding confirms a hardware project and awards its approved build time", async () => {
  const config = getConfig({ nodeEnv: "development", baseUrl: "http://localhost:3000", devAuthBypass: true, dataEncryptionKey: Buffer.alloc(32, 6).toString("base64"), adminEmails: "issuer@example.com" });
  const store = new LocalEncryptedStore(config, { memory: true });
  const notifications = [];
  const app = await createApp({
    config, store,
    githubClient: { repository: async () => ({ available: false, error: "Unavailable" }) },
    slackNotifier: { projectDecision: (_maker, _project, event) => notifications.push(event) },
    logger: { info() {}, error() {} },
  });
  const issuer = request.agent(app);
  await issuer.post("/auth/dev-login").type("form").send({ name: "Issuer", email: "issuer@example.com", return_to: "/admin" });
  await store.put("user", "maker", { id: "maker", name: "Maker", email: "maker@example.com", hertz: 0 });
  await store.put("project", "hardware_final", {
    id: "hardware_final", userId: "maker", title: "Receiver", track: "hardware", status: "project_approved_internal",
    projectType: "radio-electronics", radioRelevance: "Receives amateur radio signals", repoUrl: "https://example.com/receiver",
    hackatimeProjects: [], countryCode: "AU", createdAt: "2026-12-01T00:00:00.000Z", updatedAt: "2026-12-01T00:00:00.000Z",
  });
  await store.put("submission", "ship_hardware", {
    id: "ship_hardware", projectId: "hardware_final", phase: "awaiting_unified", decision: "project_approved_internal",
    review: { approved_minutes: 60, approved_hours: 1 }, createdAt: "2026-12-01T00:00:00.000Z", updatedAt: "2026-12-01T00:00:00.000Z",
  });
  const detail = await issuer.get("/admin/reviews/ship_hardware");
  assert.match(detail.text, /Approved internally/);
  assert.deepEqual(notifications, []);
  const recorded = await issuer.post("/admin/reviews/ship_hardware/submit-to-unified").type("form").send({ _csrf: csrf(detail.text) });
  assert.equal(recorded.status, 302);
  assert.equal((await store.get("submission", "ship_hardware")).decision, "submitted_to_unified");
  assert.deepEqual(notifications, []);
  const submitted = await issuer.get("/admin/reviews/ship_hardware");
  const confirmed = await issuer.post("/admin/reviews/ship_hardware/confirm-funding").type("form").send({ _csrf: csrf(submitted.text) });
  assert.equal(confirmed.status, 302);
  assert.equal((await store.get("submission", "ship_hardware")).decision, "approved");
  assert.equal((await store.get("project", "hardware_final")).status, "approved");
  assert.equal((await store.get("user", "maker")).hertz, 5);
  assert.equal((await store.get("program_funding", "hours_ship_hardware")).generatedUsd, 5);
  assert.deepEqual(notifications, ["review.approved"]);
});

test("hardware funding rejects a BOM above the documented design-time cap", async () => {
  const config = getConfig({ nodeEnv: "development", baseUrl: "http://localhost:3000", devAuthBypass: true, dataEncryptionKey: Buffer.alloc(32, 7).toString("base64"), adminEmails: "hardware@example.com" });
  const store = new LocalEncryptedStore(config, { memory: true });
  const app = await createApp({ config, store, logger: { info() {}, error() {} } });
  const agent = request.agent(app);
  await agent.post("/auth/dev-login").type("form").send({ name: "Hardware maker", email: "hardware@example.com", return_to: "/app" });
  const user = (await store.list("user"))[0];
  await store.put("project", "cq_cap", {
    id: "cq_cap", userId: user.id, title: "Small receiver", description: "A compact receiver project for testing the funding limit.", repoUrl: "https://github.com/maker/small-receiver", demoUrl: "", thumbnailUrl: "", hackatimeProjects: [], hackatimeBaseline: {}, evidence: ["commits", "elapsed", "devlog"], track: "hardware", status: "building", projectType: "radio-electronics", radioRelevance: "This receiver directly receives amateur radio signals for testing.", countryCode: "AU", licenseGoal: "", callsign: "", aiStatement: "", tags: [], isUpdate: false, updateMessage: "", originalWork: true, notSchoolAssignment: true, notPaidHackClubWork: true, buildPlan: "Design and assemble the receiver, then test it with a known signal source.", bom: "", bomItems: [], designUrl: "https://github.com/maker/small-receiver/tree/main/hardware", firmwareUrl: "", testPlan: "Receive a known signal and document the measured output clearly.", createdAt: "2026-10-26T00:00:00.000Z", updatedAt: "2026-10-26T00:00:00.000Z",
  });
  await store.put("journal", "log_short_design", { id: "log_short_design", projectId: "cq_cap", title: "Initial design", text: "Selected the receiver architecture and documented the first schematic.", minutes: 60, phase: "design", entryDate: "2026-10-26", imageUrls: ["https://example.com/design.jpg"], createdAt: "2026-10-26T00:00:00.000Z", updatedAt: "2026-10-26T00:00:00.000Z" });
  const page = await agent.get("/app/projects/cq_cap");
  const response = await agent.post("/app/projects/cq_cap/funding/submit").type("form").send({
    _csrf: csrf(page.text), build_plan: "Design and assemble the receiver, then test it with a known signal source.",
    bom_items: JSON.stringify([{ name: "Receiver", purpose: "Receive signals", quantity: 1, unitCost: 20, link: "https://example.com/receiver", distributor: "Example" }]),
    design_url: "https://github.com/maker/small-receiver/tree/main/hardware", test_plan: "Receive a known signal and document the measured output clearly.",
  });
  assert.equal(response.status, 302);
  assert.equal((await store.list("funding_request")).length, 0);
  assert.equal((await store.get("project", "cq_cap")).status, "building");
});
