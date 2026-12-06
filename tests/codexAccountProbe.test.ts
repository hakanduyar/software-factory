/**
 * Codex account-status protocol + classification, with a fake injected
 * transport. No provider, no process, no model.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { createCliResourceProbe } from "../src/adapters/supervision/cliResourceProbe.js";
import type { CodexAccountStatusRequest, CodexAccountStatusTransport } from "../src/adapters/supervision/codexAccountStatusTransport.js";
import type { ProcessResult } from "../src/ports/processRunner.js";
import { classifyCodexAccountStatus, createCodexStatusSession } from "../src/supervision/codexAccountProbe.js";

const ok = (id: number, result: unknown): string => `${JSON.stringify({ jsonrpc: "2.0", id, result })}\n`;
const accountResult = (account: unknown) => ({ account, requiresOpenaiAuth: true });
const limitsResult = (rateLimits: unknown) => ({ rateLimits });
const goodLimits = {
  planType: "prolite",
  primary: { usedPercent: 24, windowDurationMins: 10080, resetsAt: 1_800_000_000 },
  secondary: null,
  credits: { hasCredits: false, unlimited: false, balance: "0" },
};
const chatgpt = { type: "chatgpt", planType: "prolite", email: "secret@example.com" };

function runHandshake(account: unknown, limits: unknown) {
  const session = createCodexStatusSession();
  session.start();
  session.feed(ok(1, { userAgent: "x" }));
  session.feed(ok(2, accountResult(account)));
  session.feed(ok(3, limitsResult(limits)));
  return session;
}

describe("codex status session", () => {
  it("sends the fixed sequence and nothing model-related", () => {
    const session = createCodexStatusSession();
    const first = session.start().map((l) => JSON.parse(l));
    assert.deepEqual(first, [
      {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { clientInfo: { name: "factory_resource_probe", version: "1.0.0" }, capabilities: { experimentalApi: false } },
      },
    ]);
    const second = session.feed(ok(1, {})).map((l) => JSON.parse(l));
    assert.deepEqual(second, [
      { jsonrpc: "2.0", method: "initialized" },
      { jsonrpc: "2.0", id: 2, method: "account/read", params: { refreshToken: false } },
    ]);
    const third = session.feed(ok(2, accountResult(chatgpt))).map((l) => JSON.parse(l));
    assert.deepEqual(third, [{ jsonrpc: "2.0", id: 3, method: "account/rateLimits/read", params: null }]);
    assert.equal(session.state, "pending");
    session.feed(ok(3, limitsResult(goodLimits)));
    assert.equal(session.state, "done");
  });

  it("sanitizes: drops email, balance and unrelated fields", () => {
    const session = runHandshake(chatgpt, { ...goodLimits, accountId: "acct_1", extra: "x" });
    const text = session.sanitizedJson!;
    assert.ok(!text.includes("secret@example.com"));
    assert.ok(!text.includes("acct_1"));
    assert.ok(!text.includes("balance"));
    assert.deepEqual(JSON.parse(text).account, { type: "chatgpt", planType: "prolite" });
  });

  it("handles fragmented lines and several lines in one chunk", () => {
    const session = createCodexStatusSession();
    session.start();
    const raw = ok(1, {});
    assert.deepEqual(session.feed(raw.slice(0, 7)), []);
    assert.equal(session.feed(raw.slice(7)).length, 2);
    const both = ok(2, accountResult(chatgpt)) + ok(3, limitsResult(goodLimits));
    session.feed(both);
    assert.equal(session.state, "done");
  });

  it("ignores server notifications but fails on malformed lines", () => {
    const session = createCodexStatusSession();
    session.start();
    session.feed(`${JSON.stringify({ jsonrpc: "2.0", method: "note" })}\n`);
    assert.equal(session.state, "pending");
    session.feed("not json\n");
    assert.equal(session.state, "failed");
  });

  it("fails on error, duplicate, out-of-order and server-request messages", () => {
    const err = createCodexStatusSession();
    err.feed(`${JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code: 1, message: "secret text" } })}\n`);
    assert.equal(err.state, "failed");
    assert.ok(!String(err.failure).includes("secret text"));

    const dup = createCodexStatusSession();
    dup.feed(ok(1, {}) + ok(1, {}));
    assert.equal(dup.state, "failed");

    const ooo = createCodexStatusSession();
    ooo.feed(ok(2, accountResult(null)));
    assert.equal(ooo.state, "failed");

    const dupAfterDone = runHandshake(chatgpt, goodLimits);
    dupAfterDone.feed(ok(3, limitsResult(goodLimits)));
    assert.equal(dupAfterDone.state, "failed");

    const req = createCodexStatusSession();
    req.feed(`${JSON.stringify({ jsonrpc: "2.0", id: 9, method: "x" })}\n`);
    assert.equal(req.state, "failed");
  });

  it("fails on missing responses and truncated final line", () => {
    const missing = createCodexStatusSession();
    missing.feed(ok(1, {}));
    missing.end();
    assert.equal(missing.state, "failed");

    const partial = createCodexStatusSession();
    partial.feed(ok(1, {}).trimEnd());
    partial.end();
    assert.equal(partial.state, "failed");
  });

  it("fails on malformed account and limits payloads", () => {
    for (const account of [{ type: "chatgpt" }, "x", { type: 5 }]) {
      assert.equal(runHandshake(account, goodLimits).state, "failed");
    }
    for (const limits of [null, { ...goodLimits, primary: { usedPercent: "high" } }, { ...goodLimits, primary: { usedPercent: 101 } }, { ...goodLimits, credits: { hasCredits: "no", unlimited: false } }]) {
      assert.equal(runHandshake(chatgpt, limits).state, "failed");
    }
  });
});

function classify(account: unknown, limits: unknown) {
  const session = runHandshake(account, limits);
  assert.equal(session.state, "done", session.failure);
  return classifyCodexAccountStatus(session.sanitizedJson!);
}

describe("codex account classification", () => {
  it("measured prolite weekly 24% with no credits is included", () => {
    const c = classify(chatgpt, goodLimits);
    assert.equal(c.state, "AVAILABLE");
    assert.equal(c.billingMode, "INCLUDED_SUBSCRIPTION");
    assert.ok(!c.reason.includes("secret@example.com"));
  });

  it("plus and pro are included; unrecognised and free plans are not", () => {
    for (const plan of ["plus", "pro"]) {
      const c = classify({ type: "chatgpt", planType: plan }, { ...goodLimits, planType: plan });
      assert.equal(c.billingMode, "INCLUDED_SUBSCRIPTION");
    }
    for (const plan of ["free", "enterprise", "unknown"]) {
      const c = classify({ type: "chatgpt", planType: plan }, { ...goodLimits, planType: plan });
      assert.notEqual(c.billingMode, "INCLUDED_SUBSCRIPTION");
    }
  });

  it("never infers included from planType alone", () => {
    for (const limits of [
      { ...goodLimits, credits: null },
      { ...goodLimits, credits: { hasCredits: true, unlimited: false } },
      { ...goodLimits, credits: { hasCredits: false, unlimited: true } },
      { ...goodLimits, primary: null, secondary: null },
      { ...goodLimits, planType: null },
    ]) {
      assert.notEqual(classify(chatgpt, limits).billingMode, "INCLUDED_SUBSCRIPTION");
    }
  });

  it("contradictory plan types fail closed", () => {
    assert.equal(classify(chatgpt, { ...goodLimits, planType: "plus" }).state, "UNKNOWN_FAILURE");
  });

  it("null account requires auth; apiKey and bedrock are usage billed", () => {
    assert.equal(classify(null, goodLimits).state, "AUTH_REQUIRED");
    assert.equal(classify({ type: "apiKey" }, goodLimits).billingMode, "USAGE_BILLED");
    assert.equal(classify({ type: "amazonBedrock", region: "x" }, goodLimits).billingMode, "USAGE_BILLED");
    assert.equal(classify({ type: "somethingNew" }, goodLimits).state, "UNKNOWN_FAILURE");
  });

  it("only native 100% exhaustion limits usage; 99% does not", () => {
    assert.equal(classify(chatgpt, { ...goodLimits, primary: { usedPercent: 100 } }).state, "USAGE_LIMIT_REACHED");
    assert.equal(classify(chatgpt, { ...goodLimits, secondary: { usedPercent: 100 } }).state, "USAGE_LIMIT_REACHED");
    assert.equal(classify(chatgpt, { ...goodLimits, primary: { usedPercent: 99 } }).state, "AVAILABLE");
    assert.equal(classify(chatgpt, { ...goodLimits, primary: { usedPercent: 80 } }).state, "AVAILABLE");
  });

  it("malformed window values fail closed at the classification boundary", () => {
    for (const usedPercent of [-1, 101, "100", null]) {
      assert.equal(classifyCodexAccountStatus(JSON.stringify({ account: chatgpt, requiresOpenaiAuth: true, limits: { ...goodLimits, primary: { usedPercent } } })).state, "UNKNOWN_FAILURE");
    }
  });

  it("unparseable sanitized input fails closed", () => {
    assert.equal(classifyCodexAccountStatus("nope").state, "UNKNOWN_FAILURE");
    assert.equal(classifyCodexAccountStatus("{}").state, "UNKNOWN_FAILURE");
  });
});

describe("probe wiring through the injected transport", () => {
  function result(partial: Partial<ProcessResult>): ProcessResult {
    return {
      terminationReason: "EXITED", exitCode: 0, signal: null, stdout: "", stderr: "",
      stdoutTruncated: false, stderrTruncated: false, startedAt: 0, finishedAt: 1, durationMs: 1, ...partial,
    };
  }

  it("forwards executable, cwd, allowlisted env, timeout and bound; Claude route untouched", async () => {
    const seen: CodexAccountStatusRequest[] = [];
    const transport: CodexAccountStatusTransport = {
      run: async (request) => {
        seen.push(request);
        return result({ stdout: runHandshake(chatgpt, goodLimits).sanitizedJson! });
      },
    };
    let claudeCalls = 0;
    const probe = createCliResourceProbe({
      processRunner: { run: async (r) => { claudeCalls++; assert.deepEqual(r.argv, ["auth", "status"]); return result({ stdout: JSON.stringify({ loggedIn: true }) }); } },
      codexStatusTransport: transport,
      claudeExecutable: "/opt/claude",
      codexExecutable: "/opt/codex",
      cwd: "/work",
      timeoutMs: 1234,
      environmentPolicy: { allowedVars: ["PATH"] },
    });
    const c = await probe.probe("codex-cli", "any");
    assert.equal(c.billingMode, "INCLUDED_SUBSCRIPTION");
    assert.equal(seen[0]!.executable, "/opt/codex");
    assert.equal(seen[0]!.cwd, "/work");
    assert.equal(seen[0]!.timeoutMs, 1234);
    assert.equal(seen[0]!.maxOutputBytes, 256 * 1024);
    assert.deepEqual(Object.keys(seen[0]!.env).sort(), process.env["PATH"] === undefined ? [] : ["PATH"]);
    await probe.probe("claude-code", "opus");
    assert.equal(claudeCalls, 1);
  });

  it("maps transport timeouts and non-zero exits to non-available states", async () => {
    const make = (r: ProcessResult) =>
      createCliResourceProbe({
        processRunner: { run: async () => result({}) },
        codexStatusTransport: { run: async () => r },
        claudeExecutable: "/opt/claude",
        codexExecutable: "/opt/codex",
        cwd: "/work",
      });
    assert.equal((await make(result({ terminationReason: "TIMEOUT", exitCode: null })).probe("codex-cli", "m")).state, "PROVIDER_UNAVAILABLE");
    assert.equal((await make(result({ exitCode: 3, stdout: "{}" })).probe("codex-cli", "m")).state, "UNKNOWN_FAILURE");
    for (const truncation of [{ stdoutTruncated: true }, { stderrTruncated: true }, { signal: "SIGTERM" as const }]) {
      assert.equal((await make(result({ ...truncation, stdout: runHandshake(chatgpt, goodLimits).sanitizedJson! })).probe("codex-cli", "m")).state, "UNKNOWN_FAILURE");
    }
  });
});
