/**
 * THE REAL (non-test) `DispatchAdmitter` FACTORY for CLI composition roots
 * (`src/cli/loop.ts`, `src/cli/plan.ts`).
 *
 * `modelDispatchAdmission.ts` deliberately re-derives nothing: it combines
 * decisions a caller already made. This module is that caller for
 * production. It owns exactly one new decision — WHICH PROVIDERS A
 * ZERO-TOKEN PROBE CAN HONESTLY VOUCH FOR — and otherwise reuses the
 * existing `ResourceProbe` (`cliResourceProbe.ts`) and `FinancialSafetyGate`
 * (`financialSafety.ts`) exactly as `approvedPlanQueue.ts` already does.
 *
 * THE ONE NEW DECISION, stated plainly: `claude auth status` reports only
 * `loggedIn`/`subscriptionType`/`authMethod` — never a rate-limit or quota
 * field (see `resourceClassifier.ts`'s `interpretClaudeAuthStatus`). It
 * proves the session is authenticated, not that calling it will succeed.
 * `codex account/rateLimits/read` DOES report live usage windows
 * (`classifyCodexAccountStatus` reads `primary`/`secondary` usedPercent and
 * refuses at 100%). Treating "logged in" as "has quota" would be exactly the
 * manufactured certainty the admission contract exists to prevent, so this
 * admitter vouches for `codex-cli` only. Every other provider — including
 * `claude-code` — is refused here with an explicit reason; it does not
 * silently fall through to `DENY_ALL_DISPATCH`'s generic text, so an
 * operator reading a denial knows this is a deliberate scope limit, not a
 * missing wire.
 *
 * RE-PROBES ON EVERY CALL. No observation is cached across dispatches — the
 * module docs on `cliResourceProbe.ts` are explicit that quota can change
 * between calls, so the only true observation is the one taken immediately
 * before this exact dispatch.
 */

import type { ResourceProbe } from "../../supervision/supervisorPorts.js";
import {
  DENY_ALL_SPENDING,
  evaluateFinancialSafety,
  launchAiWorkerAction,
  observeBilling,
} from "../../supervision/financialSafety.js";
import {
  admitResourceDispatch,
  type DispatchAdmissionResult,
  type DispatchAdmitter,
  type DispatchBudget,
  type DispatchContext,
} from "../../supervision/modelDispatchAdmission.js";

/**
 * Providers whose zero-token probe reads a field that actually bounds
 * near-term usability (a rate-limit/usage window), not merely login state.
 * Adding a provider here is a claim that its probe was checked the same
 * way; it is not a place to list "providers we would like to trust".
 */
const PROVIDERS_WITH_PROVEN_ELIGIBILITY_PROBE: ReadonlySet<string> = new Set(["codex-cli"]);

export interface ProductionDispatchAdmitterDeps {
  readonly probe: ResourceProbe;
  /**
   * How old a fresh probe observation may be before this admitter refuses
   * it. Must stay small: this re-probes immediately before every call, so
   * the only staleness this bounds is the gap between probing and the
   * actual dispatch a moment later.
   */
  readonly maxEligibilityAgeMs: number;
}

/**
 * Builds the real admitter. Returns a function of the caller's current,
 * REAL, persisted call budget for the resource being dispatched (e.g.
 * `loop.budget.maxIterations`/`loop.totalRunCount`, or
 * `plan.budget.maxPlannerAttempts`/`request.attempt`) — never a budget this
 * module invents — producing the `DispatchAdmitter` that one dispatch binds
 * to.
 */
export function createProductionDispatchAdmitter(
  deps: ProductionDispatchAdmitterDeps,
): (budget: DispatchBudget) => DispatchAdmitter {
  return (budget: DispatchBudget): DispatchAdmitter => {
    return async (context: DispatchContext): Promise<DispatchAdmissionResult> => {
      if (!PROVIDERS_WITH_PROVEN_ELIGIBILITY_PROBE.has(context.provider)) {
        return {
          ok: false,
          reason:
            `no zero-token probe proves live eligibility/quota for "${context.provider}" ` +
            "(only an auth-status check, which does not prove remaining quota, is wired); " +
            "refusing rather than inferring availability from authentication alone",
        };
      }

      let observed;
      try {
        observed = await deps.probe.probe(context.provider, context.model);
      } catch (error) {
        return {
          ok: false,
          reason: `resource probe failed for ${context.provider}/${context.model}: ${
            error instanceof Error ? error.message : String(error)
          }`,
        };
      }
      const observedAtMs = Date.now();

      const action = launchAiWorkerAction({
        resourceKey: `${context.provider}:${context.model}`,
        observation: observeBilling({
          provider: context.provider,
          model: context.model,
          billingMode: observed.billingMode,
        }),
        description: `production dispatch role=${context.role} workItem=${context.workItemId} run=${context.runId}`,
        reviewer: context.role === "REVIEWER",
      });
      // Never a stored "authorization to spend" row (NEW-FIN-1/F-1): the
      // same fixed DENY_ALL_SPENDING policy approvedPlanQueue.ts already
      // uses. An action only passes when it costs nothing known
      // (INCLUDED_SUBSCRIPTION), never because spending was permitted.
      const financial = evaluateFinancialSafety(action, { ok: true, value: DENY_ALL_SPENDING });

      return admitResourceDispatch({
        context,
        eligibility: {
          state: observed.state,
          ...(observed.reason === undefined ? {} : { reason: observed.reason }),
          ...(observed.billingMode === undefined ? {} : { billingMode: observed.billingMode }),
          observedAtMs,
        },
        financial: {
          allowed: financial.allowed,
          ...(financial.allowed ? {} : { reason: financial.reason }),
        },
        budget,
        nowMs: observedAtMs,
        maxEligibilityAgeMs: deps.maxEligibilityAgeMs,
      });
    };
  };
}
