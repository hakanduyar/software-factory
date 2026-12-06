import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { dirname, isAbsolute } from 'node:path';
import { createSqlitePlanRepository } from '../../dist/src/adapters/planning/sqlitePlanRepository.js';
import { createNodeProcessRunner } from '../../dist/src/adapters/process/nodeProcessRunner.js';
import { createChildPlanAdvancer, createChildPlanStateReader } from '../../dist/src/adapters/supervision/childPlanAdvancer.js';
import { createCliResourceProbe } from '../../dist/src/adapters/supervision/cliResourceProbe.js';
import { tickApprovedPlanQueue } from '../../dist/src/supervision/approvedPlanQueue.js';

if (process.platform !== 'linux') throw Error('This local host requires Linux flock');
const config = JSON.parse(readFileSync(process.argv[2], 'utf8').replace(/^\uFEFF/, ''));
for (const key of ['plansDb', 'factoryDb', 'loopsDb', 'checkpoint', 'lock', 'cwd']) {
  if (typeof config[key] !== 'string' || !isAbsolute(config[key])) throw Error(`Absolute ${key} required`);
}
if (typeof config.projectId !== 'string' || !config.projectId) throw Error('projectId required');
mkdirSync(dirname(config.lock), { recursive: true, mode: 0o700 });
const lease = openSync(config.lock, 'a', 0o600);
// flock owns the inherited open-file description, retained by this process.
const acquired = spawnSync('/usr/bin/flock', ['--nonblock', '3'], { stdio: ['ignore', 'pipe', 'pipe', lease] });
if (acquired.status !== 0) { closeSync(lease); console.log(JSON.stringify({ kind: 'BUSY' })); process.exit(0); }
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
  const result = await tickApprovedPlanQueue({ plans, checkpoint,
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
  }, config.projectId, config.paused === true);
  console.log(JSON.stringify(result));
} finally { plans?.close(); closeSync(lease); }
