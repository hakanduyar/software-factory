/**
 * Codex account-status protocol and classification (status-only, zero-token).
 *
 * `codex doctor --json` no longer exists in the installed CLI. The measured
 * replacement is `codex app-server --stdio`, speaking newline-delimited
 * JSON-RPC. This module owns the pure parts: the fixed, sequential handshake
 * state machine, sanitization of native replies, and financial classification.
 * It spawns nothing and performs no I/O; the transport adapter feeds it bytes.
 *
 * Fixed protocol (no model/thread/turn/login/token methods exist here):
 *   1 initialize           -> result id 1
 *   2 initialized (notif.) + account/read {refreshToken:false} -> result id 2
 *   3 account/rateLimits/read                                  -> result id 3
 *
 * Only an allowlisted set of facts ever survives `sanitize*`: account type,
 * plan type, rate-limit windows and credit flags. Email, account id, tokens,
 * balances and every unrelated native field are dropped at the boundary.
 *
 * Account availability is not per-model execution proof.
 */

import type { Classification } from "./resourceClassifier.js";

const CLIENT_NAME = "factory_resource_probe";
const CLIENT_VERSION = "1.0.0";

/** Plans the Factory treats as included-subscription. Explicit; never inferred. */
export const INCLUDED_CODEX_PLAN_TYPES: readonly string[] = ["plus", "pro", "prolite"];

const PLAN_TYPE_PATTERN = /^[A-Za-z0-9_-]{1,32}$/;

export interface SanitizedWindow {
  readonly usedPercent: number;
  readonly windowDurationMins?: number;
  readonly resetsAt?: number;
}

export interface SanitizedCredits {
  readonly hasCredits: boolean;
  readonly unlimited: boolean;
}

export type SanitizedAccount =
  | null
  | { readonly type: "apiKey" }
  | { readonly type: "amazonBedrock" }
  | { readonly type: "chatgpt"; readonly planType: string }
  | { readonly type: "other" };

export interface SanitizedCodexStatus {
  readonly account: SanitizedAccount;
  readonly requiresOpenaiAuth: boolean;
  readonly limits: {
    readonly planType: string | null;
    readonly primary: SanitizedWindow | null;
    readonly secondary: SanitizedWindow | null;
    readonly credits: SanitizedCredits | null;
  };
}

export type SessionState = "pending" | "done" | "failed";

/** Drives the fixed handshake. Feed it stdout text; it returns lines to write. */
export interface CodexStatusSession {
  /** First line(s) to write to the child. */
  start(): readonly string[];
  /** Consume decoded stdout; returns lines (each newline-terminated) to write next. */
  feed(chunk: string): readonly string[];
  /** Call when stdout ends: a trailing unterminated line is a protocol error. */
  end(): void;
  readonly state: SessionState;
  /** Generic, content-free reason. Never contains native text. */
  readonly failure: string | undefined;
  /** Sanitized JSON, present only when state === "done". */
  readonly sanitizedJson: string | undefined;
}

const line = (value: unknown): string => `${JSON.stringify(value)}\n`;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Own-property read: never walks the prototype chain. */
function own(row: Record<string, unknown>, key: string): unknown {
  return Object.hasOwn(row, key) ? row[key] : undefined;
}

class Malformed extends Error {}

function sanitizeAccountResult(result: unknown): { account: SanitizedAccount; requiresOpenaiAuth: boolean } {
  if (!isRecord(result)) throw new Malformed("account/read result is not an object");
  const requires = own(result, "requiresOpenaiAuth");
  if (typeof requires !== "boolean") throw new Malformed("requiresOpenaiAuth is not boolean");
  if (!Object.hasOwn(result, "account")) throw new Malformed("account missing");
  const raw = own(result, "account");
  if (raw === null) return { account: null, requiresOpenaiAuth: requires };
  if (!isRecord(raw)) throw new Malformed("account is not an object");
  const type = own(raw, "type");
  if (type === "apiKey") return { account: { type: "apiKey" }, requiresOpenaiAuth: requires };
  if (type === "amazonBedrock") return { account: { type: "amazonBedrock" }, requiresOpenaiAuth: requires };
  if (type === "chatgpt") {
    const planType = own(raw, "planType");
    if (typeof planType !== "string" || !PLAN_TYPE_PATTERN.test(planType)) {
      throw new Malformed("chatgpt account has no valid planType");
    }
    return { account: { type: "chatgpt", planType }, requiresOpenaiAuth: requires };
  }
  if (typeof type !== "string") throw new Malformed("account type is not a string");
  return { account: { type: "other" }, requiresOpenaiAuth: requires };
}

function sanitizeWindow(raw: unknown): SanitizedWindow | null {
  if (raw === null || raw === undefined) return null;
  if (!isRecord(raw)) throw new Malformed("window is not an object");
  const used = own(raw, "usedPercent");
  if (typeof used !== "number" || !Number.isFinite(used) || used < 0 || used > 100) {
    throw new Malformed("window usedPercent invalid");
  }
  const out: { usedPercent: number; windowDurationMins?: number; resetsAt?: number } = { usedPercent: used };
  const mins = own(raw, "windowDurationMins");
  if (mins !== undefined && mins !== null) {
    if (typeof mins !== "number" || !Number.isFinite(mins) || mins <= 0) throw new Malformed("window duration invalid");
    out.windowDurationMins = mins;
  }
  const resets = own(raw, "resetsAt");
  if (resets !== undefined && resets !== null) {
    if (typeof resets !== "number" || !Number.isFinite(resets) || resets < 0) throw new Malformed("window reset invalid");
    out.resetsAt = resets;
  }
  return out;
}

function sanitizeLimitsResult(result: unknown): SanitizedCodexStatus["limits"] {
  if (!isRecord(result)) throw new Malformed("rateLimits result is not an object");
  const limits = own(result, "rateLimits");
  if (!isRecord(limits)) throw new Malformed("rateLimits missing");
  const planType = own(limits, "planType");
  if (planType !== undefined && planType !== null && (typeof planType !== "string" || !PLAN_TYPE_PATTERN.test(planType))) {
    throw new Malformed("limits planType invalid");
  }
  const creditsRaw = own(limits, "credits");
  let credits: SanitizedCredits | null = null;
  if (creditsRaw !== undefined && creditsRaw !== null) {
    if (!isRecord(creditsRaw)) throw new Malformed("credits is not an object");
    const has = own(creditsRaw, "hasCredits");
    const unlimited = own(creditsRaw, "unlimited");
    if (typeof has !== "boolean" || typeof unlimited !== "boolean") throw new Malformed("credits flags invalid");
    credits = { hasCredits: has, unlimited };
  }
  return {
    planType: typeof planType === "string" ? planType : null,
    primary: sanitizeWindow(own(limits, "primary")),
    secondary: sanitizeWindow(own(limits, "secondary")),
    credits,
  };
}

export function createCodexStatusSession(): CodexStatusSession {
  let state: SessionState = "pending";
  let failure: string | undefined;
  let sanitizedJson: string | undefined;
  let buffer = "";
  /** Next response id we are waiting for (1..3); 4 once complete. */
  let expected = 1;
  const seen = new Set<number>();
  let account: { account: SanitizedAccount; requiresOpenaiAuth: boolean } | undefined;

  const fail = (reason: string): readonly string[] => {
    if (state === "pending" || state === "done") {
      state = "failed";
      failure = reason;
      sanitizedJson = undefined;
    }
    return [];
  };

  function handle(message: Record<string, unknown>): readonly string[] {
    const hasId = Object.hasOwn(message, "id");
    const hasMethod = Object.hasOwn(message, "method");
    if (!hasId) {
      // A notification from the server carries no id; it is never a response.
      return hasMethod ? [] : fail("message is neither a response nor a notification");
    }
    if (hasMethod) return fail("unexpected server-initiated request");
    const id = message["id"];
    if (typeof id !== "number" || !Number.isInteger(id)) return fail("response id is not an integer");
    if (seen.has(id)) return fail("duplicate response id");
    if (id !== expected) return fail("unexpected or out-of-order response id");
    if (Object.hasOwn(message, "error")) return fail("native error response");
    if (!Object.hasOwn(message, "result")) return fail("response carries no result");
    seen.add(id);
    const result = message["result"];
    try {
      if (id === 1) {
        if (!isRecord(result)) throw new Malformed("initialize result is not an object");
        expected = 2;
        return [line({ jsonrpc: "2.0", method: "initialized" }), line(accountRead)];
      }
      if (id === 2) {
        account = sanitizeAccountResult(result);
        expected = 3;
        return [line(limitsRead)];
      }
      const limits = sanitizeLimitsResult(result);
      expected = 4;
      sanitizedJson = JSON.stringify({ ...account!, limits });
      state = "done";
      return [];
    } catch (error) {
      return fail(error instanceof Malformed ? error.message : "protocol error");
    }
  }

  const initialize = {
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: { clientInfo: { name: CLIENT_NAME, version: CLIENT_VERSION }, capabilities: { experimentalApi: false } },
  };
  const accountRead = { jsonrpc: "2.0", id: 2, method: "account/read", params: { refreshToken: false } };
  const limitsRead = { jsonrpc: "2.0", id: 3, method: "account/rateLimits/read", params: null };

  const hasFailed = (): boolean => state === "failed";
  return {
    start: () => [line(initialize)],
    feed(chunk: string): readonly string[] {
      if (state === "failed") return [];
      buffer += chunk;
      const out: string[] = [];
      let newline = buffer.indexOf("\n");
      while (newline !== -1 && !hasFailed()) {
        const text = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        newline = buffer.indexOf("\n");
        if (text.length === 0) continue;
        let parsed: unknown;
        try {
          parsed = JSON.parse(text);
        } catch {
          fail("stdout line is not JSON");
          break;
        }
        if (!isRecord(parsed)) {
          fail("stdout line is not a JSON object");
          break;
        }
        out.push(...handle(parsed));
      }
      return hasFailed() ? [] : out;
    },
    end(): void {
      if (buffer.trim().length > 0) fail("stdout ended mid-line");
      if (state === "pending") fail("stdout ended before the handshake completed");
      buffer = "";
    },
    get state() {
      return state;
    },
    get failure() {
      return failure;
    },
    get sanitizedJson() {
      return state === "done" ? sanitizedJson : undefined;
    },
  };
}

/**
 * Interprets SANITIZED status JSON. Included-subscription requires every
 * strict condition; anything weaker is never INCLUDED_SUBSCRIPTION.
 */
export function classifyCodexAccountStatus(sanitizedJson: string): Classification {
  let parsed: unknown;
  try {
    parsed = JSON.parse(sanitizedJson);
  } catch {
    return { state: "UNKNOWN_FAILURE", reason: "codex account status was not parseable" };
  }
  if (!isRecord(parsed)) return { state: "UNKNOWN_FAILURE", reason: "codex account status was not an object" };
  const account = own(parsed, "account");
  const limits = own(parsed, "limits");
  if (account === undefined || !isRecord(limits)) {
    return { state: "UNKNOWN_FAILURE", reason: "codex account status was incomplete" };
  }
  if (account === null) {
    return { state: "AUTH_REQUIRED", reason: "codex reports no signed-in account" };
  }
  if (!isRecord(account)) return { state: "UNKNOWN_FAILURE", reason: "codex account status was malformed" };
  const type = own(account, "type");
  if (type === "apiKey" || type === "amazonBedrock") {
    return {
      state: "AVAILABLE",
      reason: `codex account uses metered ${type} billing`,
      billingMode: "USAGE_BILLED",
    };
  }
  if (type !== "chatgpt") {
    return { state: "UNKNOWN_FAILURE", reason: "codex account type is not recognised" };
  }

  const planType = own(account, "planType");
  const limitsPlan = own(limits, "planType");
  const primary = own(limits, "primary");
  const secondary = own(limits, "secondary");
  const credits = own(limits, "credits");
  let windows: SanitizedWindow[];
  try {
    windows = [sanitizeWindow(primary), sanitizeWindow(secondary)].filter((w): w is SanitizedWindow => w !== null);
  } catch {
    return { state: "UNKNOWN_FAILURE", reason: "codex rate-limit window is malformed" };
  }
  if (typeof planType !== "string") return { state: "UNKNOWN_FAILURE", reason: "codex plan type is missing" };
  if (typeof limitsPlan === "string" && limitsPlan !== planType) {
    return { state: "UNKNOWN_FAILURE", reason: "codex account and limits plan types contradict" };
  }
  const validWindows = windows.length > 0;

  // Native exhaustion only: no custom threshold.
  if (windows.some((w) => w.usedPercent === 100)) {
    return {
      state: "USAGE_LIMIT_REACHED",
      reason: "codex reports a rate-limit window at 100%",
      billingMode: "UNKNOWN",
    };
  }

  const creditsFlat =
    isRecord(credits) && own(credits, "hasCredits") === false && own(credits, "unlimited") === false;
  const included =
    INCLUDED_CODEX_PLAN_TYPES.includes(planType) && limitsPlan === planType && creditsFlat && validWindows;

  return included
    ? {
        state: "AVAILABLE",
        reason: `codex ChatGPT account (${planType}) is signed in on an included plan`,
        billingMode: "INCLUDED_SUBSCRIPTION",
      }
    : {
        state: "AVAILABLE",
        reason: "codex ChatGPT account is signed in but its billing mode is not established as included",
        billingMode: "UNKNOWN",
      };
}
