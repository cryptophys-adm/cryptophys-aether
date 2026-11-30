import test from "node:test";
import assert from "node:assert/strict";
import { VALIDATOR_BOUNDS, DOCTRINE_BOUNDS, boundProblem, renderRule, seatOf } from "../src/doctrine.mjs";
import { CANON } from "../src/canon.generated.mjs";

test("Q5: VALIDATOR_BOUNDS match ADR-0021 platform bounds and are present in DOCTRINE_BOUNDS", () => {
  const expected = {
    "validator.min_sim_samples": { kind: "integer", min: 100, max: 1000 },
    "validator.min_sim_samples_per_mode": { kind: "integer", min: 50, max: 500 },
    "validator.min_oos_pf": { kind: "number", min: 1.2, max: 3 },
    "validator.min_wf_windows_positive": { kind: "integer", min: 3, max: 4 },
    "validator.sensitivity_pct": { kind: "integer", min: 20, max: 50 }
  };
  assert.deepEqual(VALIDATOR_BOUNDS, expected);
  for (const [k, b] of Object.entries(expected)) {
    assert.deepEqual(DOCTRINE_BOUNDS[k], b, k);
    assert.equal(seatOf(k), "nexus", k);
  }
  assert.doesNotMatch(Object.keys(VALIDATOR_BOUNDS).join(" "), /trad(e|ing)|order|wallet|withdraw|transfer|swap/);
});

test("Q5: canon carries validator_gates with exact ADR-0021 floors and bound enforcement", () => {
  const rule = CANON.doctrine.rules.find((r) => r.id === "validator_gates");
  assert.ok(rule, "validator_gates exists");
  assert.equal(rule.class, "operational");
  assert.equal(renderRule(rule.template, rule.anchors), rule.rule);
  assert.deepEqual(rule.anchors.map((a) => a.fact).sort(), Object.keys(VALIDATOR_BOUNDS).sort());
  for (const a of rule.anchors) {
    assert.equal(boundProblem(a.fact, a.value), null, a.fact);
  }
  assert.ok(boundProblem("validator.min_sim_samples", 99));
  assert.ok(boundProblem("validator.min_sim_samples", 1001));
  assert.ok(boundProblem("validator.min_sim_samples_per_mode", 49));
  assert.ok(boundProblem("validator.min_oos_pf", 1.19));
  assert.ok(boundProblem("validator.min_oos_pf", 3.1));
  assert.ok(boundProblem("validator.min_wf_windows_positive", 2));
  assert.ok(boundProblem("validator.min_wf_windows_positive", 3.5));
  assert.ok(boundProblem("validator.sensitivity_pct", 19));
  assert.ok(boundProblem("validator.sensitivity_pct", 51));
});
