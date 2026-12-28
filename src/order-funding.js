const TARGET_USD_PER_HOUR = 5;
const TECHNICAL_USD_PER_HOUR = 8.5;

const cents = (amount) => Math.round(amount * 100) / 100;
const nonnegative = (value) => Math.max(0, Number(value) || 0);

export function formatUsd(amount) {
  const value = cents(Number(amount) || 0);
  return `${value < 0 ? "-" : ""}$${Math.abs(value).toFixed(2)}`;
}

export function orderProgramValue(order) {
  const targetUsd = nonnegative(order.total);
  return {
    hours: targetUsd / TARGET_USD_PER_HOUR,
    targetUsd: cents(targetUsd),
    technicalUsd: cents(targetUsd / TARGET_USD_PER_HOUR * TECHNICAL_USD_PER_HOUR),
  };
}

export function grantProgramValue(grant) {
  const hours = nonnegative(grant.designMinutes) / 60;
  const approved = ["approved_internal", "approved", "issued"].includes(grant.status);
  return {
    hours,
    targetUsd: cents(hours * TARGET_USD_PER_HOUR),
    technicalUsd: cents(hours * TECHNICAL_USD_PER_HOUR),
    grantUsd: cents(nonnegative(approved ? grant.review?.approvedUsd ?? grant.review?.approvedHertz ?? grant.requestedUsd : grant.requestedUsd)),
  };
}

export function makerFundingSummaries({ projects, submissions, grants, orders }) {
  const userByProject = new Map(projects.map((project) => [project.id, project.userId]));
  const summaries = new Map();
  const forUser = (userId) => {
    if (!summaries.has(userId)) summaries.set(userId, { approvedMinutes: 0, issuedGrantMinutes: 0, issuedGrantsUsd: 0, shopOrdersUsd: 0 });
    return summaries.get(userId);
  };
  for (const submission of submissions) {
    const userId = userByProject.get(submission.projectId);
    if (!userId || submission.decision !== "approved") continue;
    forUser(userId).approvedMinutes += nonnegative(submission.review?.approved_minutes ?? nonnegative(submission.review?.approved_hours) * 60);
  }
  for (const grant of grants) {
    const userId = userByProject.get(grant.projectId);
    if (!userId || grant.status !== "issued") continue;
    const summary = forUser(userId);
    summary.issuedGrantMinutes += nonnegative(grant.designMinutes);
    summary.issuedGrantsUsd += grantProgramValue(grant).grantUsd;
  }
  for (const order of orders) {
    if (!order.userId || order.status === "cancelled") continue;
    forUser(order.userId).shopOrdersUsd += nonnegative(order.total);
  }
  for (const summary of summaries.values()) {
    summary.hours = (summary.approvedMinutes + summary.issuedGrantMinutes) / 60;
    summary.targetUsd = cents(summary.hours * TARGET_USD_PER_HOUR);
    summary.technicalUsd = cents(summary.hours * TECHNICAL_USD_PER_HOUR);
    summary.issuedGrantsUsd = cents(summary.issuedGrantsUsd);
    summary.shopOrdersUsd = cents(summary.shopOrdersUsd);
    summary.remainingTargetUsd = cents(summary.targetUsd - summary.issuedGrantsUsd - summary.shopOrdersUsd);
  }
  return summaries;
}
