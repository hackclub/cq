import assert from "node:assert/strict";
import test from "node:test";
import { formatUsd, grantProgramValue, makerFundingSummaries, orderProgramValue } from "../src/order-funding.js";

test("order and grant values use their own hours at the two planning rates", () => {
  assert.deepEqual(orderProgramValue({ total: 12.5 }), { hours: 2.5, targetUsd: 12.5, technicalUsd: 21.25 });
  assert.deepEqual(grantProgramValue({ status: "issued", designMinutes: 90, review: { approvedUsd: 6 } }), { hours: 1.5, targetUsd: 7.5, technicalUsd: 12.75, grantUsd: 6 });
  assert.equal(formatUsd(-8.5), "-$8.50");
});

test("maker target excludes pending and cancelled spending and keeps overages visible", () => {
  const summaries = makerFundingSummaries({
    projects: [{ id: "maker_project", userId: "maker" }, { id: "other_project", userId: "other" }],
    submissions: [
      { projectId: "maker_project", decision: "approved", review: { approved_minutes: 120 } },
      { projectId: "maker_project", decision: "submitted_to_unified", review: { approved_minutes: 60 } },
      { projectId: "other_project", decision: "approved", review: { approved_minutes: 600 } },
    ],
    grants: [
      { projectId: "maker_project", status: "issued", designMinutes: 90, review: { approvedUsd: 6 } },
      { projectId: "maker_project", status: "approved", designMinutes: 120, review: { approvedUsd: 10 } },
    ],
    orders: [
      { userId: "maker", status: "received", total: 8 },
      { userId: "maker", status: "fulfilled", total: 12 },
      { userId: "maker", status: "cancelled", total: 20 },
      { userId: "other", status: "received", total: 50 },
    ],
  });
  assert.deepEqual(summaries.get("maker"), {
    approvedMinutes: 120, issuedGrantMinutes: 90, issuedGrantsUsd: 6, shopOrdersUsd: 20,
    hours: 3.5, targetUsd: 17.5, technicalUsd: 29.75, remainingTargetUsd: -8.5,
  });
  assert.equal(summaries.get("other").remainingTargetUsd, 0);
});
