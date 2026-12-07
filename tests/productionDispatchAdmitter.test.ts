/**
 * src/adapters/supervision/productionDispatchAdmitter.ts — the real
 * `DispatchAdmitter` factory the CLI composition roots (src/cli/loop.ts,
 * src/cli/plan.ts) wire in. No real CLI process is ever spawned here: a fake
 * `ResourceProbe` stands in for `createCliResourceProbe`.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { createProductionDispatchAdmitter } from "../src/adapters/supervision/productionDispatchAdmitter.js";
import { buildDispatchContext } from "../src/supervision/modelDispatchAdmission.js";
import type { Classification } from "../src/supervision/resourceClassifier.js";
import type { ResourceProbe } from "../src/supervision/supervisorPorts.js";

function context(provider: string, model: string) {
  return buildDispatchContext(
    { provider, model },
    { workItemId: "wi-1", runId: "run-1", role: "IMPLEMENTER" },
    { prompt: "do the thing" },
    { ownerId: "owner-1", attempt: 1, actionId: "action-1" },
  );
}

describe("createProductionDispatchAdmitter", () => {
  it("refuses a provider with no proven zero-token eligibility probe, without probing it", async () => {
    let probed = 0;
    const probe: ResourceProbe = { probe: async () => { probed += 1; return { state: "AVAILABLE", reason: "n/a" }; } };
    const admit = createProductionDispatchAdmitter({ probe, maxEligibilityAgeMs: 5_000 })({ maxCalls: 1, usedCalls: 0 });
    const result = await admit(context("claude-code", "sonnet"));
    assert.equal(result.ok, false);
    if (result.ok) return;
    assert.match(result.reason, /no zero-token probe proves live eligibility/);
    assert.equal(probed, 0, "claude-code must never be probed by this admitter");
  });

  it("admits codex-cli when the probe proves AVAILABLE + INCLUDED_SUBSCRIPTION and budget allows", async () => {
    const probe: ResourceProbe = {
      probe: async () => ({ state: "AVAILABLE", reason: "codex ChatGPT account (plus) is signed in on an included plan", billingMode: "INCLUDED_SUBSCRIPTION" }),
    };
    const admit = createProductionDispatchAdmitter({ probe, maxEligibilityAgeMs: 5_000 })({ maxCalls: 2, usedCalls: 0 });
    const result = await admit(context("codex-cli", "gpt-5.6-luna"));
    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.equal(result.receipt.provider, "codex-cli");
    assert.equal(result.receipt.billingMode, "INCLUDED_SUBSCRIPTION");
  });

  it("refuses codex-cli when the probe is not AVAILABLE", async () => {
    const probe: ResourceProbe = { probe: async (): Promise<Classification> => ({ state: "AUTH_REQUIRED", reason: "codex reports no signed-in account" }) };
    const admit = createProductionDispatchAdmitter({ probe, maxEligibilityAgeMs: 5_000 })({ maxCalls: 1, usedCalls: 0 });
    const result = await admit(context("codex-cli", "gpt-5.6-luna"));
    assert.equal(result.ok, false);
    if (result.ok) return;
    assert.match(result.reason, /not AVAILABLE/);
  });

  it("refuses codex-cli when billing mode is unknown (no autonomous spend authority)", async () => {
    const probe: ResourceProbe = { probe: async (): Promise<Classification> => ({ state: "AVAILABLE", reason: "codex ChatGPT account is signed in but its billing mode is not established as included", billingMode: "UNKNOWN" }) };
    const admit = createProductionDispatchAdmitter({ probe, maxEligibilityAgeMs: 5_000 })({ maxCalls: 1, usedCalls: 0 });
    const result = await admit(context("codex-cli", "gpt-5.6-luna"));
    assert.equal(result.ok, false);
    if (result.ok) return;
    assert.match(result.reason, /financial safety gate denied/);
  });

  it("refuses codex-cli when the call budget is exhausted", async () => {
    const probe: ResourceProbe = { probe: async (): Promise<Classification> => ({ state: "AVAILABLE", reason: "included", billingMode: "INCLUDED_SUBSCRIPTION" }) };
    const admit = createProductionDispatchAdmitter({ probe, maxEligibilityAgeMs: 5_000 })({ maxCalls: 1, usedCalls: 1 });
    const result = await admit(context("codex-cli", "gpt-5.6-luna"));
    assert.equal(result.ok, false);
    if (result.ok) return;
    assert.match(result.reason, /budget exhausted/);
  });

  it("refuses codex-cli and does not throw when the probe itself throws", async () => {
    const probe: ResourceProbe = { probe: async () => { throw new Error("codex CLI could not be located"); } };
    const admit = createProductionDispatchAdmitter({ probe, maxEligibilityAgeMs: 5_000 })({ maxCalls: 1, usedCalls: 0 });
    const result = await admit(context("codex-cli", "gpt-5.6-luna"));
    assert.equal(result.ok, false);
    if (result.ok) return;
    assert.match(result.reason, /resource probe failed/);
  });
});

describe("buildDispatchContext: identity is rejected, never coerced", () => {
  it("throws rather than stringifying a missing workItemId/runId/role", () => {
    assert.throws(
      () => buildDispatchContext({ provider: "codex-cli", model: "m" }, { workItemId: undefined, runId: "r", role: "IMPLEMENTER" }, {}),
      /workItemId/,
    );
    assert.throws(
      () => buildDispatchContext({ provider: "codex-cli", model: "m" }, { workItemId: "w", runId: "", role: "IMPLEMENTER" }, {}),
      /runId/,
    );
    assert.throws(
      () => buildDispatchContext({ provider: "codex-cli", model: "m" }, { workItemId: "w", runId: "r", role: 42 }, {}),
      /role/,
    );
  });
});
