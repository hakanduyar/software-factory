import assert from "node:assert/strict";
import { it } from "node:test";
import type { Plan, PlanPhase } from "../src/planning/planTypes.js";
import { tickApprovedPlanQueue, type ApprovedPlanQueueDeps, type QueueCheckpoint } from "../src/supervision/approvedPlanQueue.js";
import { newPlanning, planAtReview, authorizePlanHuman, PLAN_HUMAN } from "./support/planFixtures.js";

async function fixture() {
  const context = await newPlanning();
  const draft = await planAtReview(context);
  const plan = await context.service.approve(draft.id, PLAN_HUMAN, authorizePlanHuman(context.factory), undefined, { deferDrive: true });
  let rows: Plan[] = [plan];
  let saved: QueueCheckpoint = {};
  let calls = 0; let probes = 0;
  const deps: ApprovedPlanQueueDeps = {
    plans: { async listByProject() { return rows; }, async findById(id) { return rows.find(p => p.id === id); } },
    state: { async verifiedPhase(id) { return rows.find(p => p.id === id)!.phase; } },
    advancer: { async resume(id, digest) { calls++; const before = rows.find(p => p.id === id)!; assert.equal(digest, before.approvedDigest); assert.equal(saved.pending?.planId, id, "claim durable before callback"); const after = { ...before, version: before.version + 1, phase: "WAITING_FOR_HUMAN" as const }; rows = rows.map(p => p.id === id ? after : p); return after; } },
    async probe() { probes++; return { state: "AVAILABLE", reason: "offline included fixture", billingMode: "INCLUDED_SUBSCRIPTION" }; },
    checkpoint: { async load() { return structuredClone(saved); }, async save(value) { saved = structuredClone(value); } },
  };
  return { context, plan, deps, setRows(value: Plan[]) { rows = value; }, get saved() { return saved; }, get calls() { return calls; }, get probes() { return probes; } };
}
it("deferred approved work settles once, replay skips it and next tick selects next eligible plan", async () => {
  const f = await fixture();
  const second = { ...f.plan, id: `${f.plan.id}-second` as Plan["id"], startedAt: f.plan.startedAt + 1 };
  f.setRows([f.plan, second]);
  assert.equal((await tickApprovedPlanQueue(f.deps, f.context.projectId)).planId, f.plan.id);
  assert.equal((await tickApprovedPlanQueue({ ...f.deps }, f.context.projectId)).planId, second.id);
  assert.equal((await tickApprovedPlanQueue(f.deps, f.context.projectId)).kind, "IDLE");
  assert.equal(f.calls, 2);
});
it("empty, paused, unapproved, blocked and manually executing work causes no model or probe", async () => {
  const f = await fixture();
  assert.equal((await tickApprovedPlanQueue(f.deps, f.context.projectId, true)).kind, "PAUSED");
  for (const phase of ["PLAN_REVIEW", "BLOCKED", "EXECUTING", "COMPLETED"] as PlanPhase[]) {
    f.setRows([{ ...f.plan, phase }]);
    assert.equal((await tickApprovedPlanQueue(f.deps, f.context.projectId)).kind, "IDLE");
  }
  f.setRows([]);
  assert.equal((await tickApprovedPlanQueue(f.deps, f.context.projectId)).kind, "IDLE");
  assert.equal(f.calls, 0); assert.equal(f.probes, 0);
});
it("failed callback stays uncertain across a new instance and changed version", async () => {
  const f = await fixture();
  const deps = { ...f.deps, advancer: { async resume(): Promise<Plan> { throw Error("lost callback"); } } };
  assert.equal((await tickApprovedPlanQueue(deps, f.context.projectId)).kind, "UNCERTAIN");
  f.setRows([{ ...f.plan, version: f.plan.version + 1 }]);
  assert.equal((await tickApprovedPlanQueue({ ...f.deps }, f.context.projectId)).kind, "UNCERTAIN");
  assert.ok(f.saved.pending); assert.equal(f.calls, 0);
});
it("same version replay is consumed and verified terminal reconciliation permits the next plan", async () => {
  const f = await fixture();
  await tickApprovedPlanQueue(f.deps, f.context.projectId);
  f.setRows([f.plan]);
  assert.equal((await tickApprovedPlanQueue({ ...f.deps }, f.context.projectId)).kind, "IDLE");
  assert.equal(f.calls, 1);
  const next = { ...f.plan, id: `${f.plan.id}-next` as Plan["id"], startedAt: f.plan.startedAt + 1 };
  await f.deps.checkpoint.save({ pending: { planId: f.plan.id, version: f.plan.version, digest: f.plan.approvedDigest! } });
  f.setRows([{ ...f.plan, phase: "BLOCKED" }, next]);
  assert.equal((await tickApprovedPlanQueue({ ...f.deps }, f.context.projectId)).planId, next.id);
  assert.equal(f.calls, 2);
});
it("unknown or paid billing and false approval authority refuse before callback", async () => {
  const f = await fixture();
  for (const billingMode of ["UNKNOWN", "USAGE_BILLED"] as const) {
    const probe: ApprovedPlanQueueDeps["probe"] = async () => ({ state: "AVAILABLE", reason: "not included", billingMode });
    assert.equal((await tickApprovedPlanQueue({ ...f.deps, probe }, f.context.projectId)).kind, "INELIGIBLE");
  }
  assert.equal((await tickApprovedPlanQueue({ ...f.deps, state: { async verifiedPhase() { return "RECOVERY_REQUIRED"; } } }, f.context.projectId)).kind, "IDLE");
  assert.equal(f.calls, 0); assert.equal(f.saved.pending, undefined);
});
it("changed approved digest before child launch refuses", async () => {
  const f = await fixture();
  const deps = { ...f.deps, plans: { ...f.deps.plans, async findById() { return { ...f.plan, approvedDigest: "changed" }; } } };
  assert.equal((await tickApprovedPlanQueue(deps, f.context.projectId)).kind, "CHANGED");
  assert.equal(f.calls, 0);
});
it("authority recovery projection preserves pending uncertainty and refuses an eligible successor", async () => {
  const f = await fixture();
  const pending = { planId: f.plan.id, version: f.plan.version, digest: f.plan.approvedDigest! };
  await f.deps.checkpoint.save({ pending });
  f.setRows([f.plan, { ...f.plan, id: `${f.plan.id}-next` as Plan["id"] }]);
  const state: ApprovedPlanQueueDeps["state"] = { async verifiedPhase() { return "RECOVERY_REQUIRED"; } };
  assert.equal((await tickApprovedPlanQueue({ ...f.deps, state }, f.context.projectId)).kind, "UNCERTAIN");
  assert.deepEqual(f.saved.pending, pending);
  assert.equal(f.calls, 0); assert.equal(f.probes, 0);
});
it("post-callback authority recovery preserves the original claim", async () => {
  const f = await fixture();
  const state: ApprovedPlanQueueDeps["state"] = { async verifiedPhase() { return f.calls === 0 ? "APPROVED" : "RECOVERY_REQUIRED"; } };
  assert.equal((await tickApprovedPlanQueue({ ...f.deps, state }, f.context.projectId)).kind, "UNCERTAIN");
  assert.ok(f.saved.pending); assert.equal(f.calls, 1);
});
it("host drains settled successors immediately within the bound and stops on all other outcomes", async () => {
  const { drainQueue } = await import(new URL("../../scripts/orchestration/approved-plan-queue.mjs", import.meta.url).href);
  let calls = 0;
  const results = await drainQueue(async () => ({ kind: ++calls < 3 ? "SETTLED" : "IDLE" }), () => false, 4);
  assert.deepEqual(results.map((r: { kind: string }) => r.kind), ["SETTLED", "SETTLED", "IDLE"]);
  calls = 0;
  await drainQueue(async () => { calls++; return { kind: "SETTLED" }; }, () => false, 4);
  assert.equal(calls, 4);
  for (const kind of ["IDLE", "UNCERTAIN", "INELIGIBLE", "CHANGED", "PAUSED", "BUSY"]) {
    calls = 0;
    await drainQueue(async () => { calls++; return { kind }; }, () => false, 4);
    assert.equal(calls, 1);
  }
  for (const limit of [0, 5, 1.5]) await assert.rejects(drainQueue(async () => { throw Error("must not execute"); }, () => false, limit), /integer from 1 to 4/);
});
it("host rereads pause before a successor callback and defaults to one tick", async () => {
  const { drainQueue } = await import(new URL("../../scripts/orchestration/approved-plan-queue.mjs", import.meta.url).href);
  let paused = false; let calls = 0;
  const result = await drainQueue(async () => { calls++; paused = true; return { kind: "SETTLED" }; }, () => paused, 4);
  assert.equal(calls, 1);
  assert.equal(result[1].kind, "PAUSED");
  calls = 0;
  await drainQueue(async () => { calls++; return { kind: "SETTLED" }; }, () => false);
  assert.equal(calls, 1);
});
