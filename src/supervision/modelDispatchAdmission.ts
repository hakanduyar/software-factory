/**
 * SHARED CROSS-ADAPTER DISPATCH ADMISSION CONTRACT.
 *
 * Two independent source audits found no common admission point before a
 * real provider dispatch: every CLI adapter (`cliWorker.ts`), the Gemini
 * HTTP transport (`geminiApiAdapter.ts`) and the injected source-job host
 * (`supervisedSourceJobWorker.ts`) launched directly, and only
 * `approvedPlanQueue.ts` gated its own narrow path. This module is the one
 * admission point every real dispatch now goes through, immediately before
 * the process/transport/host call.
 *
 * THIS MODULE DOES NOT RE-DERIVE ELIGIBILITY, BILLING OR AUTHORIZATION. It
 * reuses decisions callers already made with the existing primitives —
 * resource probing (`resourceClassifier.ts`), `checkPlanAuthorization`
 * (`planAuthorization.ts`) and `evaluateFinancialSafety`
 * (`financialSafety.ts`) — and combines them with a finite per-task call
 * budget into one immutable, unforgeable receipt. A caller that cannot
 * supply trusted decisions gets `DENY_ALL_DISPATCH`, which refuses
 * unconditionally: missing admission context is a refusal, never an
 * allow-by-default shim.
 */

import { createHash } from "node:crypto";

import type { BillingMode } from "./financialSafety.js";

/** The exact resource a dispatch is about — the thing that will actually run. */
export interface ResolvedResource {
  readonly provider: string;
  readonly model: string;
  readonly effort?: string;
}

/**
 * Everything a dispatch admission decision is bound to: the resolved
 * resource, the exact request content (hashed, never carried verbatim
 * through this module), and the work/run/role this dispatch is for.
 */
export interface DispatchContext {
  readonly provider: string;
  readonly model: string;
  readonly effort?: string;
  /** sha256 of the exact request content this dispatch would send. */
  readonly requestSha256: string;
  readonly workItemId: string;
  readonly runId: string;
  readonly role: string;
  /** Durable owner of this exact action attempt. Never taken from prompt text. */
  readonly ownerId: string;
  /** 1-based durable action attempt. */
  readonly attempt: number;
  readonly actionId: string;
}

export interface DispatchIdentity {
  readonly ownerId: unknown;
  readonly attempt: unknown;
  readonly actionId?: unknown;
}

/**
 * A non-empty string, rejected otherwise — never coerced. `String(undefined)`
 * is `"undefined"`, a plausible-looking value that would silently hide a
 * caller that forgot to set this field; `buildDispatchContext` records a
 * fail-closed empty identity which `admitResourceDispatch` refuses rather
 * than manufacturing authority.
 */
function requireIdentityField(value: unknown, field: string): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new TypeError(
      `buildDispatchContext: "${field}" must be a non-empty string identifying this exact dispatch, got ${JSON.stringify(value)}`,
    );
  }
  return value;
}

export function buildDispatchContext(
  resource: ResolvedResource,
  request: { readonly workItemId: unknown; readonly runId: unknown; readonly role: unknown },
  requestContent: unknown,
  identity?: DispatchIdentity,
): DispatchContext {
  const ownerId = typeof identity?.ownerId === "string" && identity.ownerId.length > 0 ? identity.ownerId : "";
  const attempt = Number.isSafeInteger(identity?.attempt) && (identity?.attempt as number) > 0 ? identity!.attempt as number : 0;
  const actionId = typeof identity?.actionId === "string" && identity.actionId.length > 0 ? identity.actionId : "";
  return {
    provider: requireIdentityField(resource.provider, "provider"),
    model: requireIdentityField(resource.model, "model"),
    ...(resource.effort === undefined ? {} : { effort: resource.effort }),
    requestSha256: hashRequestContext(requestContent),
    workItemId: requireIdentityField(request.workItemId, "workItemId"),
    runId: requireIdentityField(request.runId, "runId"),
    role: requireIdentityField(request.role, "role"),
    ownerId,
    attempt,
    actionId,
  };
}

/** Immutable, unforgeable proof that one dispatch was admitted. */
export interface DispatchAdmissionReceipt {
  readonly provider: string;
  readonly model: string;
  readonly effort?: string;
  readonly requestSha256: string;
  readonly workItemId: string;
  readonly runId: string;
  readonly role: string;
  readonly ownerId: string;
  readonly attempt: number;
  readonly actionId: string;
  readonly decidedAtMs: number;
  readonly billingMode?: BillingMode;
  readonly escalation?: EscalationRecord;
}

export type DispatchAdmissionResult =
  | { readonly ok: true; readonly receipt: DispatchAdmissionReceipt }
  | { readonly ok: false; readonly reason: string };

/** The one call every real dispatch makes immediately before it executes. */
export type DispatchAdmitter = (context: DispatchContext) => Promise<DispatchAdmissionResult>;

const RECEIPTS = new WeakSet<DispatchAdmissionReceipt>();

/**
 * The secure default. A caller that wires nothing gets this, and this
 * refuses every dispatch unconditionally — missing admission context is a
 * refusal, not permission. Zero process/transport/host calls follow a
 * denial produced here.
 */
export const DENY_ALL_DISPATCH: DispatchAdmitter = (context) =>
  Promise.resolve({
    ok: false,
    reason:
      `no trusted admission context was wired for ${context.provider}/${context.model} (role ${context.role}); ` +
      "refusing by default rather than dispatching unadmitted (shared dispatch-admission contract)",
  });

/**
 * Whether `candidate` is a genuine receipt this module minted, for exactly
 * this context. Membership in the module-private `WeakSet` proves
 * provenance; the field comparison proves it was not reused for a different
 * resource, request or work item (the same discipline `financialSafety.ts`
 * uses for its own minted actions).
 */
export function isGenuineDispatchReceipt(candidate: unknown, context: DispatchContext): boolean {
  if (typeof candidate !== "object" || candidate === null) {
    return false;
  }
  const receipt = candidate as DispatchAdmissionReceipt;
  return (
    RECEIPTS.has(receipt) &&
    receipt.provider === context.provider &&
    receipt.model === context.model &&
    receipt.effort === context.effort &&
    receipt.requestSha256 === context.requestSha256 &&
    receipt.workItemId === context.workItemId &&
    receipt.runId === context.runId &&
    receipt.role === context.role &&
    receipt.ownerId === context.ownerId &&
    receipt.attempt === context.attempt &&
    receipt.actionId === context.actionId
  );
}

/** Fresh observation of whether the resource may run right now. */
export interface DispatchEligibility {
  /** Expected value for an admittable resource is `"AVAILABLE"` (resourceClassifier.ts's Classification.state). */
  readonly state: string;
  readonly reason?: string;
  readonly billingMode?: BillingMode;
  /** When this observation was taken (ms since epoch) — never a persisted/cached value. */
  readonly observedAtMs: number;
}

/** The outcome of `evaluateFinancialSafety`, reused rather than re-derived. */
export interface DispatchFinancialDecision {
  readonly allowed: boolean;
  readonly reason?: string;
}

/** The outcome of `checkPlanAuthorization`, reused rather than re-derived, when this dispatch drives a plan. */
export interface DispatchPlanAuthorization {
  readonly ok: boolean;
  readonly reason?: string;
}

/** A finite per-task call/correction budget. Unlimited is never expressed here — only a concrete number. */
export interface DispatchBudget {
  readonly maxCalls: number;
  readonly usedCalls: number;
}

/** Why a caller is escalating this dispatch (e.g. to a costlier model/effort), recorded on the receipt as evidence. */
export interface EscalationRecord {
  readonly reason: string;
  readonly evidence: string;
}

export interface ResourceAdmissionInput {
  readonly context: DispatchContext;
  readonly eligibility: DispatchEligibility;
  readonly financial: DispatchFinancialDecision;
  /** Omitted only when this dispatch drives no plan (e.g. a bare worker call outside TASK-014/015's plan model). */
  readonly planAuthorization?: DispatchPlanAuthorization;
  readonly budget: DispatchBudget;
  readonly escalation?: EscalationRecord;
  readonly nowMs: number;
  /** How old `eligibility.observedAtMs` may be and still be trusted. Must be finite and positive. */
  readonly maxEligibilityAgeMs: number;
}

/**
 * Builds the admission verdict from decisions the caller already made.
 *
 * Refuses, with zero knock-on calls, when eligibility is missing/stale,
 * when the financial gate or plan authorization denied, or when the
 * per-task budget is exhausted or malformed. Mints an immutable receipt only
 * on an unconditional pass of every check.
 */
export function admitResourceDispatch(input: ResourceAdmissionInput): DispatchAdmissionResult {
  const { context, eligibility, financial, planAuthorization, budget, escalation, nowMs, maxEligibilityAgeMs } = input;

  if (context.ownerId.length === 0 || !Number.isSafeInteger(context.attempt) || context.attempt <= 0 || context.actionId.length === 0) {
    return { ok: false, reason: "dispatch owner/attempt identity is missing or invalid" };
  }

  if (eligibility.state !== "AVAILABLE") {
    return {
      ok: false,
      reason:
        `resource ${context.provider}/${context.model} eligibility is ${eligibility.state}` +
        `${eligibility.reason === undefined ? "" : ` (${eligibility.reason})`}, not AVAILABLE`,
    };
  }
  if (!Number.isFinite(eligibility.observedAtMs)) {
    return { ok: false, reason: `eligibility observation for ${context.provider}/${context.model} has no valid timestamp` };
  }
  if (!Number.isFinite(maxEligibilityAgeMs) || maxEligibilityAgeMs <= 0) {
    return { ok: false, reason: "maxEligibilityAgeMs must be a finite positive number; refusing to treat any observation as fresh" };
  }
  const age = nowMs - eligibility.observedAtMs;
  if (age < 0 || age > maxEligibilityAgeMs) {
    return {
      ok: false,
      reason: `eligibility observation for ${context.provider}/${context.model} is stale (age=${age}ms, max=${maxEligibilityAgeMs}ms)`,
    };
  }
  if (!financial.allowed) {
    return { ok: false, reason: `financial safety gate denied dispatch: ${financial.reason ?? "the Factory has no autonomous financial authority"}` };
  }
  if (planAuthorization !== undefined && !planAuthorization.ok) {
    return { ok: false, reason: `plan authorization denied dispatch: ${planAuthorization.reason ?? "resource is not in the authorized set"}` };
  }
  if (!Number.isInteger(budget.maxCalls) || budget.maxCalls <= 0) {
    return { ok: false, reason: `per-task call/correction budget must be a finite positive integer, got ${String(budget.maxCalls)}` };
  }
  if (!Number.isInteger(budget.usedCalls) || budget.usedCalls < 0 || budget.usedCalls >= budget.maxCalls) {
    return {
      ok: false,
      reason: `per-task call/correction budget exhausted or invalid (used=${budget.usedCalls}, max=${budget.maxCalls})`,
    };
  }

  const receipt: DispatchAdmissionReceipt = Object.freeze({
    provider: context.provider,
    model: context.model,
    ...(context.effort === undefined ? {} : { effort: context.effort }),
    requestSha256: context.requestSha256,
    workItemId: context.workItemId,
    runId: context.runId,
    role: context.role,
    ownerId: context.ownerId,
    attempt: context.attempt,
    actionId: context.actionId,
    decidedAtMs: nowMs,
    ...(eligibility.billingMode === undefined ? {} : { billingMode: eligibility.billingMode }),
    ...(escalation === undefined ? {} : { escalation: Object.freeze({ ...escalation }) }),
  });
  RECEIPTS.add(receipt);
  return { ok: true, receipt };
}

/** Deterministic, side-effect-free canonicalization used only to hash request content — never thrown on. */
function canonicalizeForHash(value: unknown): string {
  if (value === null || value === undefined) {
    return "null";
  }
  if (typeof value === "string" || typeof value === "boolean") {
    return JSON.stringify(value);
  }
  if (typeof value === "number") {
    return Number.isFinite(value) ? JSON.stringify(value) : "null";
  }
  if (Array.isArray(value)) {
    return `[${value.map(canonicalizeForHash).join(",")}]`;
  }
  if (typeof value === "object") {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record)
      .filter((key) => record[key] !== undefined)
      .sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalizeForHash(record[key])}`).join(",")}}`;
  }
  return JSON.stringify(String(value));
}

/** The "selected request-context SHA256" the admission contract binds every receipt to. */
export function hashRequestContext(value: unknown): string {
  return createHash("sha256").update(canonicalizeForHash(value), "utf8").digest("hex");
}
