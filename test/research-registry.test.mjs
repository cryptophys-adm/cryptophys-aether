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

test("review fix: a report without the full validator gate set is never accepted or recorded", async () => {
  const { gates, ...noGates } = baseReport();
  assert.ok(researchReportProblems(noGates).includes("gates_missing"));
  assert.ok(researchReportProblems(baseReport({ gates: null })).includes("gates_missing"));
  assert.ok(researchReportProblems(baseReport({ gates: [] })).includes("gates_invalid"));
  const partial = researchReportProblems(baseReport({ gates: { min_sim_samples: 140, min_oos_pf: 1.45 } }));
  assert.ok(partial.includes("gate_missing:validator.min_sim_samples_per_mode"));
  assert.ok(partial.includes("gate_missing:validator.min_wf_windows_positive"));
  assert.ok(partial.includes("gate_missing:validator.sensitivity_pct"));
  assert.ok(!partial.includes("gate_missing:validator.min_sim_samples"));
  assert.ok(researchReportProblems(baseReport({ gates: { ...gates, sensitivity_pct: null } })).includes("gate_missing:validator.sensitivity_pct"));
  // The full `validator.*` names are accepted as well as the short names.
  const full = Object.fromEntries(Object.entries(gates).map(([k, v]) => [`validator.${k}`, v]));
  assert.deepEqual(researchReportProblems(baseReport({ gates: full })), []);

  const db = d1();
  for (const r of [noGates, baseReport({ gates: null }), baseReport({ gates: { min_sim_samples: 140 } })]) {
    const out = await recordResearchReport(db, r, { now: 1000 });
    assert.equal(out.ok, false);
  }
  const reg = await listResearchRegistry(db);
  assert.equal(reg.history.length, 0, "no PASS is persisted without every gate");
});

test("review fix: price-level aliases are rejected at any depth and never persisted", async () => {
  const aliases = [
    { metrics: { n_trades: 140, stop_price: 2600 } },
    { metrics: { stopPrice: 2600 } },
    { metrics: { target_1: 2700 } },
    { metrics: { tp_1: 2700 } },
    { metrics: { sl: 2600 } },
    { metrics: { entry_zone: [2640, 2650] } },
    { metrics: { key_level: 2650 } },
    { metrics: { stoploss: 2600 } },
    { metrics: { TakeProfit: 2700 } },
    { metrics: { "S/L": 2600 } },
    { metrics: { "T/P": 2700 } },
    { metrics: { s_l: 2600 } },
    { metrics: { "t-p": 2700 } },
    { metrics: { "T.P.1": 2700 } },
    { notes: [{ deep: { entryPrice: 2650 } }] }
  ];
  for (const extra of aliases) {
    const problems = researchReportProblems(baseReport(extra));
    assert.ok(problems.some((p) => p.startsWith("forbidden_key:")), `rejects ${JSON.stringify(extra)}`);
  }
  assert.ok(researchReportProblems(baseReport({ metrics: { stop_price: 2600 } })).includes("forbidden_key:report.metrics.stop_price"));
  assert.ok(researchReportProblems(baseReport({ metrics: { "S/L": 2600 } })).includes("forbidden_key:report.metrics.S/L"));
  // Legitimate gate and metric names stay accepted.
  assert.deepEqual(researchReportProblems(baseReport({ metrics: { n_trades: 140, net_r: 22.4, profit_factor: 1.45, max_drawdown_r: 6 } })), []);

  const db = d1();
  const out = await recordResearchReport(db, baseReport({ metrics: { n_trades: 140, stop_price: 2600 } }), { now: 1000 });
  assert.equal(out.ok, false);
  assert.ok(out.problems.includes("forbidden_key:report.metrics.stop_price"));
  assert.equal((await listResearchRegistry(db)).history.length, 0);
});

test("review fix: latest comes from the newest events when history exceeds the limit", async () => {
  const db = d1();
  // 60 events: one candidate approved first, then 58 filler events, then that candidate is retired last.
  await recordResearchReport(db, baseReport({ candidate_id: "early_candidate", verdict: "PASS" }), { now: 1 });
  for (let i = 0; i < 58; i++) {
    const r = await recordResearchReport(db, baseReport({ candidate_id: `filler_${String(i).padStart(2, "0")}`, verdict: i % 2 ? "FAIL" : "PASS" }), { now: 10 + i });
    assert.equal(r.ok, true);
  }
  await retireCandidate(db, { candidate_id: "early_candidate", version: "v1", reason: "superseded", actor: "owner", output_sha256: VALID_SHA, now: 100 });

  const reg = await listResearchRegistry(db, { limit: 50 });
  assert.equal(reg.history.length, 50);
  const ids = reg.history.map((h) => h.id);
  assert.deepEqual(ids, [...ids].sort((a, b) => a - b), "history is returned oldest-first");
  assert.equal(ids.at(-1), 60, "the newest event is included");
  assert.equal(ids[0], 11, "the newest 50 events, not the oldest 50");
  const early = reg.latest.filter((h) => h.candidate_id === "early_candidate");
  assert.equal(early.length, 1);
  assert.equal(early[0].state, "retired", "a newer retirement is never hidden by the limit");
  assert.equal(reg.latest.length, 59, "one latest state per (candidate_id, version) across the whole registry");

  const one = await listResearchRegistry(db, { candidate_id: "early_candidate", limit: 1 });
  assert.equal(one.history.length, 1);
  assert.equal(one.history[0].state, "retired");
  assert.equal(one.latest[0].state, "retired");

  const overview = await aetherOverview({ AETHER_DB: db });
  assert.equal(overview.research_registry.history.length, 50);
  assert.equal(overview.research_registry.history.at(-1).state, "retired");
  assert.equal(overview.research_registry.latest.find((h) => h.candidate_id === "early_candidate").state, "retired");
});
