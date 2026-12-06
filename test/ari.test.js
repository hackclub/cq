import assert from "node:assert/strict";
import test from "node:test";
import { applyAriEvent, signAriBody, verifyAriDelivery } from "../src/ari.js";
import { LocalEncryptedStore } from "../src/store.js";

const config = {
  dataEncryptionKey: Buffer.alloc(32, 9).toString("base64"),
  isProduction: false,
  localDataPath: "/tmp/cq-test-unused.json",
};

test("Ari delivery signatures cover timestamp, delivery ID, and exact body", () => {
  const rawBody = JSON.stringify({ event: "review.approved", external_id: "cq_1" });
  const timestamp = String(Math.floor(Date.now() / 1000));
  const deliveryId = "delivery_1";
  const secret = "whsec_test";
  const signature = signAriBody(`${timestamp}.${deliveryId}.${rawBody}`, secret);
  assert.equal(verifyAriDelivery({ rawBody, timestamp, deliveryId, signature, secret }), true);
  assert.equal(verifyAriDelivery({ rawBody: `${rawBody} `, timestamp, deliveryId, signature, secret }), false);
  assert.equal(verifyAriDelivery({ rawBody, timestamp: "1", deliveryId, signature, secret }), false);
});

test("Ari approval waits for funding without awarding hertz or notifying", async () => {
  const store = new LocalEncryptedStore(config, { memory: true });
  await store.put("user", "user_1", { id: "user_1", hertz: 2, updatedAt: "" });
  await store.put("project", "cq_1", { id: "cq_1", userId: "user_1", status: "submitted", updatedAt: "" });
  await store.put("submission", "ship_1", {
    id: "ship_1", projectId: "cq_1", externalId: "cq_1", phase: "review", createdAt: "2026-01-01", updatedAt: "",
  });
  const approved = {
    event: "review.approved",
    decision: "approved",
    id: "AR-1",
    external_id: "cq_1",
    review: { approved_minutes: 125, approved_hours: 2 },
  };
  const result = await applyAriEvent(store, approved, "delivery_1");
  assert.equal(result.event, null);
  await applyAriEvent(store, approved, "delivery_1");
  assert.equal((await store.get("user", "user_1")).hertz, 2);
  assert.equal((await store.get("project", "cq_1")).status, "project_approved_internal");
  assert.equal((await store.get("submission", "ship_1")).decision, "project_approved_internal");
  assert.equal((await store.list("audit")).length, 1);

  const internal = await store.get("submission", "ship_1");
  await store.put("submission", "ship_1", { ...internal, phase: "awaiting_funding", decision: "submitted_to_unified" });
  const again = await applyAriEvent(store, approved, "delivery_3");
  assert.equal(again.event, null);
  assert.equal((await store.get("submission", "ship_1")).decision, "submitted_to_unified");
  assert.equal((await store.get("user", "user_1")).hertz, 2);

  await applyAriEvent(store, {
    event: "review.reverted",
    decision: null,
    id: "AR-1",
    external_id: "cq_1",
    review: {},
  }, "delivery_2");
  assert.equal((await store.get("user", "user_1")).hertz, 2);
  assert.equal((await store.get("project", "cq_1")).status, "building");
  assert.equal((await store.list("audit")).length, 3);
});
