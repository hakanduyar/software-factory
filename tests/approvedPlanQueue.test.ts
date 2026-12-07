import assert from "node:assert/strict";
import { it } from "node:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { writeState, type DurableState } from "./support/queueRestartChild.js";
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

// ---- restart recovery across genuinely separate OS processes ----------------
// State shared between processes is ONE disk file (atomic-rename writes).
function spawnTick(mode: string, file: string): { status: number | null; kind?: string; planId?: string } {
  const child = fileURLToPath(new URL("./support/queueRestartChild.js", import.meta.url));
  const r = spawnSync(process.execPath, [child, mode, file], { encoding: "utf8", timeout: 60_000 });
  return { status: r.status, ...(r.stdout ? JSON.parse(r.stdout) as { kind: string; planId?: string } : {}) };
}
async function durable(plans: (f: Awaited<ReturnType<typeof fixture>>) => Plan[]) {
  const f = await fixture();
  const dir = mkdtempSync(join(tmpdir(), "sf-queue-restart-"));
  const file = join(dir, "state.json");
  writeState(file, { projectId: f.context.projectId, plans: plans(f), checkpoint: {}, edits: {} });
  return { dir, file, read: () => JSON.parse(readFileSync(file, "utf8")) as DurableState };
}

it("process dies after edit+terminal state commit but before ACK: fresh process recovers, advances once, replay is a no-op", async () => {
  const d = await durable(f => [f.plan, { ...f.plan, id: `${f.plan.id}-second` as Plan["id"], startedAt: f.plan.startedAt + 1 }]);
  try {
    const [first, second] = d.read().plans.map(p => p.id);
    // Process A: claims plan 1, performs the one accepted edit, commits WAITING_FOR_HUMAN, dies (exit 86) before settle.
    const a = spawnTick("crash-after-commit", d.file);
    assert.equal(a.status, 86);
    let s = d.read();
    assert.deepEqual(s.edits, { [first!]: 1 });
    assert.equal(s.plans[0]!.phase, "WAITING_FOR_HUMAN");
    assert.equal(s.plans[1]!.phase, "APPROVED", "successor untouched by the dead process");
    assert.equal(s.checkpoint.pending?.planId, first, "pending claim survived the crash; settled was never written");
    assert.equal(s.checkpoint.settled, undefined);
    // Process B: fresh open of the same state. Verified terminal status settles the claim (ACK recovery) and
    // the next eligible approved plan is dispatched exactly once; plan 1 is NOT re-dispatched.
    const b = spawnTick("tick", d.file);
    assert.equal(b.status, 0); assert.equal(b.kind, "SETTLED"); assert.equal(b.planId, second);
    s = d.read();
    assert.deepEqual(s.edits, { [first!]: 1, [second!]: 1 });
    assert.equal(s.checkpoint.settled?.planId, second); assert.equal(s.checkpoint.pending, undefined);
    // Process C: replay. Nothing is lost or duplicated.
    const c = spawnTick("tick", d.file);
    assert.equal(c.status, 0); assert.equal(c.kind, "IDLE");
    assert.deepEqual(d.read().edits, { [first!]: 1, [second!]: 1 });
  } finally { rmSync(d.dir, { recursive: true, force: true }); }
});

it("persisted pending claim with ambiguous non-terminal phase stays UNCERTAIN across fresh processes: no re-dispatch, no successor", async () => {
  const d = await durable(f => [{ ...f.plan, phase: "EXECUTING" }, { ...f.plan, id: `${f.plan.id}-second` as Plan["id"], startedAt: f.plan.startedAt + 1 }]);
  try {
    const first = d.read().plans[0]!;
    const pending = { planId: first.id, version: first.version, digest: first.approvedDigest! };
    const seeded = d.read(); seeded.checkpoint = { pending }; writeState(d.file, seeded);
    for (let i = 0; i < 2; i++) { // two independent fresh processes
      const r = spawnTick("tick", d.file);
      assert.equal(r.status, 0); assert.equal(r.kind, "UNCERTAIN"); assert.equal(r.planId, first.id);
      const s = d.read();
      assert.deepEqual(s.checkpoint, { pending }, "pending preserved verbatim");
      assert.deepEqual(s.edits, {}, "no dispatch of the claimed plan or its successor");
      assert.equal(s.plans[1]!.phase, "APPROVED", "successor not started");
    }
  } finally { rmSync(d.dir, { recursive: true, force: true }); }
});

// ---- flock lease: only success and the explicit conflict code are decisions ---
type FlockResult = { status: number | null; signal?: string | null; error?: Error; stderr?: string };
async function lease(result: FlockResult) {
  const { acquireLease, FLOCK_CONFLICT_EXIT_CODE } = await import(new URL("../../scripts/orchestration/approved-plan-queue.mjs", import.meta.url).href);
  const seen: { cmd: string; args: string[]; stdio: unknown[] }[] = [];
  const spawn = (cmd: string, args: string[], o: { stdio: unknown[] }) => { seen.push({ cmd, args, stdio: o.stdio }); return result; };
  return { run: () => acquireLease(7, spawn) as boolean, seen, code: FLOCK_CONFLICT_EXIT_CODE as number };
}
it("flock status 0 means acquired, with explicit conflict code and inherited lease fd 3", async () => {
  const l = await lease({ status: 0 });
  assert.equal(l.run(), true);
  assert.equal(l.seen[0]!.cmd, "/usr/bin/flock");
  assert.deepEqual(l.seen[0]!.args, ["--nonblock", "--conflict-exit-code", String(l.code), "3"]);
  assert.equal(l.seen[0]!.stdio[3], 7);
});
it("only the explicit flock conflict exit code means BUSY", async () => {
  const l = await lease({ status: 75 });
  assert.equal(l.code, 75);
  assert.equal(l.run(), false);
});
it("generic flock status 1 is a failure, not BUSY", async () => {
  const l = await lease({ status: 1, stderr: "flock: bad file descriptor\n" });
  assert.throws(() => l.run(), /exit status 1: flock: bad file descriptor/);
});
it("spawn error / null status (ENOENT, EACCES, signal) throws an actionable failure, not BUSY", async () => {
  for (const r of [
    { status: null, error: Object.assign(Error("spawnSync /usr/bin/flock ENOENT"), { code: "ENOENT" }) },
    { status: null, error: Object.assign(Error("spawnSync /usr/bin/flock EACCES"), { code: "EACCES" }) },
    { status: null, signal: "SIGKILL" },
  ] as FlockResult[]) {
    const l = await lease(r);
    assert.throws(() => l.run(), /Could not run \/usr\/bin\/flock.*util-linux flock installed/);
  }
});
it("other flock failure codes (e.g. 64 usage) throw", async () => {
  const l = await lease({ status: 64, stderr: "flock: unrecognized option" });
  assert.throws(() => l.run(), /exit status 64.*refusing to proceed/);
});
