// Append-only ADR-0021 research registry and deterministic report validator (`xauusd#716` Q5b).
// Enforces constitutional separation ("no AI approves what it proposed"), zero model calls in validator,
// ADR-0021 validator.* floor bounds from src/doctrine.mjs, and strict price/lot/balance stripping.

import { VALIDATOR_BOUNDS, boundProblem } from "./doctrine.mjs";

export const RESEARCH_REPORT_SCHEMA = "cryptophys.research-report.v1";
export const CANDIDATE_STATES = Object.freeze(["candidate", "approved", "rejected", "retired"]);
const CANDIDATE_ID = /^[a-z0-9][a-z0-9._-]{1,63}$/;
const VERSION = /^[a-z0-9][a-z0-9._-]{0,31}$/;
const HEX64 = /^[0-9a-f]{64}$/;
const VERDICTS = Object.freeze(["PASS", "FAIL"]);
const MAX_REPORT_BYTES = 64 * 1024;

export const FORBIDDEN_KEYS = new Set([
  "entry", "exit", "stop", "tp", "tp1", "tp2",
  "entry_price", "exit_price", "stop_loss", "take_profit",
  "price", "prices", "level", "levels", "key_levels", "zones",
  "lots", "volume", "size_lots", "balance", "equity", "profit", "money", "account_number"
]);

const isObj = (v) => Boolean(v) && typeof v === "object" && !Array.isArray(v);

function scanForbidden(value, path = "report") {
  if (Array.isArray(value)) return value.flatMap((v, i) => scanForbidden(v, `${path}[${i}]`));
  if (!isObj(value)) return [];
  return Object.entries(value).flatMap(([k, v]) => [
    ...(FORBIDDEN_KEYS.has(k) ? [`${path}.${k}`] : []),
    ...scanForbidden(v, `${path}.${k}`)
  ]);
}

/** Pure: returns empty array when `report` satisfies ADR-0021 & Aether safety contracts; otherwise error codes. */
export function researchReportProblems(report) {
  if (!isObj(report)) return ["not_an_object"];
  const problems = [];
  if (report.schema !== RESEARCH_REPORT_SCHEMA) problems.push("unsupported_schema");
  if (!CANDIDATE_ID.test(String(report.candidate_id || ""))) problems.push("candidate_id_invalid");
  if (!VERSION.test(String(report.version || ""))) problems.push("version_invalid");

  const proposer = typeof report.proposer_id === "string" ? report.proposer_id.trim() : "";
  const validator = typeof report.validator_id === "string" ? report.validator_id.trim() : "";
  if (!proposer) problems.push("proposer_id_missing");
  if (!validator) problems.push("validator_id_missing");
  if (proposer && validator && proposer === validator) problems.push("independence_violation");
  if (report.model_calls !== 0) problems.push("model_calls_must_be_zero");
  if (!VERDICTS.includes(report.verdict)) problems.push("verdict_invalid");
  if (!HEX64.test(String(report.output_sha256 || ""))) problems.push("output_sha256_invalid");

  if (report.gates != null) {
    if (!isObj(report.gates)) {
      problems.push("gates_invalid");
    } else {
      for (const key of Object.keys(VALIDATOR_BOUNDS)) {
        const shortKey = key.slice("validator.".length);
        const val = Object.hasOwn(report.gates, key) ? report.gates[key] : report.gates[shortKey];
        if (val !== undefined) {
          const err = boundProblem(key, val);
          if (err) problems.push(`gate_out_of_bounds:${key}`);
        }
      }
    }
  }

  for (const fk of scanForbidden(report)) problems.push(`forbidden_key:${fk}`);
  if (new TextEncoder().encode(JSON.stringify(report)).length > MAX_REPORT_BYTES) problems.push("report_too_large");
  return problems;
}

export async function ensureResearchRegistrySchema(db) {
  await db.prepare(
    "CREATE TABLE IF NOT EXISTS research_registry_events (id INTEGER PRIMARY KEY AUTOINCREMENT, candidate_id TEXT NOT NULL, version TEXT NOT NULL, state TEXT NOT NULL, verdict TEXT, proposer_id TEXT NOT NULL, validator_id TEXT NOT NULL, output_sha256 TEXT NOT NULL, reasons_json TEXT NOT NULL, report_json TEXT NOT NULL, recorded_at TEXT NOT NULL)"
  ).run();
  await db.prepare(
    "CREATE INDEX IF NOT EXISTS idx_research_registry_candidate ON research_registry_events(candidate_id, version, id)"
  ).run();
}

/** Appends a validated PASS/FAIL report to the immutable research registry history. */
export async function recordResearchReport(db, report, { now = Date.now() } = {}) {
  const problems = researchReportProblems(report);
  if (problems.length) return { ok: false, problems };
  await ensureResearchRegistrySchema(db);
  const state = report.verdict === "PASS" ? "approved" : "rejected";
  const recordedAt = new Date(now).toISOString();
  const reasons = Array.isArray(report.reasons) ? report.reasons.map(String) : [];
  await db.prepare(
    "INSERT INTO research_registry_events (candidate_id, version, state, verdict, proposer_id, validator_id, output_sha256, reasons_json, report_json, recorded_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
  ).bind(
    report.candidate_id,
    report.version,
    state,
    report.verdict,
    report.proposer_id,
    report.validator_id,
    report.output_sha256,
    JSON.stringify(reasons),
    JSON.stringify(report),
    recordedAt
  ).run();
  return { ok: true, candidate_id: report.candidate_id, version: report.version, state, output_sha256: report.output_sha256, recorded_at: recordedAt };
}

/** Appends a retired state transition event without mutating earlier audit rows. */
export async function retireCandidate(db, { candidate_id, version, reason, actor, output_sha256, now = Date.now() } = {}) {
  if (!CANDIDATE_ID.test(String(candidate_id || "")) || !VERSION.test(String(version || "")) || !HEX64.test(String(output_sha256 || "")) || !actor) {
    return { ok: false, problems: ["invalid_retire_arguments"] };
  }
  await ensureResearchRegistrySchema(db);
  const recordedAt = new Date(now).toISOString();
  await db.prepare(
    "INSERT INTO research_registry_events (candidate_id, version, state, verdict, proposer_id, validator_id, output_sha256, reasons_json, report_json, recorded_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
  ).bind(
    candidate_id,
    version,
    "retired",
    null,
    String(actor),
    String(actor),
    output_sha256,
    JSON.stringify([String(reason || "retired")]),
    JSON.stringify({ schema: RESEARCH_REPORT_SCHEMA, action: "retire", candidate_id, version, actor: String(actor), reason: String(reason || "retired"), output_sha256 }),
    recordedAt
  ).run();
  return { ok: true, candidate_id, version, state: "retired", recorded_at: recordedAt };
}

/** Reads append-only history and latest resolved state per `(candidate_id, version)`. */
export async function listResearchRegistry(db, { candidate_id = null, limit = 100 } = {}) {
  await ensureResearchRegistrySchema(db);
  const sql = candidate_id
    ? "SELECT id, candidate_id, version, state, verdict, proposer_id, validator_id, output_sha256, reasons_json, recorded_at FROM research_registry_events WHERE candidate_id = ? ORDER BY id ASC LIMIT ?"
    : "SELECT id, candidate_id, version, state, verdict, proposer_id, validator_id, output_sha256, reasons_json, recorded_at FROM research_registry_events ORDER BY id ASC LIMIT ?";
  const rows = (candidate_id ? await db.prepare(sql).bind(candidate_id, limit).all() : await db.prepare(sql).bind(limit).all())?.results || [];
  const history = rows.map((r) => ({ ...r, reasons: JSON.parse(r.reasons_json || "[]") }));
  const latestMap = new Map();
  for (const h of history) latestMap.set(`${h.candidate_id}@${h.version}`, h);
  return { history, latest: [...latestMap.values()] };
}
