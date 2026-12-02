// cryptophys-aether: the Knowledge Guardian cluster (RFC_AETHER_KNOWLEDGE_GUARDIAN, phases A2 to A6).
//   GET /health   liveness: status, the phase, the canon version and hash, and the deployed version { id, tag }.
//                 No D1 read (the platform drift detector probes it under a timeout).
//   GET /status   the counts /health carried until 2026-12-02: cards, indexes, AI usage, knowledge, weighting
//   GET /canon    the canon's version, file hashes and the doctrine (public reference)
//   GET /v1/overview  the AetherReader overview over HTTP, for the Cerebrum Console (Service Binding only)
//   RPC AetherReader (Service Bindings from the Nexus Worker and the xauusd AI Worker): overview, read-only,
//     for the Aether page at nexus.cryptophys.work/aether, and sync, the end-to-end sync checks (src/reader.mjs)
//   RPC OrganismDna (Service Binding EXT_ORGANISM_AETHER from the platform Forge, owner 2026-11-14): dna(),
//     Aether's DNA (organism.json, as committed) for the platform's organism census; read-only
//   RPC KnowledgeIngress (Service Binding from the xauusd AI Worker, phase A5): ingestCards, canonInfo,
//     learnedPack (phase A6: the items a person approved, and since 2026-11-13 the undecided text items, for
//     xauusd's shadow testing; xauusd activates one only on its own shadow verdict; a
//     weighting item activates the H1 quorum weighting in xauusd, owner decision 2026-11-09),
//     ingestWeightingReport (the H1 quorum replay, src/weighting.mjs), ingestExecutionReport (the Signal
//     Ledger's plan and Omega policy per trading mode, src/execution.mjs), ingestModelReport (xauusd's
//     self-trained baseline model, src/model.mjs), lensPolicy and ingestLensReport (the Positioning & Liquidity
//     analyst's knobs from the doctrine in force and its daily lens report, src/doctrine.mjs, src/lens.mjs)
//   cron :52 every hour (phase A4): canon sync into aether-canon (once per canon version), card
//   embedding into aether-market, the review status of open knowledge proposals; at 01:52 UTC the
//   guardian and auditor digest to the kernel; at 02:52 UTC the curator and calibrator propose (A6), and
//   in the next hours again while the kernel's hourly quota left proposals over; the curator and the calibrator
//   each report their daily run; at 03:52 UTC the Knowledge Council.
// No secret anywhere: callers reach the RPC only through a Service Binding in this account.
// Advisory only. Aether never writes to the xauusd repository or its data.
import { WorkerEntrypoint } from "cloudflare:workers";
import ORGANISM from "../organism.json" with { type: "json" };
import { CANON } from "./canon.generated.mjs";
import { ingestCards, cardCounts } from "./store.mjs";
import { syncCanon, embedPendingCards, indexStatus } from "./indexes.mjs";
import { runDigest } from "./guardian.mjs";
import { usageToday } from "./usage.mjs";
import { runCuration, curationCarried, syncReviews, learnedPack, knowledgeCounts } from "./knowledge.mjs";
import { runCorrections } from "./corrections.mjs";
import { storeWeightingReport, weightingReports } from "./weighting.mjs";
import { storeExecutionReport } from "./execution.mjs";
import { storeModelReport } from "./model.mjs";
import { aetherOverview, aetherSync, historyList } from "./reader.mjs";
import { storeFacts, syncAmendments, runCouncil, COUNCIL_HOUR_UTC, omegaPolicy, lensPolicy, requestOwnerAmendment } from "./doctrine.mjs";
import { storeLensReport } from "./lens.mjs";
import { recordResearchReport } from "./research-registry.mjs";

const json = (body, status = 200) => new Response(JSON.stringify(body, null, 2), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });
const canonInfo = () => ({ version: CANON.version, content_sha256: CANON.content_sha256, files: CANON.files, kb_version: CANON.indicator.kb_version, kb_content_sha256: CANON.indicator.kb_content_sha256 });

export class KnowledgeIngress extends WorkerEntrypoint {
  /** Decision cards (cryptophys.decision-card.v1), every card of the call (xauusd sends 50 a call). */
  async ingestCards(cards) { return ingestCards(this.env.AETHER_DB, cards); }
  async canonInfo() { return canonInfo(); }
  /** The approved learned pack (phase A6): for xauusd's shadow arm, and the weighting items it activates. */
  async learnedPack() { return learnedPack(this.env); }
  /** Omega's risk policy from the doctrine in force (B-12): pulled hourly by the xauusd Worker. */
  async omegaPolicy() { return omegaPolicy(this.env); }
  /** xauusd's H1 quorum weighting report (cryptophys.weighting-report.v1), hourly; the latest is kept. */
  async ingestWeightingReport(report) { return storeWeightingReport(this.env.AETHER_DB, report); }
  /** The doctrine facts (cryptophys.doctrine-facts.v1), hourly: the Nexus and Omega seats of the Knowledge Council. */
  async ingestDoctrineFacts(facts) { return storeFacts(this.env.AETHER_DB, facts); }
  // The Signal Ledger's execution report (owner 2026-11-12): R per mode and per trade, never a price.
  async ingestExecutionReport(report) { return storeExecutionReport(this.env.AETHER_DB, report); }
  // xauusd's self-trained baseline model (owner 2026-11-13): its scores and features, never a price.
  async ingestModelReport(report) { return storeModelReport(this.env.AETHER_DB, report); }
  // The Positioning & Liquidity analyst (xauusd, owner breakglass 2026-11-20): its knobs from the doctrine in force,
  // pulled hourly beside omegaPolicy, and its daily lens report (weights, scores, floors; never a price).
  async lensPolicy() { return lensPolicy(this.env); }
  async ingestLensReport(report) { return storeLensReport(this.env.AETHER_DB, report); }
  /** Owner-requested constitutional amendment for OWNER_RAISED_FACTS only; stops at pending_owner, both steps audited. */
  async requestOwnerAmendment(input) { return requestOwnerAmendment(this.env, input); }
  /** ADR-0021 validated research report (cryptophys.research-report.v1): append-only, never a price. */
  async ingestResearchReport(report) { return recordResearchReport(this.env.AETHER_DB, report); }
}

/**
 * Read-only view for the Aether page in Nexus (nexus.cryptophys.work/aether, owner 2026-11-09): the
 * canon, the cards and their ingest, the indexes, the AI usage, the knowledge proposals, the
 * guardian's compliance findings and the weighting reports per timeframe (src/reader.mjs). The callers
 * are the Nexus Worker (overview) and the xauusd AI Worker (sync), each over a Service Binding; nothing
 * here writes or carries a price.
 */
export class AetherReader extends WorkerEntrypoint {
  async overview() { return aetherOverview(this.env); }
  /** The end-to-end sync checks only (cheap): read by the xauusd AI Worker's health alerts every 15 minutes. */
  async sync() { return aetherSync(this.env); }
}

/**
 * Aether's DNA for the platform's organism census (owner 2026-11-14: "naikan batas kapabilitas aether"): the
 * platform Forge reads it over the Service Binding EXT_ORGANISM_AETHER and holds what it declares to Aether's
 * ceiling (cryptophys-cloud-platform organism.ts AETHER_CEILING). dna() returns organism.json exactly as
 * committed ({ schema: "aether-organism.v1", organs, ... }; the census ignores the other keys), bundled into
 * the Worker, as a copy, plus one runtime field (2026-12-02, desired_version option B): the organ's
 * `deploy_commit`, the tag this version was deployed with (CF_VERSION_METADATA, the same source as /health's
 * version.tag), only when it is 7 to 40 lowercase hex. Read-only: no other binding, no write, no AI.
 */
export class OrganismDna extends WorkerEntrypoint {
  async dna() { return dnaWithDeployCommit(ORGANISM, deployedVersion(this.env).tag); }
}

/** Pure: a copy of the DNA with `deploy_commit` on Aether's organ when `tag` is a commit sha (7 to 40 lowercase hex). */
export function dnaWithDeployCommit(dna, tag) {
  const out = structuredClone(dna);
  if (typeof tag === "string" && /^[0-9a-f]{7,40}$/.test(tag)) {
    for (const o of out.organs ?? []) if (o?.service === "cryptophys-aether") o.deploy_commit = tag;
  }
  return out;
}

/**
 * Pure: the deployed version from the version_metadata binding, { id, tag } (null fields without it). The tag is the
 * commit's 12-character sha deploy.yml sets; the platform drift detector reads version.tag as the observed version.
 */
export function deployedVersion(env) {
  const m = env?.CF_VERSION_METADATA;
  const id = typeof m?.id === "string" && m.id ? m.id : null;
  const tag = typeof m?.tag === "string" && m.tag ? m.tag : null;
  return { id, tag };
}

/** Pure: the /health body: liveness, the phase, the canon and the deployed version. Never reads D1. */
export function healthBody(env) {
  return { service: "cryptophys-aether", status: "ok", phase: env?.AETHER_PHASE ?? "A6", canon: { version: CANON.version, content_sha256: CANON.content_sha256 }, version: deployedVersion(env) };
}

/** The /status body: the counts /health carried until 2026-12-02 (cards, indexes, AI usage, knowledge, weighting). */
export async function statusBody(env) {
  let cards = null, indexes = null, ai = null, knowledge = null;
  try { cards = env.AETHER_DB ? await cardCounts(env.AETHER_DB) : null; } catch { cards = { error: "unavailable" }; }
  try { indexes = env.AETHER_DB ? await indexStatus(env) : null; } catch { indexes = { error: "unavailable" }; }
  // Metered, never limited (owner 2026-11-14): daily_limit is null, kept so readers of the old shape see "no limit".
  try { ai = env.AETHER_DB ? { used_today: await usageToday(env), daily_limit: null } : null; } catch { ai = { error: "unavailable" }; }
  try { knowledge = env.AETHER_DB ? await knowledgeCounts(env.AETHER_DB) : null; } catch { knowledge = { error: "unavailable" }; }
  let weighting = null;
  try {
    const all = env.AETHER_DB ? await weightingReports(env.AETHER_DB) : [];
    weighting = all.length ? Object.fromEntries(all.map((w) => [w.timeframe, { received_at: w.received_at, mode: w.report.mode ?? null, active: w.report.active?.id ?? null, rooms: w.report.rooms ?? 0, regimes: w.report.regimes ?? null, better: (Array.isArray(w.report?.candidates) ? w.report.candidates : []).filter((c) => String(c.verdict).startsWith("better_than_active")).map((c) => c.id), last_change: historyList(w.report?.history).filter((h) => h.kind === "activated" || h.kind === "rolled_back").at(-1) ?? null }])) : null;
  } catch { weighting = { error: "unavailable" }; }
  return { service: "cryptophys-aether", status: "ok", phase: env.AETHER_PHASE ?? "A6", canon: { version: CANON.version, content_sha256: CANON.content_sha256 }, version: deployedVersion(env), cards, indexes, ai, knowledge, weighting };
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method !== "GET" && request.method !== "HEAD") return json({ error: "read-only" }, 405);
    // Liveness and the deployed version only, with no D1 read (2026-12-02): the platform drift detector probes /health
    // under a timeout, and its five D1 queries made it time out under D1 latency. The counts moved to /status.
    if (url.pathname === "/" || url.pathname === "/health") return json(healthBody(env));
    if (url.pathname === "/status") return json(await statusBody(env));
    if (url.pathname === "/canon") return json({ ...canonInfo(), doctrine: CANON.doctrine.rules });
    // The same read-only overview as AetherReader.overview(), for the Cerebrum Console's Knowledge page
    // (owner 2026-11-10). workers_dev is off and there is no route, so only a Service Binding reaches it.
    if (url.pathname === "/v1/overview") return json(await aetherOverview(env));
    return json({ error: "not_found", endpoints: ["GET /health", "GET /status", "GET /canon", "GET /v1/overview", "RPC KnowledgeIngress", "RPC AetherReader", "RPC OrganismDna"] }, 404);
  },

  /**
   * Hourly at :52. Every step is non-fatal. No step is limited by an AI budget or a rate of Aether's own
   * (owner 2026-11-14: "learning tidak boleh dibatasi siapa pun, itu adalah mandat tertinggi"): work a run
   * cannot finish (embedding past its wall time, proposals past the kernel's hourly quota) is carried to
   * the next hour, never dropped.
   */
  async scheduled(controller, env, ctx) {
    const now = controller?.scheduledTime ?? Date.now();
    const step = async (name, fn) => { try { console.log("aether_" + name, JSON.stringify(await fn())); } catch (e) { console.error("aether_" + name + "_failed", String(e?.message ?? e).slice(0, 200)); } };
    ctx.waitUntil((async () => {
      await step("canon_sync", () => syncCanon(env, { now }));
      await step("embed_cards", () => embedPendingCards(env, { now }));
      await step("knowledge_reviews", () => syncReviews(env, { now }));
      // Owner 2026-11-11: the doctrine amendments Cerebrum executed, every hour; the council once a day.
      await step("doctrine_amendments", () => syncAmendments(env, { now }));
      // HAIC H3g: the owner's Nexus corrections from the platform's ledger, every hour (src/corrections.mjs).
      await step("corrections", () => runCorrections(env, { now }));
      if (new Date(now).getUTCHours() === 1) await step("digest", () => runDigest(env, { now }));
      if (new Date(now).getUTCHours() === 2) await step("curation", () => runCuration(env, { now, daily: true }));
      // Proposals the kernel's hourly quota left over are carried to the next hours (src/knowledge.mjs).
      else if (await curationCarried(env)) await step("curation_carry", () => runCuration(env, { now }));
      if (new Date(now).getUTCHours() === COUNCIL_HOUR_UTC) await step("knowledge_council", () => runCouncil(env, { now }));
    })());
  }
};
