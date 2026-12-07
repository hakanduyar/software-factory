/**
 * Test-only, always-admitting `DispatchAdmitter` (see
 * src/supervision/modelDispatchAdmission.ts).
 *
 * Production callers get `DENY_ALL_DISPATCH` by default: a worker that is
 * not wired with a real admitter refuses every dispatch. Fixtures that test
 * something OTHER than the admission contract itself (output parsing,
 * redaction, invocation shape, loop reconciliation, ...) stand in for "an
 * explicit host preflight already trusted this exact dispatch" by supplying
 * this instead, so the underlying process/transport/host call still runs.
 */

import type { DispatchAdmissionResult, DispatchAdmitter } from "../../src/supervision/modelDispatchAdmission.js";

export const ALWAYS_ADMIT: DispatchAdmitter = (context) =>
  Promise.resolve<DispatchAdmissionResult>({
    ok: true,
    receipt: Object.freeze({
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
      decidedAtMs: Date.now(),
    }),
  });
