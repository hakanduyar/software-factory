import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { createSqliteSupervisorRepository } from "../src/adapters/supervision/sqliteSupervisorRepository.js";
import { unprovenCompletion } from "../src/supervision/roadmapCatalog.js";
import { newSupervisor, scriptedExecutor, seedRoadmap } from "./support/supervisorFixtures.js";

it("two fresh no-drive CLI processes preserve human wait without inventing worker provenance", { skip: process.platform === "win32" }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "sf-no-drive-"));
  try {
    const db = join(dir, "supervisor.db");
    const bindings = join(dir, "bindings.json");
    writeFileSync(bindings, "{}");
    for (let tick = 0; tick < 2; tick++) {
      const result = spawnSync(process.execPath, ["dist/src/cli/main.js", "supervise", "tick", "--roadmap-plans", bindings, "--plans-db", join(dir, "plans.db")], {
        cwd: process.cwd(), encoding: "utf8", timeout: 30_000,
        env: { ...process.env, FACTORY_SUPERVISOR_DB_PATH: db },
      });
      assert.equal(result.error, undefined);
      assert.equal(result.status, 0, result.stderr);
      assert.doesNotMatch(result.stdout + result.stderr, /completion without provenance/);
      const repository = createSqliteSupervisorRepository(db);
      try {
        const state = (await repository.load())!;
        const item = state.roadmap.find((entry) => entry.key === "LOCAL_24_7_RUNTIME")!;
        assert.equal(item.status, "WAITING_FOR_HUMAN_REQUIRED");
        assert.equal(item.attempts, 1, "retain the claim budget");
        assert.equal(item.unlaunchedAttempts, 1);
        assert.equal(state.provenance.length, 0);
        assert.equal(state.activeClaim, undefined);
        assert.equal(unprovenCompletion({ roadmap: state.roadmap, implementedKeys: new Set() }), undefined);
      } finally { repository.close(); }
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

it("a resource-backed worker asking for a human still counts as launched and requires provenance", async () => {
  const executor = scriptedExecutor({ F: [{ kind: "HUMAN_REQUIRED", action: { kind: "AUTHOR_PLAN", description: "decision" }, detail: "worker needs a decision" }] });
  const supervisor = newSupervisor({ executor });
  await seedRoadmap(supervisor, [{ key: "F", title: "Worker", dependsOn: [], status: "PENDING", workClass: "NORMAL_IMPLEMENTATION", order: 1 }]);
  assert.equal((await supervisor.service.tick()).kind, "WAITING_FOR_HUMAN");
  const state = (await supervisor.repository.load())!;
  assert.equal(state.roadmap[0]!.attempts, 1);
  assert.equal(state.roadmap[0]!.unlaunchedAttempts ?? 0, 0);
  assert.ok(state.provenance.length > 0);
  assert.match(unprovenCompletion({ roadmap: state.roadmap, implementedKeys: new Set() })!, /reached a worker/);
});
