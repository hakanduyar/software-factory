/**
 * src/supervision/modelDispatchAdmission.ts — the shared cross-adapter
 * admission contract itself, plus the actual seams that must call it
 * immediately before a real dispatch: the CLI worker engine, the Gemini API
 * transport, and the injected source-job host. No real process, network
 * call or host is ever reached in this file.
 */
import assert from "node:assert/strict";
import { after, describe, it } from "node:test";

import {
  admitResourceDispatch,
  buildDispatchContext,
  DENY_ALL_DISPATCH,
  hashRequestContext,
  isGenuineDispatchReceipt,
  type DispatchContext,
} from "../src/supervision/modelDispatchAdmission.js";
import { createCliWorker, type CliWorkerAdapterConfig } from "../src/adapters/workers/cliWorker.js";
import { resolveWorkspace } from "../src/adapters/workers/workspace.js";
import { createGeminiApiWorker } from "../src/adapters/workers/geminiApiAdapter.js";
import type { ProcessResult } from "../src/ports/processRunner.js";
import type { WorkerRequest } from "../src/ports/worker.js";
import { cleanupTempWorkspaces, createTempWorkspace } from "./support/tempWorkspace.js";
import { ALWAYS_ADMIT } from "./support/admitAll.js";
import { modelDispatchBudgetForClaim } from "../src/orchestration/engineeringLoopService.js";

const TEST_DISPATCH_IDENTITY = { ownerId: "owner-1", attempt: 1, actionId: "action-1" } as const;

function makeContext(resource: Parameters<typeof buildDispatchContext>[0], req: unknown, content: unknown): DispatchContext {
  return buildDispatchContext(resource, req as Parameters<typeof buildDispatchContext>[1], content, TEST_DISPATCH_IDENTITY);
}

function request(overrides: Partial<WorkerRequest> = {}): WorkerRequest {
  return {
    runId: "run-1",
    workItemId: "wi-1",
    role: "IMPLEMENTER",
    title: "t",
    instructions: "do",
    acceptanceCriteria: [{ id: "ac-1", workItemId: "wi-1", text: "holds", verificationHint: "npm test" }],
    ...overrides,
  };
}

const OK_RESULT: ProcessResult = {
  terminationReason: "EXITED", exitCode: 0, signal: null, stdout: "", stderr: "",
  stdoutTruncated: false, stderrTruncated: false, startedAt: 0, finishedAt: 0, durationMs: 1,
};

describe("admitResourceDispatch: valid admission", () => {
  it("mints an immutable receipt when eligibility, financial and plan-authorization decisions all pass", () => {
    const context = makeContext({ provider: "claude-code", model: "sonnet" }, request(), request());
    const result = admitResourceDispatch({
      context,
      eligibility: { state: "AVAILABLE", observedAtMs: 1000 },
      financial: { allowed: true },
      planAuthorization: { ok: true },
      budget: { maxCalls: 2, usedCalls: 0 },
      nowMs: 1500,
      maxEligibilityAgeMs: 5000,
    });
    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.equal(result.receipt.provider, "claude-code");
    assert.equal(result.receipt.requestSha256, context.requestSha256);
    assert.ok(isGenuineDispatchReceipt(result.receipt, context));
    assert.throws(() => Object.assign(result.receipt, { provider: "codex-cli" }), /Cannot assign/);
  });

  it("a receipt minted for one context is not genuine for a different one", () => {
    const contextA = makeContext({ provider: "claude-code", model: "sonnet" }, request(), request());
    const contextB = makeContext({ provider: "claude-code", model: "opus" }, request(), request());
    const result = admitResourceDispatch({
      context: contextA,
      eligibility: { state: "AVAILABLE", observedAtMs: 0 },
      financial: { allowed: true },
      budget: { maxCalls: 1, usedCalls: 0 },
      nowMs: 0,
      maxEligibilityAgeMs: 5000,
    });
    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.equal(isGenuineDispatchReceipt(result.receipt, contextB), false);
    assert.equal(isGenuineDispatchReceipt({ ...result.receipt }, contextA), false, "a structurally-copied object is not the minted one");
    const contextDifferentOwner = buildDispatchContext(
      { provider: "claude-code", model: "sonnet" }, request(), request(), { ...TEST_DISPATCH_IDENTITY, ownerId: "owner-2" },
    );
    assert.equal(isGenuineDispatchReceipt(result.receipt, contextDifferentOwner), false);
    const contextDifferentAttempt = buildDispatchContext(
      { provider: "claude-code", model: "sonnet" }, request(), request(), { ...TEST_DISPATCH_IDENTITY, attempt: 2 },
    );
    assert.equal(isGenuineDispatchReceipt(result.receipt, contextDifferentAttempt), false);
  });

  it("refuses missing, malformed, or mismatched durable dispatch identity", () => {
    const missing = buildDispatchContext({ provider: "claude-code", model: "sonnet" }, request(), request());
    const invalid = buildDispatchContext(
      { provider: "claude-code", model: "sonnet" }, request(), request(), { ownerId: "owner-1", attempt: 0, actionId: "action-1" },
    );
    for (const context of [missing, invalid]) {
      const denied = admitResourceDispatch({
        context,
        eligibility: { state: "AVAILABLE", observedAtMs: 0 },
        financial: { allowed: true },
        budget: { maxCalls: 1, usedCalls: 0 },
        nowMs: 0,
        maxEligibilityAgeMs: 5_000,
      });
      assert.equal(denied.ok, false);
      if (!denied.ok) assert.match(denied.reason, /owner\/attempt identity/);
    }
  });
});

describe("admitResourceDispatch: denied admission (zero knock-on calls follow)", () => {
  function base(): Parameters<typeof admitResourceDispatch>[0] {
    const context = makeContext({ provider: "claude-code", model: "sonnet" }, request(), request());
    return {
      context,
      eligibility: { state: "AVAILABLE", observedAtMs: 1000 },
      financial: { allowed: true },
      budget: { maxCalls: 1, usedCalls: 0 },
      nowMs: 1000,
      maxEligibilityAgeMs: 5000,
    };
  }

  it("refuses when eligibility is not AVAILABLE", () => {
    const input = base();
    const result = admitResourceDispatch({ ...input, eligibility: { state: "RATE_LIMITED", observedAtMs: 1000 } });
    assert.equal(result.ok, false);
    if (result.ok) return;
    assert.match(result.reason, /not AVAILABLE/);
  });

  it("refuses when the eligibility observation is stale", () => {
    const input = base();
    const result = admitResourceDispatch({ ...input, nowMs: 1000 + 5001 });
    assert.equal(result.ok, false);
    if (result.ok) return;
    assert.match(result.reason, /stale/);
  });

  it("refuses when the financial safety gate denied", () => {
    const input = base();
    const result = admitResourceDispatch({ ...input, financial: { allowed: false, reason: "no autonomous spend" } });
    assert.equal(result.ok, false);
    if (result.ok) return;
    assert.match(result.reason, /financial safety gate denied/);
  });

  it("refuses when plan authorization denied", () => {
    const input = base();
    const result = admitResourceDispatch({ ...input, planAuthorization: { ok: false, reason: "not in authorized set" } });
    assert.equal(result.ok, false);
    if (result.ok) return;
    assert.match(result.reason, /plan authorization denied/);
  });

  it("refuses when the per-task budget is exhausted", () => {
    const input = base();
    const result = admitResourceDispatch({ ...input, budget: { maxCalls: 2, usedCalls: 2 } });
    assert.equal(result.ok, false);
    if (result.ok) return;
    assert.match(result.reason, /budget exhausted/);
  });

  it("refuses when the budget is not a finite positive integer", () => {
    const input = base();
    for (const maxCalls of [0, -1, 1.5, Number.NaN]) {
      const result = admitResourceDispatch({ ...input, budget: { maxCalls, usedCalls: 0 } });
      assert.equal(result.ok, false);
    }
  });

  it("DENY_ALL_DISPATCH refuses unconditionally", async () => {
    const context = makeContext({ provider: "codex-cli", model: "m" }, request(), request());
    const result = await DENY_ALL_DISPATCH(context);
    assert.equal(result.ok, false);
  });
});

describe("hashRequestContext", () => {
  it("is stable under key reordering and distinguishes different content", () => {
    assert.equal(hashRequestContext({ a: 1, b: 2 }), hashRequestContext({ b: 2, a: 1 }));
    assert.notEqual(hashRequestContext({ a: 1 }), hashRequestContext({ a: 2 }));
  });
});

describe("modelDispatchBudgetForClaim", () => {
  it("counts model claims and retries but excludes deterministic VERIFY", () => {
    const loop = {
      budget: { maxIterations: 3 },
      iterations: [
        {
          iteration: 1,
          implementClaim: { actionId: "impl1", kind: "IMPLEMENT", attempt: 1, ownerToken: "owner-1", claimedAt: "t", correlationTag: "i1a1" },
          verifyClaim: { actionId: "verify1", kind: "VERIFY", attempt: 7, ownerToken: "owner-1", claimedAt: "t", correlationTag: "v1a7" },
          reviewClaim: { actionId: "review1", kind: "REVIEW", attempt: 2, ownerToken: "owner-1", claimedAt: "t", correlationTag: "r1a2" },
        },
      ],
    } as unknown as Parameters<typeof modelDispatchBudgetForClaim>[0];
    const result = modelDispatchBudgetForClaim(loop, { ownerId: "owner-1", attempt: 2, actionId: "review1" });
    assert.equal(result.ok, true);
    if (result.ok) assert.deepEqual(result.budget, { maxCalls: 6, usedCalls: 2 });
  });

  it("denies exhausted retries and claims owned by another attempt", () => {
    const loop = {
      budget: { maxIterations: 2 },
      iterations: [
        {
          iteration: 1,
          implementClaim: { actionId: "impl1", kind: "IMPLEMENT", attempt: 2, ownerToken: "owner-1", claimedAt: "t", correlationTag: "i1a2" },
          reviewClaim: { actionId: "review1", kind: "REVIEW", attempt: 2, ownerToken: "owner-1", claimedAt: "t", correlationTag: "r1a2" },
        },
        {
          iteration: 2,
          implementClaim: { actionId: "impl2", kind: "IMPLEMENT", attempt: 2, ownerToken: "owner-1", claimedAt: "t", correlationTag: "i2a2" },
        },
      ],
    } as unknown as Parameters<typeof modelDispatchBudgetForClaim>[0];
    const exhausted = modelDispatchBudgetForClaim(loop, { ownerId: "owner-1", attempt: 2, actionId: "impl2" });
    assert.equal(exhausted.ok, true);
    if (exhausted.ok) {
      assert.deepEqual(exhausted.budget, { maxCalls: 4, usedCalls: 5 });
      const denied = admitResourceDispatch({
        context: makeContext({ provider: "codex-cli", model: "m" }, request(), request()),
        eligibility: { state: "AVAILABLE", observedAtMs: 0 },
        financial: { allowed: true },
        budget: exhausted.budget,
        nowMs: 0,
        maxEligibilityAgeMs: 5_000,
      });
      assert.equal(denied.ok, false);
    }
    const mismatch = modelDispatchBudgetForClaim(loop, { ownerId: "owner-2", attempt: 2, actionId: "review1" });
    assert.equal(mismatch.ok, false);
  });
});

describe("cliWorker seam: admission immediately before process launch", () => {
  after(cleanupTempWorkspaces);

  function config(overrides: Partial<CliWorkerAdapterConfig> = {}): CliWorkerAdapterConfig {
    return {
      id: "stub-worker",
      tool: "codex-cli",
      roles: ["IMPLEMENTER"],
      executable: "irrelevant-not-actually-spawned",
      model: "m",
      timeoutMs: null,
      workspace: resolveWorkspace(createTempWorkspace()),
      processRunner: { run: async () => OK_RESULT },
      environmentPolicy: { allowedVars: [] },
      buildInvocation: () => ({ argv: [], effortApplication: { applied: false } }),
      interpretOutput: () => ({}),
      ...overrides,
    };
  }

  it("denies and launches zero processes when no admitter is wired (DENY_ALL_DISPATCH default)", async () => {
    let launched = 0;
    const worker = createCliWorker(config({ processRunner: { run: async () => { launched += 1; return OK_RESULT; } } }));
    const outcome = await worker.execute(request());
    assert.equal(outcome.status, "FAILED");
    assert.equal(launched, 0);
    assert.ok(outcome.evidence.some((e) => e.reference.endsWith("/admission-denied")));
  });

  it("denies and launches zero processes when the injected admitter itself refuses", async () => {
    let launched = 0;
    const worker = createCliWorker(config({
      processRunner: { run: async () => { launched += 1; return OK_RESULT; } },
      admit: async () => ({ ok: false, reason: "resource exhausted" }),
    }));
    const outcome = await worker.execute(request());
    assert.equal(outcome.status, "FAILED");
    assert.equal(launched, 0);
    assert.match(outcome.summary, /resource exhausted/);
  });

  it("denies missing owner/attempt identity before launching a process", async () => {
    let launched = 0;
    const worker = createCliWorker(config({
      processRunner: { run: async () => { launched += 1; return OK_RESULT; } },
      admit: async (dispatch) => admitResourceDispatch({
        context: dispatch,
        eligibility: { state: "AVAILABLE", observedAtMs: 0 },
        financial: { allowed: true },
        budget: { maxCalls: 1, usedCalls: 0 },
        nowMs: 0,
        maxEligibilityAgeMs: 5_000,
      }),
    }));
    const outcome = await worker.execute(request());
    assert.equal(outcome.status, "FAILED");
    assert.equal(launched, 0);
    assert.match(outcome.summary, /owner\/attempt identity/);
  });

  it("launches the process and links the admission receipt into evidence when admitted", async () => {
    const worker = createCliWorker(config({ admit: ALWAYS_ADMIT }));
    const outcome = await worker.execute(request());
    assert.equal(outcome.status, "SUCCEEDED");
    assert.ok(outcome.evidence.some((e) => e.reference.endsWith("/admission-receipt")));
  });

  it("binds the admission context to the resolved provider/model/effort and exact request", async () => {
    const seen: DispatchContext[] = [];
    const worker = createCliWorker(config({
      tool: "claude-code",
      model: "opus",
      effort: "high",
      admit: async (context) => {
        seen.push(context);
        return ALWAYS_ADMIT(context);
      },
    }));
    await worker.execute(Object.assign(request({ runId: "run-xyz", workItemId: "wi-xyz" }), {
      dispatchIdentity: { ownerId: "owner-xyz", attempt: 3, actionId: "action-xyz" },
    }));
    assert.equal(seen.length, 1);
    assert.equal(seen[0]!.provider, "claude-code");
    assert.equal(seen[0]!.model, "opus");
    assert.equal(seen[0]!.effort, "high");
    assert.equal(seen[0]!.ownerId, "owner-xyz");
    assert.equal(seen[0]!.attempt, 3);
    assert.equal(seen[0]!.actionId, "action-xyz");
    assert.equal(seen[0]!.runId, "run-xyz");
    assert.equal(seen[0]!.workItemId, "wi-xyz");
  });
});

describe("geminiApiAdapter seam: admission immediately before the HTTP request", () => {
  it("denies and sends zero HTTP requests when no admitter is wired", async () => {
    let calls = 0;
    const worker = createGeminiApiWorker({
      model: "synthetic-model-fixture",
      getCredential: () => "fake-key",
      transport: async () => {
        calls += 1;
        return { status: 200, bodyText: JSON.stringify({ candidates: [{ content: { parts: [{ text: "hi" }] }, finishReason: "STOP" }] }) };
      },
    });
    const outcome = await worker.execute(Object.assign(request({ role: "ANALYST" }), {
      dispatchIdentity: { ownerId: "owner-analyst", attempt: 1, actionId: "action-analyst" },
    }));
    assert.equal(outcome.status, "FAILED");
    assert.equal(calls, 0);
    assert.match(outcome.summary, /dispatch refused/);
  });

  it("sends the request when admitted", async () => {
    let calls = 0;
    const worker = createGeminiApiWorker({
      model: "synthetic-model-fixture",
      getCredential: () => "fake-key",
      transport: async () => {
        calls += 1;
        return { status: 200, bodyText: JSON.stringify({ candidates: [{ content: { parts: [{ text: "hi" }] }, finishReason: "STOP" }] }) };
      },
      admit: async (context) => admitResourceDispatch({
        context,
        eligibility: { state: "AVAILABLE", observedAtMs: 0, billingMode: "INCLUDED_SUBSCRIPTION" },
        financial: { allowed: true },
        budget: { maxCalls: 1, usedCalls: 0 },
        nowMs: 0,
        maxEligibilityAgeMs: 5_000,
      }),
    });
    const outcome = await worker.execute(Object.assign(request({ role: "ANALYST" }), {
      dispatchIdentity: { ownerId: "owner-analyst", attempt: 1, actionId: "action-analyst" },
    }));
    assert.equal(outcome.status, "SUCCEEDED");
    assert.equal(calls, 1);
  });
});
