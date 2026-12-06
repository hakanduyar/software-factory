/**
 * Status-only transport for `codex app-server --stdio` (zero-token).
 *
 * The generic ProcessRunner writes its input and closes stdin immediately, which
 * measurably yields only the `initialize` reply. The handshake here is
 * sequential — each request is sent only after the previous reply — so it needs
 * a process whose stdin stays open until the last reply arrives. This transport
 * is deliberately narrow: fixed argv, fixed protocol (see
 * `codexAccountProbe.ts`), no shell, no model methods.
 *
 * Output discipline: raw native stdout/stderr is never logged, returned or
 * stored. The returned `ProcessResult.stdout` is the SANITIZED status JSON, and
 * `stderr` is always empty.
 */

import { spawn as nodeSpawn } from "node:child_process";
import { isAbsolute } from "node:path";
import { StringDecoder } from "node:string_decoder";

import { ValidationError } from "../../domain/errors.js";
import type { ProcessResult } from "../../ports/processRunner.js";
import { createCodexStatusSession } from "../../supervision/codexAccountProbe.js";

export const CODEX_STATUS_ARGV: readonly string[] = Object.freeze(["app-server", "--stdio"]);

const MAX_TIMER_MS = 2_147_483_647;
const KILL_GRACE_MS = 2_000;

export interface CodexAccountStatusRequest {
  /** Absolute path; never a PATH lookup. */
  readonly executable: string;
  readonly cwd: string;
  /** Already allowlist-filtered by the caller. Used verbatim. */
  readonly env: Readonly<Record<string, string>>;
  readonly timeoutMs: number;
  /** Bound applied to each of stdout and stderr, in bytes. */
  readonly maxOutputBytes: number;
  readonly signal?: AbortSignal;
}

export interface CodexAccountStatusTransport {
  run(request: CodexAccountStatusRequest): Promise<ProcessResult>;
}

/** Minimal child surface used here, so tests can supply a controlled fake. */
export interface StatusChild {
  readonly pid?: number | undefined;
  readonly stdin: {
    write(data: string): unknown;
    end(): unknown;
    on(event: "error", listener: () => void): unknown;
  } | null;
  readonly stdout: { on(event: "data", listener: (chunk: Buffer | string) => void): unknown } | null;
  readonly stderr: { on(event: "data", listener: (chunk: Buffer | string) => void): unknown } | null;
  on(event: "close", listener: (code: number | null, signal: NodeJS.Signals | null) => void): unknown;
  on(event: "error", listener: () => void): unknown;
  on(event: "spawn", listener: () => void): unknown;
  kill(signal?: NodeJS.Signals): unknown;
}

export type StatusSpawn = (
  executable: string,
  argv: readonly string[],
  options: { cwd: string; env: Record<string, string>; shell: false; detached: boolean; stdio: ["pipe", "pipe", "pipe"]; windowsHide: true },
) => StatusChild;

export interface NativeTransportOptions {
  readonly spawn?: StatusSpawn;
  /** Signals the child's process group where supported, else the child. */
  readonly killTree?: (child: StatusChild, signal: NodeJS.Signals) => void;
  readonly killGraceMs?: number;
  readonly now?: () => number;
}

function defaultKillTree(child: StatusChild, signal: NodeJS.Signals): void {
  try {
    if (process.platform !== "win32" && typeof child.pid === "number" && child.pid > 0) {
      process.kill(-child.pid, signal);
      return;
    }
    child.kill(signal);
  } catch {
    try {
      child.kill(signal);
    } catch {
      /* already gone */
    }
  }
}

function validate(request: CodexAccountStatusRequest): void {
  if (!isAbsolute(request.executable)) {
    throw new ValidationError("the codex status executable must be an absolute path");
  }
  if (typeof request.cwd !== "string" || request.cwd.length === 0) {
    throw new ValidationError("the codex status probe requires an explicit cwd");
  }
  if (!Number.isFinite(request.timeoutMs) || request.timeoutMs <= 0 || request.timeoutMs > MAX_TIMER_MS) {
    throw new ValidationError("the codex status timeout must be finite, positive and at most 2147483647 ms");
  }
  if (!Number.isFinite(request.maxOutputBytes) || request.maxOutputBytes <= 0 || !Number.isSafeInteger(request.maxOutputBytes)) {
    throw new ValidationError("the codex status output bound must be a positive finite integer");
  }
}

export function createNativeCodexAccountStatusTransport(
  options: NativeTransportOptions = {},
): CodexAccountStatusTransport {
  const spawnFn: StatusSpawn = options.spawn ?? ((exe, argv, opts) => nodeSpawn(exe, [...argv], opts) as unknown as StatusChild);
  const killTree = options.killTree ?? defaultKillTree;
  const graceMs = options.killGraceMs ?? KILL_GRACE_MS;
  const now = options.now ?? Date.now;

  return {
    run(request: CodexAccountStatusRequest): Promise<ProcessResult> {
      validate(request);
      const startedAt = now();
      const finish = (
        partial: Pick<ProcessResult, "terminationReason" | "exitCode" | "signal"> &
          Partial<Pick<ProcessResult, "stdout" | "stdoutTruncated" | "stderrTruncated" | "spawnError">>,
      ): ProcessResult => {
        const finishedAt = now();
        return {
          stdout: "",
          stderr: "",
          stdoutTruncated: false,
          stderrTruncated: false,
          ...partial,
          startedAt,
          finishedAt,
          durationMs: finishedAt - startedAt,
        };
      };

      if (request.signal?.aborted === true) {
        return Promise.resolve(finish({ terminationReason: "CANCELLED", exitCode: null, signal: null }));
      }

      return new Promise<ProcessResult>((resolve) => {
        let child: StatusChild;
        try {
          child = spawnFn(request.executable, CODEX_STATUS_ARGV, {
            cwd: request.cwd,
            env: { ...request.env },
            shell: false,
            detached: process.platform !== "win32",
            stdio: ["pipe", "pipe", "pipe"],
            windowsHide: true,
          });
        } catch {
          resolve(
            finish({ terminationReason: "SPAWN_ERROR", exitCode: null, signal: null, spawnError: "the codex status process could not be spawned" }),
          );
          return;
        }

        const session = createCodexStatusSession();
        const decoder = new StringDecoder("utf8");
        let settled = false;
        let spawned = false;
        let stdoutBytes = 0;
        let stderrBytes = 0;
        let truncated = false;
        let stderrTrunc = false;
        let terminating: "TIMEOUT" | "CANCELLED" | "ABORT" | undefined;
        let stdinClosed = false;
        const timers: NodeJS.Timeout[] = [];

        const cleanup = (): void => {
          for (const timer of timers) clearTimeout(timer);
          timers.length = 0;
          request.signal?.removeEventListener("abort", onAbort);
        };

        const settle = (result: ProcessResult): void => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve(result);
        };

        const closeStdin = (): void => {
          if (stdinClosed) return;
          stdinClosed = true;
          try {
            child.stdin?.end();
          } catch {
            /* surfaced through close / protocol state */
          }
        };

        const terminate = (reason: "TIMEOUT" | "CANCELLED" | "ABORT"): void => {
          if (terminating !== undefined || settled) return;
          terminating = reason;
          closeStdin();
          killTree(child, "SIGTERM");
          const escalate = setTimeout(() => {
            killTree(child, "SIGKILL");
          }, graceMs);
          escalate.unref?.();
          timers.push(escalate);
        };

        function onAbort(): void {
          terminate("CANCELLED");
        }

        const send = (lines: readonly string[]): void => {
          for (const text of lines) {
            try {
              child.stdin?.write(text);
            } catch {
              terminate("ABORT");
              return;
            }
          }
        };

        const timeout = setTimeout(() => terminate("TIMEOUT"), request.timeoutMs);
        timeout.unref?.();
        timers.push(timeout);
        request.signal?.addEventListener("abort", onAbort, { once: true });

        child.stdin?.on("error", () => {
          /* a broken pipe shows up as an incomplete handshake */
        });

        child.stdout?.on("data", (chunk: Buffer | string) => {
          if (settled || terminating !== undefined) return;
          const buffer = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
          stdoutBytes += buffer.length;
          if (stdoutBytes > request.maxOutputBytes) {
            truncated = true;
            terminate("ABORT");
            return;
          }
          const wasDone = session.state === "done";
          send(session.feed(decoder.write(buffer)));
          if (session.state === "failed") {
            terminate("ABORT");
          } else if (session.state === "done" && !wasDone) {
            // Only now — after the last reply — is stdin closed.
            closeStdin();
          }
        });

        child.stderr?.on("data", (chunk: Buffer | string) => {
          // Drained and counted, never retained or surfaced.
          stderrBytes += typeof chunk === "string" ? Buffer.byteLength(chunk) : chunk.length;
          if (stderrBytes > request.maxOutputBytes && terminating === undefined && !settled) {
            stderrTrunc = true;
            terminate("ABORT");
          }
        });

        child.on("spawn", () => { spawned = true; });
        child.on("error", () => {
          if (spawned) { terminate("ABORT"); return; }
          settle(
            finish({ terminationReason: "SPAWN_ERROR", exitCode: null, signal: null, spawnError: "the codex status process failed" }),
          );
        });

        child.on("close", (code, signal) => {
          if (settled) return;
          // Parent close does not prove its owned process group is empty.
          // Finish group cleanup before cancelling the escalation timer.
          if (terminating !== undefined) killTree(child, "SIGKILL");
          if (terminating === "TIMEOUT" || terminating === "CANCELLED") {
            settle(finish({ terminationReason: terminating, exitCode: code, signal, stdoutTruncated: truncated, stderrTruncated: stderrTrunc }));
            return;
          }
          if (terminating === "ABORT") {
            // Protocol failure or output cap: never a clean exit.
            settle(finish({ terminationReason: "EXITED", exitCode: code ?? null, signal, stdoutTruncated: truncated, stderrTruncated: stderrTrunc }));
            return;
          }
          const tail = decoder.end();
          if (tail.length > 0) send(session.feed(tail));
          session.end();
          const clean = code === 0 && signal === null && session.state === "done";
          settle(
            finish({
              terminationReason: "EXITED",
              // A zero exit with an incomplete/invalid handshake is not a pass.
              exitCode: code === 0 && !clean ? null : code,
              signal,
              stdout: clean ? (session.sanitizedJson ?? "") : "",
              stdoutTruncated: truncated, stderrTruncated: stderrTrunc,
            }),
          );
        });

        send(session.start());
      });
    },
  };
}
