import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { dirname, isAbsolute, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createSqlitePlanRepository } from '../../dist/src/adapters/planning/sqlitePlanRepository.js';
import { createNodeProcessRunner } from '../../dist/src/adapters/process/nodeProcessRunner.js';
import { createChildPlanAdvancer, createChildPlanStateReader } from '../../dist/src/adapters/supervision/childPlanAdvancer.js';
import { createCliResourceProbe } from '../../dist/src/adapters/supervision/cliResourceProbe.js';
import { tickApprovedPlanQueue } from '../../dist/src/supervision/approvedPlanQueue.js';

export async function drainQueue(tick, isPaused, limit = 1) {
  if (!Number.isInteger(limit) || limit < 1 || limit > 4) throw Error('maxPlansPerWake must be an integer from 1 to 4');
  const results = [];
  for (let index = 0; index < limit; index++) {
    if (await isPaused()) { results.push({ kind: 'PAUSED' }); break; }
    const result = await tick();
    results.push(result);
    if (result.kind !== 'SETTLED') break;
  }
  return results;
}

// util-linux `flock -E/--conflict-exit-code` makes lock contention distinguishable from
// flock's own failures (which use 1, 64, ...). Only this code means another holder owns the lock.
export const FLOCK_CONFLICT_EXIT_CODE = 75;
const FLOCK = '/usr/bin/flock';

/** true = acquired, false = contended (BUSY). Anything else throws; it is never BUSY. */
export function acquireLease(lease, spawn = spawnSync) {
  const r = spawn(FLOCK, ['--nonblock', '--conflict-exit-code', String(FLOCK_CONFLICT_EXIT_CODE), '3'],
    { stdio: ['ignore', 'pipe', 'pipe', lease], encoding: 'utf8' });
  if (r.error !== undefined || r.status === null || r.status === undefined) {
    const why = r.error?.message ?? (r.signal ? `terminated by signal ${r.signal}` : 'no exit status');
    throw Error(`Could not run ${FLOCK} to acquire the queue lock (${why}); is util-linux flock installed and executable?`);
  }
  if (r.status === 0) return true;
  if (r.status === FLOCK_CONFLICT_EXIT_CODE) return false;
  const detail = String(r.stderr ?? '').trim();
  throw Error(`${FLOCK} failed with exit status ${r.status}${detail ? `: ${detail}` : ''}; lock state unknown, refusing to proceed`);
}

async function main() {
if (process.platform !== 'linux') throw Error('This local host requires Linux flock');
const config = JSON.parse(readFileSync(process.argv[2], 'utf8').replace(/^\uFEFF/, ''));
for (const key of ['plansDb', 'factoryDb', 'loopsDb', 'checkpoint', 'lock', 'cwd']) {
  if (typeof config[key] !== 'string' || !isAbsolute(config[key])) throw Error(`Absolute ${key} required`);
}
if (typeof config.projectId !== 'string' || !config.projectId) throw Error('projectId required');
if (config.pauseFile !== undefined && (typeof config.pauseFile !== 'string' || !isAbsolute(config.pauseFile))) throw Error('Absolute pauseFile required');
mkdirSync(dirname(config.lock), { recursive: true, mode: 0o700 });
const lease = openSync(config.lock, 'a', 0o600);
// flock owns the inherited open-file description, retained by this process.
let acquired;
try { acquired = acquireLease(lease); } catch (error) { closeSync(lease); throw error; }
if (!acquired) { closeSync(lease); console.log(JSON.stringify({ kind: 'BUSY' })); process.exit(0); }
let plans;
try {
  plans = createSqlitePlanRepository(config.plansDb);
  const runner = createNodeProcessRunner();
  const child = { processRunner: runner, plans, cwd: config.cwd, plansDbPath: config.plansDb,
    environmentSource: { ...process.env, FACTORY_DB_PATH: config.factoryDb, FACTORY_LOOPS_DB_PATH: config.loopsDb } };
  const checkpoint = {
    async load() { return existsSync(config.checkpoint) ? JSON.parse(readFileSync(config.checkpoint, 'utf8')) : {}; },
    async save(value) {
      mkdirSync(dirname(config.checkpoint), { recursive: true, mode: 0o700 });
      const temp = `${config.checkpoint}.${process.pid}.tmp`;
      const fd = openSync(temp, 'wx', 0o600);
      try { writeFileSync(fd, JSON.stringify(value)); fsyncSync(fd); } finally { closeSync(fd); }
      renameSync(temp, config.checkpoint);
      const directory = openSync(dirname(config.checkpoint), 'r');
      try { fsyncSync(directory); } finally { closeSync(directory); }
    },
  };
  const deps = { plans, checkpoint,
    state: createChildPlanStateReader(child), advancer: createChildPlanAdvancer(child),
    async probe(resource, plan) {
      const workers = [plan.planner, plan.execution.implementer, plan.execution.reviewer];
      const paths = tool => [...new Set(workers.filter(w => w.tool === tool).map(w => w.executable))];
      const claude = paths('claude-code'); const codex = paths('codex-cli');
      for (const entries of [claude, codex]) {
        if (entries.length > 1 || entries.some(p => typeof p !== 'string' || !isAbsolute(p))) throw Error('Explicit consistent approved executable required');
      }
      const probe = createCliResourceProbe({ processRunner: runner, cwd: config.cwd,
        ...(claude[0] === undefined ? {} : { claudeExecutable: claude[0] }),
        ...(codex[0] === undefined ? {} : { codexExecutable: codex[0] }) });
      return probe.probe(resource.tool, resource.model);
    },
  };
  const results = await drainQueue(() => tickApprovedPlanQueue(deps, config.projectId),
    () => config.paused === true || (config.pauseFile !== undefined && existsSync(config.pauseFile)), config.maxPlansPerWake ?? 1);
  for (const result of results) console.log(JSON.stringify(result));
} finally { plans?.close(); closeSync(lease); }
}
if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
