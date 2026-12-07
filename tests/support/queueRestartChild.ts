/**
 * Child process for the approved-plan-queue restart proofs. It is spawned as a
 * genuinely separate Node OS process by tests/approvedPlanQueue.test.ts and
 * shares ONLY a disk file (the durable state) with its siblings. No model,
 * provider or network is reachable from here: the "child edit" is a counter.
 *
 * usage: node queueRestartChild.js <mode> <stateFile>
 *   mode "crash-after-commit": the first dispatched resume() records the one
 *     accepted edit, durably commits the plan's terminal phase, then kills the
 *     process before resume() returns, i.e. before the queue's ACK/settle save.
 *   mode "tick": run one ordinary tick and print the outcome.
 */
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import type { Plan } from "../../src/planning/planTypes.js";
import { tickApprovedPlanQueue, type ApprovedPlanQueueDeps, type QueueCheckpoint } from "../../src/supervision/approvedPlanQueue.js";

export interface DurableState {
  projectId: string;
  plans: Plan[];
  checkpoint: QueueCheckpoint;
  /** accepted child edits / dispatches per plan id (the mutation count). */
  edits: Record<string, number>;
}

export function writeState(file: string, state: DurableState): void {
  writeFileSync(`${file}.tmp`, JSON.stringify(state));
  renameSync(`${file}.tmp`, file); // atomic replace: a kill never leaves a torn file
}

// Only run as a child; the test file imports writeState without side effects.
if (process.argv[1] !== undefined && /queueRestartChild\.js$/.test(process.argv[1])) {
  const [mode, file] = process.argv.slice(2) as [string, string];
  const read = (): DurableState => JSON.parse(readFileSync(file, "utf8")) as DurableState;
  const state = read();

  const deps: ApprovedPlanQueueDeps = {
    plans: {
      async listByProject() { return read().plans; },
      async findById(id) { return read().plans.find(p => p.id === id); },
    },
    state: { async verifiedPhase(id) { return read().plans.find(p => p.id === id)!.phase; } },
    advancer: {
      async resume(id) {
        const s = read();
        const before = s.plans.find(p => p.id === id)!;
        if (s.checkpoint.pending?.planId !== id) throw Error("claim not durable before dispatch");
        s.edits[id] = (s.edits[id] ?? 0) + 1; // the one accepted child edit
        const after: Plan = { ...before, version: before.version + 1, phase: "WAITING_FOR_HUMAN" };
        s.plans = s.plans.map(p => p.id === id ? after : p);
        writeState(file, s); // authoritative terminal state + edit committed together
        // CRASH BOUNDARY: edit and terminal state are durable, but the queue has
        // not yet saved { settled } (ACK/checkpoint settlement). Die right here.
        if (mode === "crash-after-commit") process.exit(86);
        return after;
      },
    },
    async probe() { return { state: "AVAILABLE", reason: "offline included fixture", billingMode: "INCLUDED_SUBSCRIPTION" }; },
    checkpoint: {
      async load() { return structuredClone(read().checkpoint); },
      async save(value) { const s = read(); s.checkpoint = structuredClone(value); writeState(file, s); },
    },
  };

  const outcome = await tickApprovedPlanQueue(deps, state.projectId as never);
  process.stdout.write(JSON.stringify(outcome));
}
