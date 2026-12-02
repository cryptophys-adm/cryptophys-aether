// Learned knowledge (phase A6, RFC_AETHER_KNOWLEDGE_GUARDIAN §0.4, §6.2, §8, §9.2): the curator and the
// calibrator draft candidate items from the decision cards with deterministic rules, propose them to
// the platform kernel (knowledge.propose, tier 1), and follow each proposal's review (knowledge.status).
// A person approves an item for shadow testing or rejects it; approved items form the learned pack that
// xauusd pulls for its shadow arm (phase A7). Nothing here changes a live agent, a prompt or a
// parameter, and nothing is promoted: promotion is an owner PR in the xauusd repository. The one
// exception is the `weighting` family (src/weighting.mjs, owner decision 2026-11-09): approving it
// activates that H1 quorum weighting in xauusd.
//
// Learned is not canon (AGENTS.md rule 5): every item is labelled learned, cites its decision cards and
// the canon it was measured against, states only measured outcomes or role reminders, and never carries
// a price, level, size or order wording. The kernel validates every item again before storing it.
import { CANON } from "./canon.generated.mjs";
import { latestWeightingReport, weightingCandidate, WEIGHTING_FAMILY } from "./weighting.mjs";
import { executionCuratorCandidates } from "./execution.mjs";
import { ADVISORY } from "./guardian.mjs";

export const ITEM_SCHEMA = "cryptophys.knowledge-item.v1";
export const PACK_VERSION = "cryptophys.learned-pack.v1";
export const CURATOR = "aether-curator";
export const CALIBRATOR = "aether-calibrator";
/**
 * The platform kernel's quota for knowledge.propose (cryptophys-cloud-platform: control-plane-shared/src/capabilities.ts
 * and ai-kernel/src/knowledge.ts removed both max_per_hour and KNOWLEDGE_MAX_PER_DAY under the learning mandate,
 * owner 2026-11-14: "learning tidak boleh dibatasi siapa pun, itu adalah mandat tertinggi"). Uncapped (null) here so
 * Aether proposes every eligible candidate in one run; if a cap is ever configured again, remaining items carry.
 */
export const KERNEL_PROPOSE_QUOTA = Object.freeze({ per_hour: null, per_day: null });
/** A rejected item is not proposed again for this long. */
export const REJECTED_COOLDOWN_MS = 14 * 86_400_000;

// Rule thresholds (RFC §9.2).
export const ROLE_DRIFT = Object.freeze({ window_days: 7, min_rooms: 20, min_rate_pct: 5, min_rooms_with_break: 10, min_span_days: 6 });
export const CAUTION = Object.freeze({ window_days: 30, min_decisive: 12, alpha: 0.05 });
export const ENGINE = Object.freeze({ window_days: 30, min_episodes: 3, min_cards: 10 });

/**
 * The reviewed tuning grid the calibrator may draw from (RFC §9.1). Mirrors the xauusd shadow
 * candidates (src/shadow-versions.mjs): `tested` lists the points already run or retired there, so the
 * calibrator proposes only the next untested point. A change here is a reviewed PR.
 */
export const TUNING_GRID = Object.freeze({
  prophet_r37: Object.freeze({ name: "Prophet", param: "stateMaxAge", default: 50, values: Object.freeze([8, 12, 16, 24]), tested: Object.freeze([8, 12]) }),
  gmi_v12_70: Object.freeze({ name: "GMI", param: "stateMaxAge", default: 50, values: Object.freeze([8, 12, 16, 24]), tested: Object.freeze([8, 12]) })
});
const METRIC = "paired sign test on decisive pairs, one-sided, alpha 0.05 (Holm-adjusted)";

const CHECK_PHRASE = Object.freeze({
  order_wording: "used order or size wording",
  stance_bias_conflict: "took a stance against its own bias",
  calibration_talk: "spoke of calibration, parity or verification",
  natural_language: "used field names instead of plain words",
  data_scope: "named another agent's indicator"
});
const CHART_WORD = Object.freeze({ "15": "quarter-hour", "60": "hourly", "240": "four-hour", "1D": "daily" });
const SESSION_WORD = Object.freeze({ asia: "Asia", london: "London", new_york: "New York", late: "late" });

export const KNOWLEDGE_SCHEMA_SQL = Object.freeze([
  `CREATE TABLE IF NOT EXISTS knowledge_items (
    item_id TEXT NOT NULL,
    version INTEGER NOT NULL,
    kind TEXT NOT NULL,
    agent_id TEXT NOT NULL,
    item_json TEXT NOT NULL,
    status TEXT NOT NULL,
    proposal_id TEXT,
    content_sha256 TEXT,
    detail TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (item_id, version)
  )`,
  "CREATE INDEX IF NOT EXISTS idx_knowledge_items_status ON knowledge_items(status, updated_at)",
  // The same table src/indexes.mjs creates: here it holds the carried proposals (key curation_carried).
  "CREATE TABLE IF NOT EXISTS aether_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL)"
]);
let ready = false;
export function resetKnowledgeSchemaCacheForTests() { ready = false; }
async function ensureSchema(db) {
  if (ready) return;
  for (const sql of KNOWLEDGE_SCHEMA_SQL) await db.prepare(sql).run();
  ready = true;
}

const nameOf = (id) => String(id).replace(/_/g, " ");
const slug = (s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
const itemIdOf = (...parts) => ("k-" + parts.map(slug).join("-")).slice(0, 42).replace(/-$/, "");
const pct = (x) => Math.round(x * 100);
/** Text never carries a number of 3+ digits (the price guard): rates are said in percent, counts stay in the evidence. */
const pctText = (p) => (p >= 100 ? "every one" : `${p}%`);

/** One-sided exact binomial tail P(X >= k) for X ~ Bin(n, p). */
export function binomialTail(k, n, p) {
  if (k <= 0) return 1;
  if (p <= 0) return k > 0 ? 0 : 1;
  if (p >= 1) return 1;
  let term = Math.pow(1 - p, n), sum = 0;
  for (let i = 0; i <= n; i++) {
    if (i >= k) sum += term;
    term = term * ((n - i) / (i + 1)) * (p / (1 - p));
  }
  return Math.min(1, sum);
}

export function baseItem({ item_id, kind, claim_type, agents, charts, situation, text, evidence, card_ids }) {
  return {
    schema: ITEM_SCHEMA, item_id, version: 1, kind, claim_type, label: "learned",
    audience: { agents, charts }, situation, text, evidence,
    provenance: { card_ids, canon_sha: CANON.content_sha256, canon_version: CANON.version, source: "aether" }
  };
}

/** Curator rule "role drift" (RFC §9.2): an agent keeps breaking one check in the rooms it speaks in. */
export function roleDriftCandidates(cards, { now = Date.now() } = {}) {
  const since = now - ROLE_DRIFT.window_days * 86_400_000;
  const recent = cards.filter((c) => Date.parse(c.bar_open) >= since);
  if (!recent.length) return [];
  const opens = recent.map((c) => Date.parse(c.bar_open));
  if ((Math.max(...opens) - Math.min(...opens)) / 86_400_000 < ROLE_DRIFT.min_span_days) return [];
  const rooms = new Map(), broke = new Map();
  for (const c of recent) {
    for (const a of c.agents || []) rooms.set(a.id, (rooms.get(a.id) || 0) + 1);
    const seen = new Set();
    for (const v of c.compliance || []) {
      const k = `${v.agent}|${v.check}`;
      if (seen.has(k) || !CHECK_PHRASE[v.check]) continue;
      seen.add(k);
      broke.set(k, [...(broke.get(k) || []), c.card_id]);
    }
  }
  const out = [];
  for (const [k, ids] of broke) {
    const [agent, check] = k.split("|");
    const n = rooms.get(agent) || 0;
    if (n < ROLE_DRIFT.min_rooms || ids.length < ROLE_DRIFT.min_rooms_with_break) continue;
    const rate = pct(ids.length / n);
    if (rate <= ROLE_DRIFT.min_rate_pct) continue;
    out.push(baseItem({
      item_id: itemIdOf("role", agent, check), kind: "role_reminder", claim_type: "role_reminder",
      agents: [agent, "moderator"].filter((x, i, a) => a.indexOf(x) === i), charts: [],
      situation: { check },
      text: `In the last ${ROLE_DRIFT.window_days} days the ${nameOf(agent)} agent ${CHECK_PHRASE[check]} in ${pctText(rate)} of the rooms it spoke in. Its role and the owner rules forbid this.`,
      evidence: { agent, check, window_days: ROLE_DRIFT.window_days, rooms_with_break: ids.length, rooms: n, rate_pct: rate },
      card_ids: ids.slice(-40)
    }));
  }
  return out.sort((a, b) => b.evidence.rate_pct - a.evidence.rate_pct);
}

/** Curator rule "agent pattern" (RFC §9.2): an agent's misses in one situation exceed its own baseline. */
export function cautionCandidates(cards, { now = Date.now() } = {}) {
  const since = now - CAUTION.window_days * 86_400_000;
  const recent = cards.filter((c) => Date.parse(c.bar_open) >= since);
  const all = new Map(), by = new Map();
  for (const c of recent) {
    for (const [subject, o] of Object.entries(c.outcomes || {})) {
      if (!subject.startsWith("agent:") || (o?.result !== "hit" && o?.result !== "miss")) continue;
      const agent = subject.slice(6);
      const miss = o.result === "miss" ? 1 : 0;
      const a = all.get(agent) || { n: 0, miss: 0 };
      all.set(agent, { n: a.n + 1, miss: a.miss + miss });
      const k = `${agent}|${c.chart}|${c.session}`;
      const s = by.get(k) || { n: 0, miss: 0, ids: [] };
      by.set(k, { n: s.n + 1, miss: s.miss + miss, ids: [...s.ids, c.card_id] });
    }
  }
  const out = [];
  for (const [k, s] of by) {
    const [agent, chart, session] = k.split("|");
    const base = all.get(agent);
    if (!base || s.n < CAUTION.min_decisive || !CHART_WORD[chart] || !SESSION_WORD[session]) continue;
    const others = { n: base.n - s.n, miss: base.miss - s.miss };
    if (others.n < CAUTION.min_decisive) continue;
    const p0 = Math.max(0.01, others.miss / others.n);
    if (s.miss / s.n <= p0) continue;
    const p = binomialTail(s.miss, s.n, p0);
    if (p >= CAUTION.alpha) continue;
    const pValue = Math.round(p * 1000) / 1000;
    out.push(baseItem({
      item_id: itemIdOf("caution", agent, chart, session), kind: "caution", claim_type: "measured_outcome",
      agents: [agent, "moderator"].filter((x, i, a) => a.indexOf(x) === i), charts: [chart],
      situation: { chart, session },
      text: `On the ${CHART_WORD[chart]} chart in the ${SESSION_WORD[session]} session, the ${nameOf(agent)} agent was wrong in ${pctText(pct(s.miss / s.n))} of its decisive calls over ${CAUTION.window_days} days, against ${pctText(pct(p0))} in its other situations.`,
      evidence: { agent, chart, session, window_days: CAUTION.window_days, decisive: s.n, wrong: s.miss, wrong_pct: pct(s.miss / s.n), baseline_wrong_pct: pct(p0), baseline_decisive: others.n, p_value: pValue },
      card_ids: s.ids.slice(-40)
    }));
  }
  return out.sort((a, b) => a.evidence.p_value - b.evidence.p_value);
}

/** Pure: the open stuck episodes of each tuning family in the hourly cards (a run of cards with it open). */
export function stuckEpisodes(cards, { now = Date.now() } = {}) {
  const since = now - ENGINE.window_days * 86_400_000;
  const hourly = cards.filter((c) => c.chart === "60" && Date.parse(c.bar_open) >= since).sort((a, b) => Date.parse(a.bar_open) - Date.parse(b.bar_open));
  const out = {};
  for (const family of Object.keys(TUNING_GRID)) {
    let episodes = 0, open = false, longest = 0;
    const ids = [];
    for (const c of hourly) {
      const hits = (c.stuck_open || []).filter((s) => String(s.field).startsWith(family + "."));
      if (hits.length) {
        if (!open) episodes += 1;
        open = true;
        ids.push(c.card_id);
        longest = Math.max(longest, ...hits.map((h) => Number(h.candles) || 0));
      } else open = false;
    }
    out[family] = { episodes, longest_candles: longest, card_ids: ids };
  }
  return out;
}

/** Calibrator rule "engine pattern" (RFC §9.2): recurring stuck episodes -> the next untested grid point. */
export function paramCandidates(cards, { now = Date.now(), proposed = new Set(), pendingFamilies = new Set() } = {}) {
  const episodes = stuckEpisodes(cards, { now });
  const out = [];
  for (const [family, grid] of Object.entries(TUNING_GRID)) {
    if (pendingFamilies.has(family)) continue; // one open proposal per family at a time
    const e = episodes[family];
    if (e.episodes < ENGINE.min_episodes || e.card_ids.length < ENGINE.min_cards) continue;
    const value = grid.values.find((v) => !grid.tested.includes(v) && !proposed.has(`${family}:${v}`));
    if (value === undefined) continue;
    out.push({
      ...baseItem({
        item_id: itemIdOf("param", family, grid.param, value), kind: "param_candidate", claim_type: "measured_outcome",
        agents: ["moderator"], charts: ["60"],
        situation: { family, stuck: "structure latch" },
        text: `The ${grid.name} structure stayed stuck in ${e.episodes} separate episodes over ${ENGINE.window_days} days, the longest for ${e.longest_candles} hourly candles. Test in shadow a latch that expires after ${value} hourly candles instead of ${grid.default}.`,
        evidence: { family, window_days: ENGINE.window_days, episodes: e.episodes, longest_candles: e.longest_candles, proposed_value: value, default_value: grid.default, tested_values: [...grid.tested] },
        card_ids: e.card_ids.slice(-40)
      }),
      params: { family, grid: `TUNING_GRID.${family}.${grid.param}`, values: { [grid.param]: value }, hypothesis: "fewer and shorter stuck structure episodes without a worse decisive accuracy", metric: METRIC }
    });
  }
  return out;
}

// ---------------------------------------------------------------- the shadow verdicts' feedback loop

/**
 * xauusd's shadow verdicts on Aether's proposals (the platform's knowledge.verdict write-back, PF3, live since
 * 2026-11-24): knowledge.status carries each proposal's `item_version` and `latest_verdict` ({ verdict, terminal,
 * reason, evidence, created_at } or null). Owner 2026-11-25: "harus dibuat jalurnya untuk feedback loop". These
 * verdicts end a test with the item not helping; `not_tested` with an `untestable.*` rule means xauusd cannot test it.
 */
export const NEGATIVE_TERMINAL_VERDICTS = Object.freeze(["not_better", "worse", "holdout_failed"]);
export const UNTESTABLE_RULE_PREFIX = "untestable.";

/**
 * Pure: whether xauusd's shadow arm cannot test an item of this audience (the owner's request of 2026-11-25 to close
 * the feedback loop, "harus dibuat jalurnya untuk feedback loop"; xauusd's not_tested rules untestable.moderator_only,
 * untestable.chart_4h_only and, soon, untestable.agent_inactive): an item for
 * the moderator only, an item for the four-hour chart (240) only, or an item for an Omega audience (the execution
 * agent, which xauusd's shadow knowledge arm does not run). Candidates encode both in `audience`:
 * `{ agents: [agent ids], charts: [chart ids "15" | "60" | "240" | "1D"] }` (baseItem). This is not a limit on
 * learning: it avoids proposals that cannot be tested.
 */
export function isUntestableShape(item) {
  const agents = Array.isArray(item?.audience?.agents) ? item.audience.agents.map(String) : [];
  const charts = Array.isArray(item?.audience?.charts) ? item.audience.charts.map(String) : [];
  if (agents.length && agents.every((a) => a === "moderator")) return true;
  if (charts.length && charts.every((c) => c === "240")) return true;
  return agents.some((a) => a === "omega" || a.startsWith("omega.") || a.startsWith("omega_") || a.startsWith("omega-"));
}

/** An item's audience as one key (agents and charts, each sorted): the "shape" xauusd's untestable rules are about. */
export function shapeKey(item) {
  const sorted = (x) => (Array.isArray(x) ? x.map(String).sort() : []);
  return JSON.stringify([sorted(item?.audience?.agents), sorted(item?.audience?.charts)]);
}

/**
 * Pure: the latest_verdict knowledge.status gives, as Aether records it (D1 knowledge_items.detail.latest_verdict):
 * the verdict, whether it is terminal, a bounded reason, and of the evidence only its `rule` token (no number of
 * xauusd's evidence is stored). null when there is no verdict, undefined when the value is malformed.
 */
export function recordedVerdict(v) {
  if (v === null) return null;
  if (!v || typeof v !== "object" || typeof v.verdict !== "string") return undefined;
  const rule = typeof v.evidence?.rule === "string" ? v.evidence.rule.slice(0, 80) : null;
  return {
    verdict: v.verdict.slice(0, 40), terminal: v.terminal === true,
    reason: typeof v.reason === "string" ? v.reason.slice(0, 300) : null,
    evidence: rule ? { rule } : null,
    created_at: typeof v.created_at === "string" ? v.created_at.slice(0, 40) : null
  };
}
/**
 * An untestable.agent_inactive verdict says the agent had no rows for a while, not that the shape can never be
 * tested, so it counts for 14 days only (the xauusd coordinator's review of #46): after that the curator may
 * propose for the agent again and xauusd tests it afresh. A verdict without a readable time counts as current.
 */
export const AGENT_INACTIVE_RULE = "untestable.agent_inactive";
export const AGENT_INACTIVE_SKIP_MS = 14 * 24 * 60 * 60 * 1000;
const untestableVerdict = (v, now = Date.now()) => {
  if (v?.verdict !== "not_tested" || !String(v?.evidence?.rule ?? "").startsWith(UNTESTABLE_RULE_PREFIX)) return false;
  const at = Date.parse(v?.created_at ?? "");
  return !(v.evidence.rule === AGENT_INACTIVE_RULE && Number.isFinite(at) && now - at > AGENT_INACTIVE_SKIP_MS);
};

/**
 * Pure: the index the curator screens its candidates with, from its recorded rows ({ item_id, version, item_json,
 * detail }): per item the verdict of its newest version that has one, the items and shapes xauusd called untestable.
 */
export function verdictIndex(rows, now = Date.now()) {
  const latest = new Map(), untestableItems = new Set(), untestableShapes = new Set();
  for (const r of rows || []) {
    let detail = null;
    try { detail = JSON.parse(r.detail); } catch { continue; }
    const v = detail && typeof detail === "object" ? detail.latest_verdict : null;
    if (!v || typeof v.verdict !== "string") continue;
    const version = Number(r.version) || 0;
    const prev = latest.get(r.item_id);
    if (!prev || version > prev.version) latest.set(r.item_id, { version, verdict: v });
    if (untestableVerdict(v, now)) {
      untestableItems.add(r.item_id);
      try { untestableShapes.add(shapeKey(JSON.parse(r.item_json))); } catch { /* the item id still counts */ }
    }
  }
  return { latest, untestableItems, untestableShapes };
}

/**
 * Pure: why the curator does not propose a candidate, by xauusd's verdicts: "untestable" (this item, or one of the
 * same shape, came back not_tested with an untestable.* rule), "already_failed" (the item's latest verdict is a
 * terminal not_better, worse or holdout_failed), or null. Aether has no notion of a revised version with fresh
 * evidence (a new version redraws the same rule over an overlapping window), so a failed item is not proposed again
 * in any version. A live, retired, collecting, inconclusive or other not_tested verdict, or none, changes nothing.
 * This is not a limit on learning: it avoids proposals that cannot be tested or that already failed.
 */
export function verdictSkip(candidate, index) {
  if (!index) return null;
  if (index.untestableItems.has(candidate.item_id) || index.untestableShapes.has(shapeKey(candidate))) return "untestable";
  const v = index.latest.get(candidate.item_id)?.verdict;
  if (v && v.terminal === true && NEGATIVE_TERMINAL_VERDICTS.includes(v.verdict)) return "already_failed";
  return null;
}

/** The curator's screen: untestable shapes and xauusd's verdicts (isUntestableShape, verdictSkip). */
export function curatorScreen(index) {
  return (candidate) => (isUntestableShape(candidate) ? "untestable" : verdictSkip(candidate, index));
}

async function loadVerdictIndex(db, agentId, now = Date.now()) {
  const rows = (await db.prepare("SELECT item_id, version, item_json, detail FROM knowledge_items WHERE agent_id = ? AND proposal_id IS NOT NULL AND detail IS NOT NULL").bind(agentId).all()).results || [];
  return verdictIndex(rows, now);
}

// ---------------------------------------------------------------- ledger, proposals and review status

async function loadCards(db, now, days) {
  const rows = (await db.prepare("SELECT card_json FROM decision_cards WHERE bar_open >= ? ORDER BY bar_open").bind(new Date(now - days * 86_400_000).toISOString()).all()).results || [];
  return rows.map((r) => { try { return JSON.parse(r.card_json); } catch { return null; } }).filter(Boolean);
}

async function syscall(env, agentId, capability, input) {
  if (typeof env.AGENTS?.syscall !== "function") return { outcome: "unavailable" };
  try { return await env.AGENTS.syscall(agentId, capability, input); }
  catch (e) { return { outcome: "failed", reason: String(e?.message ?? e).slice(0, 200) }; }
}

/** Whether an item id may be proposed now: never while one is open or approved; after a rejection, after the cooldown. */
async function mayPropose(db, itemId, now) {
  const last = await db.prepare("SELECT version, status, updated_at FROM knowledge_items WHERE item_id = ? ORDER BY version DESC LIMIT 1").bind(itemId).first();
  if (!last) return { ok: true, version: 1 };
  if (last.status === "pending" || last.status === "approved") return { ok: false };
  if ((last.status === "rejected" || last.status === "refused") && now - Date.parse(last.updated_at) < REJECTED_COOLDOWN_MS) return { ok: false };
  return { ok: true, version: Number(last.version) + 1 };
}

/**
 * How many more proposals the kernel accepts from `agentId` now. When both caps in KERNEL_PROPOSE_QUOTA are null
 * (the platform's uncapped learning mandate), returns Infinity with no client-side throttle.
 */
async function kernelRoom(db, agentId, now) {
  const caps = [];
  // Only proposals count (an owner note from src/corrections.mjs is stored, not proposed).
  if (KERNEL_PROPOSE_QUOTA.per_hour != null) {
    const hour = await db.prepare("SELECT COUNT(*) AS n FROM knowledge_items WHERE agent_id = ? AND proposal_id IS NOT NULL AND created_at >= ?").bind(agentId, new Date(now - 3_600_000).toISOString()).first();
    caps.push(KERNEL_PROPOSE_QUOTA.per_hour - (Number(hour?.n) || 0));
  }
  if (KERNEL_PROPOSE_QUOTA.per_day != null) {
    const day = await db.prepare("SELECT COUNT(*) AS n FROM knowledge_items WHERE agent_id = ? AND proposal_id IS NOT NULL AND created_at >= ?").bind(agentId, new Date(now).toISOString().slice(0, 10) + "T00:00:00.000Z").first();
    caps.push(KERNEL_PROPOSE_QUOTA.per_day - (Number(day?.n) || 0));
  }
  return caps.length ? Math.max(0, Math.min(...caps)) : Infinity;
}

/**
 * Proposes every candidate that may be proposed. None is held back by a limit of Aether's own: past the
 * kernel's quota a candidate is `carried` (proposed in a later hour; candidates are drawn again from the
 * cards each run, so carrying never loses one). `screen(candidate)` names why a candidate is not proposed
 * ("untestable" or "already_failed", counted as such; curatorScreen): not a limit on learning, it avoids proposals
 * that cannot be tested or that already failed.
 */
async function proposeAll(env, agentId, candidates, now, screen = () => null) {
  const db = env.AETHER_DB;
  const at = new Date(now).toISOString();
  const results = { proposed: 0, refused: 0, skipped: 0, carried: 0, untestable: 0, already_failed: 0, stopped: null };
  let room = await kernelRoom(db, agentId, now);
  for (const candidate of candidates) {
    const why = screen(candidate);
    if (why === "untestable" || why === "already_failed") { results[why] += 1; continue; }
    const gate = await mayPropose(db, candidate.item_id, now);
    if (!gate.ok) { results.skipped += 1; continue; }
    if (results.stopped || room <= 0) { results.carried += 1; continue; }
    const item = { ...candidate, version: gate.version };
    const r = await syscall(env, agentId, "knowledge.propose", { item });
    if (r?.outcome === "succeeded") {
      const p = r.result?.proposal || {};
      await db.prepare("INSERT INTO knowledge_items (item_id, version, kind, agent_id, item_json, status, proposal_id, content_sha256, detail, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'pending', ?, ?, NULL, ?, ?)")
        .bind(item.item_id, item.version, item.kind, agentId, JSON.stringify(item), p.proposal_id ?? null, p.content_sha256 ?? null, at, at).run();
      results.proposed += 1;
      room -= 1;
    } else if (r?.outcome === "failed" && /invalid_knowledge_item|knowledge_item_version_exists/.test(String(r.reason))) {
      // The kernel refused this content: kept so the same version is never sent again.
      await db.prepare("INSERT OR REPLACE INTO knowledge_items (item_id, version, kind, agent_id, item_json, status, proposal_id, content_sha256, detail, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'refused', NULL, NULL, ?, ?, ?)")
        .bind(item.item_id, item.version, item.kind, agentId, JSON.stringify(item), String(r.reason).slice(0, 300), at, at).run();
      results.refused += 1;
      room -= 1;
    } else {
      // A denial (kill switch, suspension, a quota Aether did not see) or a transport failure: final for this
      // run, no retry (AGENTS.md rule 6). The rest waits for the next daily curation, not the next hour.
      results.stopped = r?.outcome === "denied" ? `denied: ${String(r.reason ?? "").slice(0, 120)}` : (r?.outcome ?? "failed");
      results.carried += 1;
    }
  }
  return results;
}

/** Whether the last curation run left proposals for the next hour (the kernel's quota, not a denial). Never throws. */
export async function curationCarried(env) {
  const db = env.AETHER_DB;
  if (!db) return false;
  try {
    await ensureSchema(db);
    const row = await db.prepare("SELECT value FROM aether_meta WHERE key = 'curation_carried'").first();
    return Number(row?.value) > 0;
  } catch { return false; }
}

/**
 * Follows the review of every open proposal (knowledge.status, tier 0) and records the decisions, and (PF3, since
 * 2026-11-24) each proposal's latest shadow verdict from xauusd, in the same D1 record: knowledge_items.detail
 * holds { decided_by, reason, decided_at } once decided and `latest_verdict` (recordedVerdict) once xauusd sent one.
 * An expired text item is still shadow-tested (AUTO_SHADOW_KINDS), so its verdict is followed too. A verdict alone
 * changes neither the status nor updated_at (the rejection cooldown and the pack order stay as they were).
 */
export async function syncReviews(env, { now = Date.now() } = {}) {
  const db = env.AETHER_DB;
  if (!db) return { status: "unavailable" };
  await ensureSchema(db);
  const changed = { approved: 0, rejected: 0, expired: 0, verdicts: 0 };
  const at = new Date(now).toISOString();
  for (const agentId of [CURATOR, CALIBRATOR]) {
    const open = await db.prepare("SELECT COUNT(*) AS n FROM knowledge_items WHERE agent_id = ? AND proposal_id IS NOT NULL AND status IN ('pending', 'approved', 'expired')").bind(agentId).first();
    if (!Number(open?.n)) continue;
    const r = await syscall(env, agentId, "knowledge.status", {});
    if (r?.outcome !== "succeeded") continue;
    for (const p of r.result?.proposals || []) {
      if (!p?.proposal_id) continue;
      const decided = ["approved", "rejected", "expired"].includes(p.status);
      const verdict = Object.hasOwn(p, "latest_verdict") ? recordedVerdict(p.latest_verdict) : undefined;
      if (!decided && verdict === undefined) continue;
      const row = await db.prepare("SELECT status, detail FROM knowledge_items WHERE proposal_id = ? AND agent_id = ?").bind(p.proposal_id, agentId).first();
      if (!row) continue;
      let prev = {};
      try { const d = JSON.parse(row.detail); if (d && typeof d === "object" && !Array.isArray(d)) prev = d; } catch { /* no detail yet */ }
      const statusChanged = decided && row.status !== p.status;
      const next = { ...prev };
      if (statusChanged) Object.assign(next, { decided_by: p.decided_by ?? null, reason: p.reason ?? null, decided_at: p.decided_at ?? null });
      if (verdict !== undefined) next.latest_verdict = verdict;
      const verdictChanged = verdict !== undefined && JSON.stringify(prev.latest_verdict ?? null) !== JSON.stringify(verdict);
      if (!statusChanged && !verdictChanged) continue;
      if (statusChanged) {
        const res = await db.prepare("UPDATE knowledge_items SET status = ?, detail = ?, updated_at = ? WHERE proposal_id = ? AND status <> ?")
          .bind(p.status, JSON.stringify(next), at, p.proposal_id, p.status).run();
        if (Number(res?.meta?.changes)) changed[p.status] += 1;
      } else {
        await db.prepare("UPDATE knowledge_items SET detail = ? WHERE proposal_id = ?").bind(JSON.stringify(next), p.proposal_id).run();
      }
      if (verdictChanged) changed.verdicts += 1;
    }
  }
  return { status: "ok", ...changed };
}

/**
 * The curator's and the calibrator's trace of their daily run (owner 2026-11-14: "jangan pensiun aether calibrator
 * karena cara kerjanya memang idle sampai jadwalnya kerja", for every scheduled agent). The platform judges an
 * agent's idleness by what its kernel records (an action or a report); knowledge.status is a tier 0 read and is
 * not recorded, so a day without a candidate would leave no trace. One reports.publish per agent (info, counts
 * only) per daily run, candidate or not; never on the carry runs. Sent once: a denial is final, with no retry
 * (AGENTS.md rule 6).
 */
function runReport(who, { now, cards, candidates, results }) {
  const proposed = results.proposed, carried = results.carried;
  return {
    kind: "knowledge_audit", severity: "info",
    subject: candidates ? `${who} run: ${candidates} candidate${candidates === 1 ? "" : "s"}, ${proposed} proposed, ${carried} carried` : `${who} run: no candidate in ${cards} cards`,
    ai_status: "deterministic",
    body: { advisory: ADVISORY, run_at: new Date(now).toISOString(), cards, candidates, proposed, carried, skipped: results.skipped, refused: results.refused, untestable: results.untestable, already_failed: results.already_failed, stopped: results.stopped }
  };
}
async function publishCuratorRun(env, run) { return syscall(env, CURATOR, "reports.publish", runReport("Curator", run)); }
/** HAIC H3g (src/corrections.mjs): one page of the platform's corrections ledger, as the curator (tier 0). */
export async function readCorrectionsPage(env, input) { return syscall(env, CURATOR, "corrections.read", input); }
/** HAIC H3g: the curator's correction_conversion.v1 acknowledgements (a reports.publish, within its 4 an hour). */
export async function publishCorrectionConversions(env, report) { return syscall(env, CURATOR, "reports.publish", report); }
async function publishCalibratorRun(env, run) { return syscall(env, CALIBRATOR, "reports.publish", runReport("Calibrator", run)); }

/**
 * Daily at 02:52 UTC (`daily: true`), and in the next hours while proposals are carried: the curator's and the
 * calibrator's candidates, proposed for review. The daily run ends with the curator's and the calibrator's run reports.
 */
export async function runCuration(env, { now = Date.now(), daily = false } = {}) {
  const db = env.AETHER_DB;
  if (!db) return { status: "unavailable" };
  await ensureSchema(db);
  const cards = await loadCards(db, now, Math.max(ROLE_DRIFT.window_days, CAUTION.window_days, ENGINE.window_days));
  const curatorCandidates = [...roleDriftCandidates(cards, { now }), ...cautionCandidates(cards, { now })];
  // The Signal Ledger's execution report (owner 2026-11-12, src/execution.mjs): Omega's measured gaps per mode.
  try { curatorCandidates.push(...await executionCuratorCandidates(db, { now })); } catch { /* no report, no candidate */ }
  const proposedRows = (await db.prepare("SELECT item_json, status FROM knowledge_items WHERE kind = 'param_candidate'").all()).results || [];
  const proposed = new Set(), pendingFamilies = new Set(), proposedIds = new Set();
  for (const r of proposedRows) {
    try {
      const it = JSON.parse(r.item_json), p = it.params;
      proposedIds.add(it.item_id);
      if (p.family !== WEIGHTING_FAMILY) proposed.add(`${p.family}:${Object.values(p.values)[0]}`);
      if (r.status === "pending") pendingFamilies.add(p.family);
    } catch { /* a malformed row proposes nothing */ }
  }
  const calibratorCandidates = paramCandidates(cards, { now, proposed, pendingFamilies });
  // The H1 quorum weighting (owner decisions 2026-11-09): the best candidate of xauusd's latest replay
  // report, one open proposal at a time. Approval activates it in xauusd (src/weighting.mjs there).
  let weighting = null;
  try {
    const latest = await latestWeightingReport(db);
    const hourly = cards.filter((c) => c.chart === "60" && Date.parse(c.bar_open) >= now - 30 * 86_400_000).map((c) => c.card_id);
    weighting = weightingCandidate(latest?.report, { cardIds: hourly, pending: pendingFamilies.has(WEIGHTING_FAMILY), proposed: proposedIds, canon: CANON });
  } catch { weighting = null; }
  if (weighting) calibratorCandidates.unshift(weighting);
  // The feedback loop (owner 2026-11-25, "harus dibuat jalurnya untuk feedback loop"): the curator does not propose
  // what xauusd cannot shadow-test or what its shadow verdict already failed (curatorScreen). Not a limit on
  // learning: it avoids proposals that cannot be tested or that already failed; every other candidate goes on.
  let verdicts = null;
  try { verdicts = await loadVerdictIndex(db, CURATOR, now); } catch { verdicts = null; }
  const curator = await proposeAll(env, CURATOR, curatorCandidates, now, curatorScreen(verdicts));
  const calibrator = await proposeAll(env, CALIBRATOR, calibratorCandidates, now);
  // Carried past the kernel's quota: the next hour runs again. After a denial it waits for the next day (rule 6).
  const carried = [curator, calibrator].reduce((n, r) => n + (r.stopped ? 0 : r.carried), 0);
  await db.prepare("INSERT INTO aether_meta (key, value, updated_at) VALUES ('curation_carried', ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at")
    .bind(String(carried), new Date(now).toISOString()).run();
  const curatorReport = daily ? await publishCuratorRun(env, { now, cards: cards.length, candidates: curatorCandidates.length, results: curator }) : null;
  const calibratorReport = daily ? await publishCalibratorRun(env, { now, cards: cards.length, candidates: calibratorCandidates.length, results: calibrator }) : null;
  return { status: "ok", cards: cards.length, candidates: { curator: curatorCandidates.length, calibrator: calibratorCandidates.length }, curator, calibrator, ...(daily ? { curator_report: curatorReport?.outcome ?? null, calibrator_report: calibratorReport?.outcome ?? null } : {}) };
}

/** Text kinds xauusd can test in shadow by itself (its shadow knowledge arm). */
export const AUTO_SHADOW_KINDS = Object.freeze(["caution", "role_reminder"]);
/**
 * Autonomous shadow testing (owner 2026-11-13: "Apakah menyambungkan ini masih manual? Jika iya, buat agar
 * autonomous"): a text proposal no person has decided yet (pending, or expired without a decision) goes
 * into the pack for shadow testing too, marked review "auto". A rejection still removes it at once; a
 * parameter or weighting item still needs a person (an approved weighting item activates in xauusd).
 * Switch: KNOWLEDGE_AUTO_SHADOW = "on" (default) | "off" (approved items only, as before).
 */
export function autoShadowEnabled(env) { return String(env?.KNOWLEDGE_AUTO_SHADOW ?? "on").trim().toLowerCase() !== "off"; }
/**
 * HAIC H3g: the owner's Nexus corrections in the pack (src/corrections.mjs). Switch OWNER_CORRECTIONS_PACK = "on"
 * (default) | "off"; independent of KNOWLEDGE_AUTO_SHADOW, which governs undecided proposals only.
 */
export function ownerNotesInPack(env) { return String(env?.OWNER_CORRECTIONS_PACK ?? "on").trim().toLowerCase() !== "off"; }
/** xauusd refuses a pack of more than this many items (src/aether-pack.mjs MAX_ITEMS). */
export const PACK_MAX_ITEMS = 50;
/** An owner note leaves the pack after this long (xauusd's verdicts do not come back to Aether yet). */
export const OWNER_NOTE_PACK_DAYS = 30;

/** The learned pack (RFC §7.3): what xauusd may test in shadow. Never canon. */
export async function learnedPack(env) {
  const db = env.AETHER_DB;
  await ensureSchema(db);
  const auto = autoShadowEnabled(env);
  const kinds = AUTO_SHADOW_KINDS.map((k) => `'${k}'`).join(", ");
  const sql = auto
    ? `SELECT item_id, version, item_json, content_sha256, proposal_id, status, created_at, updated_at FROM knowledge_items WHERE status IN ('approved', 'owner') OR (status IN ('pending', 'expired') AND kind IN (${kinds})) ORDER BY item_id, version`
    : "SELECT item_id, version, item_json, content_sha256, proposal_id, status, created_at, updated_at FROM knowledge_items WHERE status IN ('approved', 'owner') ORDER BY item_id, version";
  const raw = (await db.prepare(sql).all()).results || [];
  // Owner notes (HAIC H3g): behind their own switch and within OWNER_NOTE_PACK_DAYS.
  const ownerFrom = new Date(Date.now() - OWNER_NOTE_PACK_DAYS * 86_400_000).toISOString();
  const parsed = (r) => { try { return JSON.parse(r.item_json); } catch { return null; } };
  const kept = raw.filter((r) => r.status !== "owner" || (ownerNotesInPack(env) && parsed(r)?.provenance?.source === "owner_correction" && String(r.updated_at ?? r.created_at ?? "") >= ownerFrom));
  // One version per item: the approved one, else the newest undecided one.
  const byId = new Map();
  for (const r of kept) {
    const prev = byId.get(r.item_id);
    if (!prev || (r.status === "approved" && prev.status !== "approved") || (r.status === prev.status && Number(r.version) > Number(prev.version)) || (prev.status !== "approved" && r.status !== "approved" && Number(r.version) > Number(prev.version))) byId.set(r.item_id, r);
  }
  // The whole pack never exceeds xauusd's PACK_MAX_ITEMS (it refuses a larger one): approved items first, then the
  // newest undecided proposals, then the newest owner notes; the pack itself stays in item order.
  const rank = (r) => (r.status === "approved" ? 0 : r.status === "owner" ? 2 : 1);
  const when = (r) => String((r.status === "owner" ? parsed(r)?.provenance?.recorded_at : null) ?? r.updated_at ?? r.created_at ?? "");
  const rows = [...byId.values()]
    .sort((a, b) => rank(a) - rank(b) || when(b).localeCompare(when(a)) || String(b.item_id).localeCompare(String(a.item_id)))
    .slice(0, PACK_MAX_ITEMS)
    .sort((a, b) => (String(a.item_id) < String(b.item_id) ? -1 : String(a.item_id) > String(b.item_id) ? 1 : Number(a.version) - Number(b.version)));
  const items = rows.map((r) => {
    const it = JSON.parse(r.item_json);
    // HAIC H3g: an owner correction keeps label "learned" (xauusd's pack reader refuses any other) and says so in origin.
    const owner = r.status === "owner" ? { origin: "owner_correction", weight: Number(it.weight) || 1, correction_id: it.correction_id } : {};
    return { item_id: it.item_id, version: it.version, kind: it.kind, label: "learned", audience: it.audience, situation: it.situation, text: it.text, params: it.params ?? null, content_sha256: r.content_sha256, proposal_id: r.proposal_id, review: r.status === "approved" ? "approved" : r.status === "owner" ? "owner" : "auto", ...owner };
  });
  const body = JSON.stringify(items);
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(body));
  const sha = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
  return { version: PACK_VERSION, sha256: sha, canon: { version: CANON.version, content_sha256: CANON.content_sha256 }, use: "shadow testing; xauusd promotes an item only on its own shadow verdict (better than active, Holm-adjusted, holdout no worse)", items };
}

/** Counts per status, for /status (on /health until 2026-12-02). */
export async function knowledgeCounts(db) {
  await ensureSchema(db);
  const rows = (await db.prepare("SELECT status, COUNT(*) AS n FROM knowledge_items GROUP BY status").all()).results || [];
  return Object.fromEntries(rows.map((r) => [r.status, Number(r.n) || 0]));
}

// ---------------------------------------------------------------- curation progress (read-only, for the console)

const round1 = (x) => Math.round(x * 10) / 10;

/**
 * Pure: how far each curator and calibrator rule is from its threshold, measured on the same cards
 * runCuration reads. `ready` is true exactly when the rule itself would draft that item today (the
 * rule functions decide, so the progress can never disagree with them). Nothing here proposes.
 */
export function curationProgress(cards, { now = Date.now() } = {}) {
  const day = 86_400_000;
  // Role drift: rooms each agent spoke in, and its most broken check, over the last 7 days.
  const rdRecent = cards.filter((c) => Date.parse(c.bar_open) >= now - ROLE_DRIFT.window_days * day);
  const opens = rdRecent.map((c) => Date.parse(c.bar_open));
  const span = opens.length ? round1((Math.max(...opens) - Math.min(...opens)) / day) : 0;
  const rooms = new Map(), broke = new Map();
  for (const c of rdRecent) {
    for (const a of c.agents || []) rooms.set(a.id, (rooms.get(a.id) || 0) + 1);
    const seen = new Set();
    for (const v of c.compliance || []) {
      const k = `${v.agent}|${v.check}`;
      if (seen.has(k) || !CHECK_PHRASE[v.check]) continue;
      seen.add(k);
      broke.set(k, (broke.get(k) || 0) + 1);
    }
  }
  const rdReady = new Set(roleDriftCandidates(cards, { now }).map((i) => `${i.evidence.agent}|${i.evidence.check}`));
  const rdAgents = [...rooms].map(([agent, n]) => {
    let check = null, withBreak = 0;
    for (const [k, b] of broke) { const [a, ch] = k.split("|"); if (a === agent && b > withBreak) { check = ch; withBreak = b; } }
    return { agent, rooms: n, check, rooms_with_break: withBreak, rate_pct: n ? pct(withBreak / n) : 0, ready: check !== null && rdReady.has(`${agent}|${check}`) };
  }).sort((a, b) => Number(b.ready) - Number(a.ready) || b.rooms_with_break - a.rooms_with_break || b.rooms - a.rooms);

  // Agent pattern (caution): decisive outcomes per agent, chart and session over the last 30 days.
  const caRecent = cards.filter((c) => Date.parse(c.bar_open) >= now - CAUTION.window_days * day);
  const all = new Map(), by = new Map();
  for (const c of caRecent) {
    for (const [subject, o] of Object.entries(c.outcomes || {})) {
      if (!subject.startsWith("agent:") || (o?.result !== "hit" && o?.result !== "miss")) continue;
      const agent = subject.slice(6), miss = o.result === "miss" ? 1 : 0;
      const a = all.get(agent) || { n: 0, miss: 0 };
      all.set(agent, { n: a.n + 1, miss: a.miss + miss });
      const k = `${agent}|${c.chart}|${c.session}`;
      const s = by.get(k) || { n: 0, miss: 0 };
      by.set(k, { n: s.n + 1, miss: s.miss + miss });
    }
  }
  const caReady = new Set(cautionCandidates(cards, { now }).map((i) => `${i.evidence.agent}|${i.evidence.chart}|${i.evidence.session}`));
  const situations = [...by].map(([k, s]) => {
    const [agent, chart, session] = k.split("|");
    const base = all.get(agent);
    const others = base.n - s.n;
    return { agent, chart, session, decisive: s.n, wrong_pct: pct(s.miss / s.n), baseline_decisive: others, baseline_wrong_pct: others > 0 ? pct((base.miss - s.miss) / others) : null, ready: caReady.has(k) };
  }).sort((a, b) => Number(b.ready) - Number(a.ready) || b.decisive - a.decisive);
  const decisive = [...all.values()].reduce((n, a) => n + a.n, 0);

  // Engine pattern: stuck structure episodes per tuning family in the hourly cards.
  const episodes = stuckEpisodes(cards, { now });
  const engine = Object.entries(TUNING_GRID).map(([family, grid]) => {
    const e = episodes[family];
    return { family, name: grid.name, episodes: e.episodes, cards: e.card_ids.length, longest_candles: e.longest_candles, next_value: grid.values.find((v) => !grid.tested.includes(v)) ?? null, ready: e.episodes >= ENGINE.min_episodes && e.card_ids.length >= ENGINE.min_cards };
  });

  return {
    version: "cryptophys.aether-curation-progress.v1",
    schedule_utc: "daily 02:52",
    cards: cards.length,
    role_drift: {
      window_days: ROLE_DRIFT.window_days, cards: rdRecent.length, span_days: span,
      need: { span_days: ROLE_DRIFT.min_span_days, rooms: ROLE_DRIFT.min_rooms, rooms_with_break: ROLE_DRIFT.min_rooms_with_break, rate_pct_above: ROLE_DRIFT.min_rate_pct },
      ready: rdAgents.filter((a) => a.ready).length, agents: rdAgents.slice(0, 16)
    },
    caution: {
      window_days: CAUTION.window_days, decisive_outcomes: decisive,
      need: { decisive: CAUTION.min_decisive, baseline_decisive: CAUTION.min_decisive, alpha: CAUTION.alpha },
      ready: situations.filter((s) => s.ready).length, situations: situations.slice(0, 16)
    },
    engine: {
      window_days: ENGINE.window_days,
      need: { episodes: ENGINE.min_episodes, cards: ENGINE.min_cards },
      ready: engine.filter((e) => e.ready).length, families: engine
    }
  };
}

/** The progress from D1 (the cards of the longest window). Never throws: null when unreadable. */
export async function curationProgressOf(db, { now = Date.now() } = {}) {
  try {
    return curationProgress(await loadCards(db, now, Math.max(ROLE_DRIFT.window_days, CAUTION.window_days, ENGINE.window_days)), { now });
  } catch { return null; }
}
