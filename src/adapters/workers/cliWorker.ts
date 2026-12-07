/**
 * Shared CLI-worker execution engine (TASK-003).
 *
 * Implements the `Worker` port exactly once. Each concrete tool
 * (claudeCodeAdapter.ts, codexCliAdapter.ts) supplies only tool-specific
 * configuration — how to build argv for one request, and how to interpret
 * that tool's own output — so process handling, environment policy,
 * evidence shaping and the execution-vs-reported-result split cannot
 * silently diverge between adapters.
 *
 * The core discipline this module enforces (TASK-003 items 9/10/11):
 *
 *   PROCESS EXECUTION RESULT (`ProcessResult`, from the OS) decides
 *   `WorkerOutcome.status`. MODEL/WORKER REPORTED RESULT (`CliReportedResult`,
 *   parsed from the tool's own stdout) is attached as informational
 *   evidence/summary text only. A process that exits 0 while printing "I
 *   failed" is still SUCCEEDED at the process level; a process that exits
 *   non-zero while printing "PASS" is still FAILED. `claimsAcceptanceMet` is
 *   always false here — no free-form model text is treated as a trusted
 *   claim (TASK-004 owns PASS/CHANGES_REQUIRED parsing).
 */

import { ValidationError } from "../../domain/errors.js";
import type { EvidenceDraft } from "../../domain/evidence.js";
import type { ProcessResult, ProcessRunner } from "../../ports/processRunner.js";
import type { Worker, WorkerOutcome, WorkerRequest } from "../../ports/worker.js";
import type { FactoryRole } from "../../domain/role.js";
import { buildWorkerEnvironment, redactSecrets, type EnvironmentPolicy } from "./environmentPolicy.js";
import { buildWorkerPrompt } from "./promptTemplates.js";
import type { EffortApplication, WorkerTool } from "./workerModelConfig.js";
import type { Workspace } from "./workspace.js";
import {
  buildDispatchContext,
  DENY_ALL_DISPATCH,
  type DispatchAdmitter,
  type DispatchIdentity,
} from "../../supervision/modelDispatchAdmission.js";

export interface CliInvocationPlan {
  readonly argv: readonly string[];
  readonly input?: string;
  readonly effortApplication: EffortApplication;
}

export interface BuildInvocationArgs {
  readonly request: WorkerRequest;
  readonly prompt: string;
  readonly workspace: Workspace;
  readonly model: string;
  readonly effort: string | undefined;
}

export interface CliReportedResult {
  /** The tool's own final answer text, if one could be parsed. Informational only. */
  readonly finalMessage?: string;
}

export interface CliWorkerAdapterConfig {
  /** Worker.id — self-declared, never trusted for identity (see src/ports/workerRegistry.ts). */
  readonly id: string;
  readonly tool: WorkerTool;
  readonly roles: readonly FactoryRole[];
  /** Executable path/name. Overridable so tests point this at a fake CLI fixture. */
  readonly executable: string;
  readonly model: string;
  readonly effort?: string;
  /**
   * Author execution has no total deadline: must be `null`. Any other value
   * (finite, malformed) is refused by `createCliWorker` before the runner is
   * ever called.
   */
  readonly timeoutMs: number | null;
  readonly workspace: Workspace;
  readonly processRunner: ProcessRunner;
  readonly environmentPolicy: EnvironmentPolicy;
  /**
   * Author raw output has no artificial ceiling: must be `null` or omitted.
   * Any finite/malformed value is refused by `createCliWorker` before the
   * runner is ever called. (Typed `number | null` only so a bad value is a
   * runtime refusal, not silently ignored.)
   */
  readonly maxOutputBytes?: number | null;
  /**
   * Author transcript/raw-diagnostic evidence is retained in full (redacted).
   * Must be `null` or omitted; finite/malformed values are refused at construction.
   */
  readonly maxEvidenceChars?: number | null;
  readonly buildInvocation: (args: BuildInvocationArgs) => CliInvocationPlan;
  readonly interpretOutput: (processResult: ProcessResult) => CliReportedResult;
  /**
   * The shared dispatch-admission check (modelDispatchAdmission.ts), called
   * immediately before the real process launch below. Omitted means
   * `DENY_ALL_DISPATCH`: a caller that wires no trusted admission context
   * gets every dispatch refused, never an allow-by-default shim.
   */
  readonly admit?: DispatchAdmitter;
}

/** Used only for the concise display summary; never for evidence channels. */
function truncate(text: string, maxChars: number): { text: string; truncated: boolean } {
  if (text.length <= maxChars) {
    return { text, truncated: false };
  }
  return { text: `${text.slice(0, maxChars)}\n…[truncated]`, truncated: true };
}

/**
 * The single redaction boundary for the tool's own parsed final message
 * (TASK-003 remediation round 1, HIGH finding). `buildSummary` and
 * `buildEvidence` below both take this pre-redacted value instead of the
 * raw `CliReportedResult` — neither may read `reported.finalMessage`
 * directly — so a persisted or displayed field can no longer forget to
 * redact it the way `Run.summary` previously did. (The separate raw
 * stdout/stderr fallback `buildEvidence` uses when nothing could be parsed
 * was already redacted at its own call site and still is — see below; it is
 * intentionally not folded into this function; scope stays the parsed
 * message, matching the reviewer's finding, not a rewrite of Evidence's
 * fallback semantics.)
 *
 * Deliberately does NOT touch trusted internal fields (tool, model, effort,
 * exit code, termination reason, timestamps, truncation flags) — those are
 * Factory-supplied configuration or OS-reported metadata, never externally
 * supplied text, so redacting them would only destroy useful audit data.
 */
function safeFinalMessage(reported: CliReportedResult): string | undefined {
  return reported.finalMessage === undefined ? undefined : redactSecrets(reported.finalMessage);
}

function describeTermination(processResult: ProcessResult): string {
  switch (processResult.terminationReason) {
    case "EXITED":
      return `exit=${String(processResult.exitCode)}`;
    case "TIMEOUT":
      return "TIMEOUT (process was terminated)";
    case "CANCELLED":
      return "CANCELLED (process was terminated)";
    case "SPAWN_ERROR":
      return `SPAWN_ERROR: ${processResult.spawnError ?? "unknown"}`;
  }
}

function buildEvidence(
  tool: WorkerTool,
  model: string,
  effortApplication: EffortApplication,
  request: WorkerRequest,
  processResult: ProcessResult,
  safeMessage: string | undefined,
): EvidenceDraft[] {
  const evidence: EvidenceDraft[] = [
    {
      kind: "NOTE",
      summary:
        `${tool} model=${model}` +
        (effortApplication.requested === undefined
          ? ""
          : ` effort=${effortApplication.requested}(applied=${String(effortApplication.applied)})`) +
        ` role=${request.role} ${describeTermination(processResult)} duration=${processResult.durationMs}ms`,
      reference: `cli://${tool}/run/${request.runId}`,
    },
  ];

  // TWO DISTINCT EVIDENCE CHANNELS (TASK-004 remediation round 1, HIGH 3):
  //
  //   .../transcript   — the tool's final message as recovered by the
  //                      adapter's STRUCTURED output parser (Claude's
  //                      one-JSON-object contract, Codex's JSONL contract).
  //                      Only this channel may ever be treated downstream as
  //                      "what the model actually answered" — e.g. the
  //                      TASK-004 reviewer-verdict parser consumes ONLY
  //                      `/transcript` evidence.
  //
  //   .../raw-output   — bounded, redacted raw stdout/stderr, recorded ONLY
  //                      when the structured parse produced nothing. Useful
  //                      diagnostics for a tool that violated its own output
  //                      contract, but never an authoritative model answer:
  //                      a clean-exiting process printing plain text that
  //                      merely LOOKS like a result (including a verdict tag)
  //                      must fail closed downstream, not be adopted.
  //
  // `safeMessage` is already redacted by the caller (see safeFinalMessage);
  // the raw fallback is redacted here.
  if (safeMessage !== undefined && safeMessage.length > 0) {
    evidence.push({
      kind: "NOTE",
      summary: safeMessage,
      reference: `cli://${tool}/run/${request.runId}/transcript`,
    });
  } else {
    const rawFallback = processResult.stdout.length > 0 ? processResult.stdout : processResult.stderr;
    if (rawFallback.length > 0) {
      evidence.push({
        kind: "NOTE",
        summary:
          `UNPARSED RAW OUTPUT (diagnostic only — the tool's structured output contract was not satisfied):\n` +
          redactSecrets(rawFallback),
        reference: `cli://${tool}/run/${request.runId}/raw-output`,
      });
    }
  }

  if (processResult.stdoutTruncated || processResult.stderrTruncated) {
    evidence.push({
      kind: "NOTE",
      summary: `raw process output was bounded: stdoutTruncated=${processResult.stdoutTruncated}, stderrTruncated=${processResult.stderrTruncated}`,
      reference: `cli://${tool}/run/${request.runId}/output-bounds`,
    });
  }

  return evidence;
}

function buildSummary(
  tool: WorkerTool,
  model: string,
  request: WorkerRequest,
  processResult: ProcessResult,
  safeMessage: string | undefined,
  succeeded: boolean,
): string {
  const head = `[${tool}:${model}] role=${request.role} ${describeTermination(processResult)}`;
  if (succeeded) {
    return safeMessage === undefined || safeMessage.length === 0 ? head : `${head}: ${truncate(safeMessage, 200).text}`;
  }
  return `${head}: worker did not complete successfully`;
}

export function createCliWorker(config: CliWorkerAdapterConfig): Worker {
  // The shared fail-closed boundary for every CLI adapter: a finite or
  // malformed author timeout must never launch a capped author.
  const supplied: unknown = config.timeoutMs;
  if (supplied !== null) {
    throw new ValidationError(
      `CLI author worker timeoutMs must be null (no total execution deadline); got ${JSON.stringify(supplied) ?? String(supplied)}. ` +
        "A finite author timeout is refused; no worker was constructed and no process was launched.",
    );
  }
  for (const [name, value] of [
    ["maxOutputBytes", config.maxOutputBytes],
    ["maxEvidenceChars", config.maxEvidenceChars],
  ] as const) {
    const suppliedLimit: unknown = value;
    if (suppliedLimit !== undefined && suppliedLimit !== null) {
      throw new ValidationError(
        `CLI author worker ${name} must be null or omitted (no artificial author output ceiling); got ${JSON.stringify(suppliedLimit) ?? String(suppliedLimit)}. ` +
          "A finite author limit is refused; no worker was constructed and no process was launched.",
      );
    }
  }
  return {
    id: config.id,
    capabilities: {
      roles: config.roles,
      // A real model behind the CLI is not guaranteed to answer identically twice.
      deterministic: false,
    },
    async execute(request: WorkerRequest): Promise<WorkerOutcome> {
      const prompt = buildWorkerPrompt(request.role, {
        workItemTitle: request.title,
        instructions: request.instructions,
        workspaceRoot: config.workspace.root,
        acceptanceCriteria: request.acceptanceCriteria,
        ...(request.recalledNote === undefined ? {} : { recalledNote: request.recalledNote }),
      });

      const plan = config.buildInvocation({
        request,
        prompt,
        workspace: config.workspace,
        model: config.model,
        effort: config.effort,
      });

      const env = buildWorkerEnvironment(config.environmentPolicy);

      // ONE SHARED ADMISSION POINT, immediately before the real process
      // launch. A denial here means zero process calls — `config.admit`
      // defaults to `DENY_ALL_DISPATCH` (modelDispatchAdmission.ts).
      //
      // The hashed content is the EXACT final bytes about to be sent to the
      // CLI process (prompt, argv and stdin), not the pre-prompt
      // `WorkerRequest` the previous version hashed. A receipt binds to what
      // will actually run; a request that produced an identical
      // `WorkerRequest` but a different prompt/argv (a template change, a
      // different workspace root baked into argv) must not reuse a receipt
      // minted for different bytes.
      const dispatchContext = buildDispatchContext(
        { provider: config.tool, model: config.model, ...(config.effort === undefined ? {} : { effort: config.effort }) },
        request,
        { prompt, argv: plan.argv, input: plan.input },
        (request as WorkerRequest & { readonly dispatchIdentity?: DispatchIdentity }).dispatchIdentity,
      );
      const admission = await (config.admit ?? DENY_ALL_DISPATCH)(dispatchContext);
      if (!admission.ok) {
        return {
          status: "FAILED",
          summary: `[${config.tool}:${config.model}] dispatch refused before launch: ${admission.reason}`,
          evidence: [
            {
              kind: "NOTE",
              summary: `dispatch admission refused; no process was launched: ${admission.reason}`,
              reference: `cli://${config.tool}/run/${request.runId}/admission-denied`,
            },
          ],
          claimsAcceptanceMet: false,
        };
      }

      const processResult = await config.processRunner.run({
        executable: config.executable,
        argv: plan.argv,
        cwd: config.workspace.root,
        env,
        timeoutMs: config.timeoutMs,
        ...(plan.input === undefined ? {} : { input: plan.input }),
        maxOutputBytes: null,
      });

      const reported = config.interpretOutput(processResult);
      // Redacted once, here — see safeFinalMessage's own comment for why
      // buildSummary/buildEvidence never read reported.finalMessage directly.
      const safeMessage = safeFinalMessage(reported);
      const succeeded = processResult.terminationReason === "EXITED" && processResult.exitCode === 0;

      return {
        status: succeeded ? "SUCCEEDED" : "FAILED",
        summary: buildSummary(config.tool, config.model, request, processResult, safeMessage, succeeded),
        evidence: [
          ...buildEvidence(config.tool, config.model, plan.effortApplication, request, processResult, safeMessage),
          {
            kind: "NOTE",
            // STRUCTURED (JSON), not a hand-assembled sentence: the full
            // minted receipt — provider/model/effort, the exact
            // requestSha256 this dispatch bound to, workItemId/runId/role,
            // decidedAtMs, billingMode and any escalation — recorded
            // verbatim as Factory run evidence so a reviewer or recall
            // verifier can link acceptance to exactly this durable run
            // without re-deriving it from prose.
            summary: JSON.stringify(admission.receipt),
            reference: `cli://${config.tool}/run/${request.runId}/admission-receipt`,
          },
        ],
        // TASK-003 explicitly defers PASS/CHANGES_REQUIRED text parsing to TASK-004;
        // free-form model text is never trusted as a claim in the meantime.
        claimsAcceptanceMet: false,
      };
    },
  };
}
