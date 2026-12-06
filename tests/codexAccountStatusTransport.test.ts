/**
 * Native status transport against a controlled in-memory child. No real
 * process, no shell, no provider, no model.
 */

import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { describe, it } from "node:test";

import {
  CODEX_STATUS_ARGV,
  createNativeCodexAccountStatusTransport,
  type CodexAccountStatusRequest,
  type StatusChild,
  type StatusSpawn,
} from "../src/adapters/supervision/codexAccountStatusTransport.js";
import { ValidationError } from "../src/domain/errors.js";

const ok = (id: number, result: unknown): string => `${JSON.stringify({ jsonrpc: "2.0", id, result })}\n`;
const REPLIES: Record<number, string> = {
  1: ok(1, { userAgent: "x" }),
  2: ok(2, { account: { type: "chatgpt", planType: "prolite", email: "secret@example.com" }, requiresOpenaiAuth: true }),
  3: ok(3, {
    rateLimits: { planType: "prolite", primary: { usedPercent: 24 }, secondary: null, credits: { hasCredits: false, unlimited: false } },
    accountId: "acct_secret",
  }),
};

class FakeChild extends EventEmitter {
  pid = 4242;
  written: string[] = [];
  stdinEnded = false;
  stdout = new EventEmitter();
  stderr = new EventEmitter();
  stdin = {
    write: (data: string) => {
      this.written.push(data);
      this.onWrite?.(data);
    },
    end: () => {
      this.stdinEnded = true;
      this.onEnd?.();
    },
    on: () => undefined,
  };
  onWrite: ((data: string) => void) | undefined;
  onEnd: (() => void) | undefined;
  signals: string[] = [];
  kill(signal?: NodeJS.Signals) {
    this.signals.push(signal ?? "SIGTERM");
  }
  emitStdout(text: string | Buffer) {
    this.stdout.emit("data", text);
  }
  close(code: number | null, signal: NodeJS.Signals | null = null) {
    this.emit("close", code, signal);
  }
}

/** A cooperative server: replies per request id and exits 0 when stdin ends. */
function cooperative(child: FakeChild, opts: { split?: boolean; exitCode?: number } = {}) {
  child.onWrite = (data) => {
    const message = JSON.parse(data) as { id?: number };
    if (message.id === undefined) return;
    const reply = REPLIES[message.id]!;
    queueMicrotask(() => {
      if (opts.split) {
        child.emitStdout(reply.slice(0, 5));
        child.emitStdout(reply.slice(5));
      } else {
        child.emitStdout(reply);
      }
    });
  };
  child.onEnd = () => queueMicrotask(() => child.close(opts.exitCode ?? 0));
}

const request: CodexAccountStatusRequest = {
  executable: process.platform === "win32" ? "C:\\bin\\codex.exe" : "/bin/codex",
  cwd: "/work",
  env: { PATH: "/bin" },
  timeoutMs: 5000,
  maxOutputBytes: 256 * 1024,
};

function harness(configure: (child: FakeChild) => void, extra: { killGraceMs?: number } = {}) {
  const child = new FakeChild();
  const spawned: { executable: string; argv: readonly string[]; options: Parameters<StatusSpawn>[2] }[] = [];
  const kills: string[] = [];
  configure(child);
  const transport = createNativeCodexAccountStatusTransport({
    spawn: (executable, argv, options) => {
      spawned.push({ executable, argv, options });
      return child as unknown as StatusChild;
    },
    killTree: (_c, signal) => {
      kills.push(signal);
      child.signals.push(signal);
    },
    killGraceMs: extra.killGraceMs ?? 20,
  });
  return { child, transport, spawned, kills };
}

describe("native codex status transport", () => {
  it("runs the fixed handshake, closes stdin after the last reply, returns sanitized output", async () => {
    const h = harness((c) => cooperative(c));
    const result = await h.transport.run(request);
    assert.equal(result.terminationReason, "EXITED");
    assert.equal(result.exitCode, 0);
    assert.equal(result.stderr, "");
    assert.ok(!result.stdout.includes("secret@example.com"));
    assert.ok(!result.stdout.includes("acct_secret"));
    assert.deepEqual(JSON.parse(result.stdout).account, { type: "chatgpt", planType: "prolite" });
    assert.deepEqual(h.child.written.map((l) => (JSON.parse(l) as { method: string }).method), [
      "initialize", "initialized", "account/read", "account/rateLimits/read",
    ]);
    assert.equal(h.child.stdinEnded, true);
  });

  it("forwards fixed argv, absolute executable, cwd, env, no shell", async () => {
    const h = harness((c) => cooperative(c));
    await h.transport.run(request);
    const s = h.spawned[0]!;
    assert.equal(s.executable, request.executable);
    assert.deepEqual(s.argv, ["app-server", "--stdio"]);
    assert.deepEqual(s.argv, CODEX_STATUS_ARGV);
    assert.equal(s.options.cwd, "/work");
    assert.deepEqual(s.options.env, { PATH: "/bin" });
    assert.equal(s.options.shell, false);
  });

  it("copes with fragmented replies", async () => {
    const h = harness((c) => cooperative(c, { split: true }));
    assert.equal((await h.transport.run(request)).exitCode, 0);
  });

  it("does not close stdin before the final reply", async () => {
    const h = harness((c) => {
      c.onWrite = (data) => {
        const m = JSON.parse(data) as { id?: number };
        if (m.id === 1) queueMicrotask(() => c.emitStdout(REPLIES[1]!));
      };
    });
    const pending = h.transport.run({ ...request, timeoutMs: 30 });
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(h.child.stdinEnded, false);
    h.child.close(null, "SIGTERM"); // resolve via timeout path below
    await pending;
  });

  it("rejects a nonzero exit even after a complete handshake", async () => {
    const h = harness((c) => cooperative(c, { exitCode: 7 }));
    const result = await h.transport.run(request);
    assert.equal(result.exitCode, 7);
    assert.equal(result.stdout, "");
  });

  it("a clean exit with no replies is not a pass", async () => {
    const h = harness((c) => { c.onEnd = () => undefined; });
    const pending = h.transport.run(request);
    h.child.close(0);
    const result = await pending;
    assert.notEqual(result.exitCode, 0);
    assert.equal(result.stdout, "");
  });

  it("error, duplicate, and malformed replies kill the child and fail closed", async () => {
    for (const bad of [
      `${JSON.stringify({ jsonrpc: "2.0", id: 1, error: { message: "secret detail" } })}\n`,
      REPLIES[1]! + REPLIES[1]!,
      "garbage\n",
    ]) {
      const h = harness((c) => { c.onWrite = () => undefined; });
      const pending = h.transport.run(request);
      h.child.emitStdout(bad);
      assert.deepEqual(h.kills.slice(0, 1), ["SIGTERM"]);
      h.child.close(null, "SIGTERM");
      const result = await pending;
      assert.notEqual(result.exitCode, 0);
      assert.equal(result.stdout, "");
      assert.ok(!JSON.stringify(result).includes("secret detail"));
    }
  });

  it("a duplicate reply after completion fails the run", async () => {
    const h = harness((c) => {
      cooperative(c);
      c.onEnd = () => undefined;
    });
    const pending = h.transport.run(request);
    await new Promise((r) => setTimeout(r, 5));
    h.child.emitStdout(REPLIES[3]!);
    h.child.close(0);
    const result = await pending;
    assert.equal(result.stdout, "");
  });

  it("times out: SIGTERM then SIGKILL escalation, settles once, reports TIMEOUT", async () => {
    const h = harness((c) => { c.onWrite = () => undefined; }, { killGraceMs: 10 });
    let settled = false;
    const pending = h.transport.run({ ...request, timeoutMs: 15 }).then((r) => { settled = true; return r; });
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(settled, false, "must retain ownership until actual close");
    h.child.close(null, "SIGKILL");
    const result = await pending;
    assert.equal(result.terminationReason, "TIMEOUT");
    assert.deepEqual(h.kills.slice(0, 2), ["SIGTERM", "SIGKILL"]);
    assert.equal(result.stdout, "");
    h.child.close(null, "SIGKILL"); // late close must not throw or re-settle
  });

  it("parent close still kills the owned group before clearing escalation", async () => {
    const h = harness((c) => { c.onWrite = () => undefined; }, { killGraceMs: 200 });
    const pending = h.transport.run({ ...request, timeoutMs: 10 });
    await new Promise((r) => setTimeout(r, 40));
    h.child.close(null, "SIGTERM");
    const result = await pending;
    assert.equal(result.terminationReason, "TIMEOUT");
    await new Promise((r) => setTimeout(r, 250));
    assert.deepEqual(h.kills, ["SIGTERM", "SIGKILL"]);
  });

  it("enforces the stdout bound and kills the child", async () => {
    const h = harness((c) => { c.onWrite = () => undefined; });
    const pending = h.transport.run({ ...request, maxOutputBytes: 64 });
    h.child.emitStdout("x".repeat(65));
    assert.equal(h.kills[0], "SIGTERM");
    h.child.close(null, "SIGTERM");
    const result = await pending;
    assert.equal(result.stdoutTruncated, true);
    assert.equal(result.stdout, "");
    assert.notEqual(result.exitCode, 0);
  });

  it("enforces the stderr bound without retaining stderr", async () => {
    const h = harness((c) => { c.onWrite = () => undefined; });
    const pending = h.transport.run({ ...request, maxOutputBytes: 64 });
    h.child.stderr.emit("data", "e".repeat(65));
    assert.equal(h.kills[0], "SIGTERM");
    h.child.close(null, "SIGTERM");
    const result = await pending;
    assert.equal(result.stderr, "");
    assert.equal(result.stderrTruncated, true);
    assert.notEqual(result.exitCode, 0);
  });

  it("cancellation via AbortSignal terminates and reports CANCELLED", async () => {
    const h = harness((c) => { c.onWrite = () => undefined; });
    const controller = new AbortController();
    const pending = h.transport.run({ ...request, signal: controller.signal });
    controller.abort();
    assert.equal(h.kills[0], "SIGTERM");
    h.child.close(null, "SIGTERM");
    assert.equal((await pending).terminationReason, "CANCELLED");
    const pre = await harness(() => undefined).transport.run({ ...request, signal: AbortSignal.abort() });
    assert.equal(pre.terminationReason, "CANCELLED");
  });

  it("reports a spawn error generically", async () => {
    const child = new FakeChild();
    child.onWrite = () => undefined;
    const transport = createNativeCodexAccountStatusTransport({ spawn: () => child as unknown as StatusChild });
    const pending = transport.run(request);
    child.emit("error", new Error("ENOENT /secret/path"));
    const result = await pending;
    assert.equal(result.terminationReason, "SPAWN_ERROR");
    assert.ok(!JSON.stringify(result).includes("/secret/path"));
    const thrower = createNativeCodexAccountStatusTransport({ spawn: () => { throw new Error("boom /secret"); } });
    const r2 = await thrower.run(request);
    assert.equal(r2.terminationReason, "SPAWN_ERROR");
    assert.ok(!JSON.stringify(r2).includes("/secret"));
  });

  it("post-spawn errors retain ownership until close", async () => {
    const h = harness(() => undefined);
    const pending = h.transport.run(request);
    h.child.emit("spawn");
    h.child.emit("error", new Error("private native error"));
    assert.deepEqual(h.kills, ["SIGTERM"]);
    h.child.close(null, "SIGTERM");
    const result = await pending;
    assert.equal(result.stdout, "");
    assert.notEqual(result.exitCode, 0);
  });

  it("refuses invalid requests before spawning", () => {
    const h = harness(() => undefined);
    const bad: Partial<CodexAccountStatusRequest>[] = [
      { executable: "codex" },
      { cwd: "" },
      { timeoutMs: 0 },
      { timeoutMs: Number.POSITIVE_INFINITY },
      { timeoutMs: 2_147_483_648 },
      { maxOutputBytes: 0 },
      { maxOutputBytes: Number.POSITIVE_INFINITY },
      { maxOutputBytes: 1.5 },
    ];
    for (const patch of bad) {
      assert.throws(() => h.transport.run({ ...request, ...patch }), ValidationError);
    }
    assert.equal(h.spawned.length, 0);
  });
});
