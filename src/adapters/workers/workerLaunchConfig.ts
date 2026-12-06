import { isAbsolute } from "node:path";

import { ValidationError } from "../../domain/errors.js";

/** The only supported per-session settings override; never an arbitrary CLI/config channel. */
export interface WorkerLaunchConfig {
  readonly executable?: string;
  readonly settingsOverride?: { readonly remoteControlAtStartup: false };
}

export function parseWorkerLaunchConfig(
  row: { readonly tool?: unknown; readonly executable?: unknown; readonly settingsOverride?: unknown },
  fail: (message: string) => never = (message) => { throw new ValidationError(message); },
): WorkerLaunchConfig {
  if (row === null || typeof row !== "object" || Array.isArray(row)) return fail("worker launch config must be an object");
  const executable = row.executable;
  if (executable !== undefined && (typeof executable !== "string" || executable.trim().length === 0 ||
      executable.includes("\0") || !isAbsolute(executable))) {
    return fail("executable must be an absolute non-empty path without NUL when present");
  }
  const value = row.settingsOverride;
  if (value !== undefined && (row.tool !== "claude-code" || value === null || typeof value !== "object" ||
      Array.isArray(value) || Object.keys(value).length !== 1 ||
      !Object.hasOwn(value, "remoteControlAtStartup") ||
      (value as Record<string, unknown>).remoteControlAtStartup !== false)) {
    return fail("settingsOverride must be exactly {remoteControlAtStartup:false} for claude-code only");
  }
  return {
    ...(executable === undefined ? {} : { executable }),
    ...(value === undefined ? {} : { settingsOverride: Object.freeze({ remoteControlAtStartup: false as const }) }),
  };
}
