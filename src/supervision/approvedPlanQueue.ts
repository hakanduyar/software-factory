import type { Plan, PlanPhase } from "../planning/planTypes.js";
import type { PlanRepository } from "../planning/planRepository.js";
import type { ProjectId } from "../domain/ids.js";
import type { PlanAdvancer, PlanStateReader } from "./planBackedExecutor.js";
import type { Classification } from "./resourceClassifier.js";
import type { AuthorizedResource } from "./supervisorPorts.js";
import { checkPlanAuthorization, declaredPlanResources, type DeclaredPlanResource } from "./planAuthorization.js";
import { DENY_ALL_SPENDING, evaluateFinancialSafety, launchAiWorkerAction, observeBilling } from "./financialSafety.js";

export interface QueueClaim { readonly planId: string; readonly version: number; readonly digest: string; }
export interface QueueCheckpoint { readonly pending?: QueueClaim; readonly settled?: QueueClaim; }
export interface ApprovedPlanQueueDeps {
  readonly plans: Pick<PlanRepository, "listByProject" | "findById">;
  readonly state: PlanStateReader;
  readonly advancer: PlanAdvancer;
  readonly probe: (resource: DeclaredPlanResource, plan: Plan) => Promise<Classification>;
  readonly checkpoint: { load(): Promise<QueueCheckpoint>; save(value: QueueCheckpoint): Promise<void> };
}
// RECOVERY_REQUIRED can be an authority-reader projection, not a verified
// terminal outcome. It must never clear an uncertain dispatch claim.
const settledPhases: readonly PlanPhase[] = ["COMPLETED", "WAITING_FOR_HUMAN", "BLOCKED", "REJECTED", "CANCELLED"];

/** Caller holds one OS lease for the whole tick, including the child lifetime. */
export async function tickApprovedPlanQueue(deps: ApprovedPlanQueueDeps, projectId: ProjectId, paused = false): Promise<{ kind: string; planId?: string; detail?: string }> {
  if (paused) return { kind: "PAUSED" };
  let checkpoint = await deps.checkpoint.load();
  if (checkpoint.pending !== undefined) {
    const phase = await deps.state.verifiedPhase(checkpoint.pending.planId);
    if (!settledPhases.includes(phase)) return { kind: "UNCERTAIN", planId: checkpoint.pending.planId };
    checkpoint = { settled: checkpoint.pending };
    await deps.checkpoint.save(checkpoint);
  }
  const plans = [...await deps.plans.listByProject(projectId)].sort((a, b) => a.startedAt - b.startedAt || a.id.localeCompare(b.id));
  for (const plan of plans) {
    // An EXECUTING plan may belong to a manual approve/resume process. Never compete.
    if (plan.phase !== "APPROVED" && plan.phase !== "MATERIALIZING") continue;
    if (!plan.approvedDigest || !plan.approvalId) continue;
    if (checkpoint.settled?.planId === plan.id && checkpoint.settled.version === plan.version) continue;
    if (await deps.state.verifiedPhase(plan.id) !== plan.phase) continue;
    // NO ACTUAL MODEL DISPATCH HAPPENS IN THIS TICK: it only decides whether
    // `deps.advancer.resume` may proceed. The real per-dispatch admission
    // (modelDispatchAdmission.ts) happens later, at the adapter seam
    // (cliWorker.ts/geminiApiAdapter.ts), immediately before the actual
    // provider call that `resume` eventually causes — binding a fresh probe
    // and the exact request bytes at THAT moment. Minting a receipt here
    // would be unforgeable proof of nothing: there is no dispatch yet for it
    // to describe, so a previous revision of this function minted one and
    // immediately discarded it, and hard-coded `financial: { allowed: true }`
    // and a `budget: { maxCalls: 1, usedCalls: 0 }` it never derived from any
    // real per-task call budget. This function retains exactly the checks it
    // can actually perform honestly: eligibility, the FinancialSafetyGate and
    // plan authorization.
    const authorized: AuthorizedResource[] = [];
    for (const resource of declaredPlanResources(plan)) {
      const observed = await deps.probe(resource, plan);
      if (observed.state !== "AVAILABLE") return { kind: "INELIGIBLE", planId: plan.id, detail: observed.reason };
      const action = launchAiWorkerAction({ resourceKey: `${resource.tool}:${resource.model}`, observation: observeBilling({ provider: resource.tool, model: resource.model, billingMode: observed.billingMode }), description: `approved plan ${plan.id} ${resource.role}`, reviewer: resource.role === "reviewer" });
      const verdict = evaluateFinancialSafety(action, { ok: true, value: DENY_ALL_SPENDING });
      if (!verdict.allowed) return { kind: "INELIGIBLE", planId: plan.id, detail: verdict.reason };
      authorized.push({ role: resource.role, provider: resource.tool, model: resource.model, ...(resource.effort === undefined ? {} : { effort: resource.effort }), billingMode: observed.billingMode ?? "UNKNOWN" });
    }
    const authority = checkPlanAuthorization(plan, undefined, authorized);
    if (!authority.ok) return { kind: "INELIGIBLE", planId: plan.id, detail: authority.reason };

    const fresh = await deps.plans.findById(plan.id);
    if (fresh?.version !== plan.version || fresh.approvedDigest !== plan.approvedDigest || fresh.phase !== plan.phase) return { kind: "CHANGED", planId: plan.id };
    const claim = { planId: plan.id, version: plan.version, digest: plan.approvedDigest };
    await deps.checkpoint.save({ pending: claim, ...(checkpoint.settled === undefined ? {} : { settled: checkpoint.settled }) });
    try {
      await deps.advancer.resume(plan.id, plan.approvedDigest);
      const phase = await deps.state.verifiedPhase(plan.id);
      if (!settledPhases.includes(phase)) return { kind: "UNCERTAIN", planId: plan.id };
      await deps.checkpoint.save({ settled: claim });
      return { kind: "SETTLED", planId: plan.id, detail: phase };
    } catch {
      return { kind: "UNCERTAIN", planId: plan.id };
    }
  }
  return { kind: "IDLE" };
}
