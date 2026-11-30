import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import {
  RESEARCH_REPORT_SCHEMA,
  researchReportProblems,
  recordResearchReport,
  retireCandidate,
  listResearchRegistry
} from "../src/research-registry.mjs";
import { aetherOverview } from "../src/reader.mjs";

function d1() {
  const db = new DatabaseSync(":memory:");
  return {
    prepare(sql) {
      let params = [];
      const stmt = {
        bind(...a) { params = a.map((v) => (v === undefined ? null : v)); return stmt; },
        async run() { const r = db.prepare(sql).run(...params); return { meta: { changes: Number(r.changes) } }; },
        async first() { return db.prepare(sql).get(...params) ?? null; },
        async all() { return { results: db.prepare(sql).all(...params) }; }
      };
      return stmt;
    }
  };
}

const VALID_SHA = "a".repeat(64);
const baseReport = (overrides = {}) => ({
  schema: RESEARCH_REPORT_SCHEMA,
  candidate_id: "amd_distribution",
  version: "v1",
  proposer_id: "xauusd-research",
  validator_id: "cryptophys-code-validator",
  model_calls: 0,
  verdict: "PASS",
  reasons: [],
  output_sha256: VALID_SHA,
  gates: { min_sim_samples: 140, min_sim_samples_per_mode: 60, min_oos_pf: 1.45, min_wf_windows_positive: 4, sensitivity_pct: 20 },
  metrics: { n_trades: 140, net_r: 22.4, profit_factor: 1.45 },
  ...overrides
});

test("Q5b: researchReportProblems enforces ADR-0021 separation, zero AI calls, validator bounds, and forbidden keys", () => {
  assert.deepEqual(researchReportProblems(baseReport()), []);
  assert.ok(researchReportProblems(baseReport({ proposer_id: "cryptophys-code-validator" })).includes("independence_violation"));
  assert.ok(researchReportProblems(baseReport({ model_calls: 1 })).includes("model_calls_must_be_zero"));
  assert.ok(researchReportProblems(baseReport({ output_sha256: "short" })).includes("output_sha256_invalid"));
  assert.ok(researchReportProblems(baseReport({ gates: { min_oos_pf: 1.0 } })).includes("gate_out_of_bounds:validator.min_oos_pf"));
  assert.ok(researchReportProblems(baseReport({ gates: { min_sim_samples: 50 } })).includes("gate_out_of_bounds:validator.min_sim_samples"));
  assert.ok(researchReportProblems(baseReport({ metrics: { n_trades: 140, entry_price: 2650 } })).includes("forbidden_key:report.metrics.entry_price"));
});

test("Q5b: append-only research registry preserves full history across PASS -> FAIL -> retired", async () => {
  const db = d1();
  const r1 = await recordResearchReport(db, baseReport({ version: "v1", verdict: "PASS" }), { now: 1000 });
  const r2 = await recordResearchReport(db, baseReport({ version: "v1", verdict: "FAIL", reasons: ["wf_failed"] }), { now: 2000 });
  const r3 = await retireCandidate(db, { candidate_id: "amd_distribution", version: "v1", reason: "superseded", actor: "owner", output_sha256: VALID_SHA, now: 3000 });
  assert.equal(r1.state, "approved");
  assert.equal(r2.state, "rejected");
  assert.equal(r3.state, "retired");

  const reg = await listResearchRegistry(db, { candidate_id: "amd_distribution" });
  assert.equal(reg.history.length, 3, "append-only history never overwrites earlier rows");
  assert.deepEqual(reg.history.map((h) => h.state), ["approved", "rejected", "retired"]);
  assert.equal(reg.latest.length, 1);
  assert.equal(reg.latest[0].state, "retired");

  const overview = await aetherOverview({ AETHER_DB: db });
  assert.equal(overview.research_registry.latest.length, 1);
  assert.equal(overview.research_registry.latest[0].state, "retired");
});
