import assert from "node:assert/strict";
import test from "node:test";
import request from "supertest";
import { createApp } from "../src/app.js";
import { getConfig } from "../src/config.js";
import { LocalEncryptedStore } from "../src/store.js";

function csrf(html) { return html.match(/name="_csrf" value="([^"]+)"/)?.[1]; }

test("orders queue separates open work from finished orders and issued grants", async () => {
  const config = getConfig({ nodeEnv: "development", baseUrl: "http://localhost:3000", devAuthBypass: true, adminEmails: "admin@hackclub.com" });
  const store = new LocalEncryptedStore(config, { memory: true });
  const app = await createApp({ config, store, logger: { info() {}, error() {} } });
  const timestamp = "2026-12-20T00:00:00.000Z";
  await store.put("user", "maker", { id: "maker", name: "Radio Maker", email: "maker@example.com", roles: ["participant"], createdAt: timestamp, updatedAt: timestamp });
  const shipping = { shippingName: "Radio Maker", addressLine1: "1 Test Road", city: "Sydney", region: "NSW", postalCode: "2000", country: "Australia" };
  for (const [id, status] of [["open_order", "received"], ["done_order", "fulfilled"], ["refunded_order", "cancelled"]]) {
    await store.put("order", id, { id, userId: "maker", status, total: 20, items: [{ productId: "kit", name: "Antenna kit", unitPrice: 20, quantity: 1 }], shipping, createdAt: timestamp, updatedAt: timestamp });
  }
  await store.put("project", "project_1", { id: "project_1", title: "Portable receiver", userId: "maker", createdAt: timestamp, updatedAt: timestamp });
  await store.put("submission", "approved_build", { id: "approved_build", projectId: "project_1", decision: "approved", review: { approved_minutes: 120 }, createdAt: timestamp, updatedAt: timestamp });
  for (const [id, status] of [["pending_grant", "approved"], ["issued_grant", "issued"]]) {
    await store.put("funding_request", id, { id, projectId: "project_1", userId: "maker", status, designMinutes: 900, review: { approvedUsd: 75 }, createdAt: timestamp, updatedAt: timestamp, ...(status === "issued" ? { issuedAt: timestamp } : {}) });
  }

  const agent = request.agent(app);
  await agent.post("/auth/dev-login").type("form").send({ name: "Admin", email: "admin@hackclub.com" }).expect(302);
  const open = await agent.get("/admin/orders").expect(200);
  assert.match(open.text, /OPEN \/ 2/);
  assert.match(open.text, /FINISHED \/ 3/);
  assert.match(open.text, /open_order/);
  assert.match(open.text, /pending_grant/);
  assert.match(open.text, /Ready to issue/);
  assert.match(open.text, /\$34\.00/);
  assert.match(open.text, /\$127\.50/);
  assert.match(open.text, /-\$30\.00/);
  assert.doesNotMatch(open.text, /done_order|refunded_order|issued_grant/);

  const finished = await agent.get("/admin/orders?view=finished").expect(200);
  assert.match(finished.text, /done_order|refunded_order/);
  assert.match(finished.text, /issued_grant/);
  assert.doesNotMatch(finished.text, /open_order|pending_grant/);
  assert.match(finished.text, /\$75\.00 USD/);

  const grants = await agent.get("/admin/orders?view=all&type=grant&q=Portable").expect(200);
  assert.match(grants.text, /pending_grant/);
  assert.match(grants.text, /issued_grant/);
  assert.doesNotMatch(grants.text, /open_order/);

  const detail = await agent.get("/admin/orders/open_order").expect(200);
  assert.match(detail.text, /1 Test Road/);
  assert.match(detail.text, /4 hours equivalent/);
  assert.match(detail.text, /\$34\.00/);
  assert.match(detail.text, /-\$30\.00/);
  const grantDetail = await agent.get("/admin/funding/issued_grant").expect(200);
  assert.match(grantDetail.text, /15 documented design hours/);
  assert.match(grantDetail.text, /\$127\.50/);
  assert.match(grantDetail.text, /-\$30\.00/);
  await agent.post("/admin/orders/open_order").type("form").send({ _csrf: csrf(detail.text), status: "fulfilled" }).expect(302).expect("Location", "/admin/orders/open_order");
  assert.equal((await store.get("order", "open_order")).status, "fulfilled");
  const after = await agent.get("/admin/orders").expect(200);
  assert.doesNotMatch(after.text, /<small>open_order<\/small>/);
  assert.match((await agent.get("/admin/orders?view=finished")).text, /<small>open_order<\/small>/);
  assert.equal((await store.get("funding_request", "issued_grant")).status, "issued");

  await store.put("user", "fulfilment", { id: "fulfilment", name: "Fulfilment", email: "fulfilment@example.com", roles: ["participant", "fulfilment_manager"], createdAt: timestamp, updatedAt: timestamp });
  const fulfilmentAgent = request.agent(app);
  await fulfilmentAgent.post("/auth/dev-login").type("form").send({ name: "Fulfilment", email: "fulfilment@example.com" }).expect(302);
  const fulfilmentPage = await fulfilmentAgent.get("/admin/orders?view=all&type=grant").expect(200);
  assert.match(fulfilmentPage.text, /<small>open_order<\/small>/);
  assert.doesNotMatch(fulfilmentPage.text, /pending_grant|issued_grant|Hardware grants/);
});
