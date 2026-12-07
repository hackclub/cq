import assert from "node:assert/strict";
import test from "node:test";
import request from "supertest";
import { createApp } from "../src/app.js";
import { getConfig } from "../src/config.js";
import { LocalEncryptedStore } from "../src/store.js";

test("all projects appear in Explore and have public link pages", async () => {
  const config = getConfig({ nodeEnv: "development", baseUrl: "http://localhost:3000", devAuthBypass: true });
  const store = new LocalEncryptedStore(config, { memory: true });
  const app = await createApp({ config, store, logger: { info() {}, error() {} } });
  const base = { userId: "maker", track: "software", tags: ["APRS"], repoUrl: "https://github.com/hackclub/cq", demoUrl: "https://example.com/demo", thumbnailUrl: "https://example.com/image.png", description: "Approved description", radioRelevance: "Radio relevance", updatedAt: "2026-12-01T00:00:00Z" };
  await store.put("project", "listed", { ...base, id: "listed", title: "Unreviewed edit", description: "Secret draft text", status: "approved" });
  await store.put("project", "second", { ...base, id: "second", title: "Second project", status: "approved" });
  await store.put("project", "pending", { ...base, id: "pending", title: "Pending project", status: "submitted" });
  await store.put("project", "building", { ...base, id: "building", title: "Early build", description: "Work in progress", status: "building", privateNotes: "Internal only" });
  await store.put("project", "archived", { ...base, id: "archived", title: "Archived project", status: "archived" });
  await store.put("submission", "approved", { id: "approved", projectId: "listed", decision: "approved", updatedAt: "2026-11-30T00:00:00Z", projectSnapshot: { ...base, title: "Approved project", description: "Approved description" } });

  const explore = await request(app).get("/explore").expect(200);
  assert.match(explore.text, /Approved project/);
  assert.match(explore.text, /Second project/);
  assert.match(explore.text, /Pending project|Early build|Archived project/);
  for (const hidden of ["Unreviewed edit", "Secret draft text", "Internal only"]) assert.doesNotMatch(explore.text, new RegExp(hidden));
  const detail = await request(app).get("/app/projects/listed").expect(200);
  assert.match(detail.text, /Approved description/);
  assert.doesNotMatch(detail.text, /Secret draft text|Edit project|maker@example\.com/);
  await request(app).get("/app/projects/second").expect(200);
  await request(app).get("/app/projects/pending").expect(200);
  const building = await request(app).get("/app/projects/building").expect(200);
  assert.match(building.text, /Work in progress/);
  assert.doesNotMatch(building.text, /Internal only/);
  await request(app).get("/app/projects/archived").expect(200);
  await request(app).get("/app/projects/missing").expect(404);
  await request(app).get("/explore?track=hardware").expect(200).then((res) => assert.doesNotMatch(res.text, /Approved project/));
  await request(app).get("/explore?q=APRS").expect(200).then((res) => assert.match(res.text, /Approved project/));

  const owner = request.agent(app);
  await owner.post("/auth/dev-login").type("form").send({ name: "Maker", email: "maker@example.com" }).expect(302);
  const user = (await store.list("user")).find((entry) => entry.email === "maker@example.com");
  await store.put("project", "listed", { ...(await store.get("project", "listed")), userId: user.id, hackatimeProjects: [], hackatimeBaseline: {} });
  const ownerPage = await owner.get("/app/projects/listed").expect(200);
  assert.match(ownerPage.text, /Edit project/);
  const visitor = request.agent(app);
  await visitor.post("/auth/dev-login").type("form").send({ name: "Visitor", email: "visitor@example.com" }).expect(302);
  const visitorPage = await visitor.get("/app/projects/listed").expect(200);
  assert.match(visitorPage.text, /Approved description/);
  assert.doesNotMatch(visitorPage.text, /Edit project|Secret draft text/);
});
