// MZ1 / AE2 follow-up: owner-requested constitutional amendment path for OWNER_RAISED_FACTS.
// Raises `amend_constitution` via consensus.propose and stops at `pending_owner`, auditing both steps.
import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { registerHooks } from "node:module";
import { CANON } from "../src/canon.generated.mjs";
import {
  OWNER_RAISED_FACTS,
  ownerSubCheck,
  ownerAmendmentProposal,
  requestOwnerAmendment,
  doctrineView,
  resetDoctrineSchemaCacheForTests
} from "../src/doctrine.mjs";

const WORKERS_STUB = "data:text/javascript," + encodeURIComponent("export class WorkerEntrypoint { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }");
registerHooks({ resolve: (specifier, context, next) => (specifier === "cloudflare:workers" ? { url: WORKERS_STUB, shortCircuit: true } : next(specifier, context)) });

function d1() {
  const raw = new DatabaseSync(":memory:");
  return {
    raw,
    prepare(sql) {
      let params = [];
      const stmt = {
        bind(...args) { params = args.map((v) => (v === undefined ? null : v)); return stmt; },
        async run() { const r = raw.prepare(sql).run(...params); return { meta: { changes: Number(r.changes) } }; },
        async first() { return raw.prepare(sql).get(...params) ?? null; },
        async all() { return { results: raw.prepare(sql).all(...params) }; }
      };
      return stmt;
    }
  };
}

const NOW = Date.parse("2026-12-15T04:10:00.000Z");

test("OA1. non-OWNER_RAISED_FACTS are rejected without calling the kernel", async () => {
  resetDoctrineSchemaCacheForTests();
  const db = d1();
  let calls = 0;
  const env = { AETHER_DB: db, OWNER_ACCESS_SUB: "sub-1", AGENTS: { syscall: async () => { calls++; return { outcome: "succeeded" }; } } };
  const built = ownerAmendmentProposal({ rules: CANON.doctrine.rules, fact: "mizan.de_weight_scalp", value: 0.03, actor: "owner@example.com", actorSub: "sub-1", session: "kc_x" });
  assert.deepEqual(built, { ok: false, error: "not_owner_raised_fact" });
  const res = await requestOwnerAmendment(env, { fact: "mizan.de_weight_scalp", value: 0.03, actor: "owner@example.com", actorSub: "sub-1" }, { now: NOW });
  assert.deepEqual(res, { ok: false, error: "not_owner_raised_fact" });
  assert.equal(calls, 0);
});

test("OA2. missing owner identity or wrong value format is refused", async () => {
  resetDoctrineSchemaCacheForTests();
  const db = d1();
  const env = { AETHER_DB: db, OWNER_ACCESS_SUB: "sub-1", AGENTS: { syscall: async () => { throw new Error("should not call"); } } };
  assert.equal(OWNER_RAISED_FACTS.includes("parity.mizan_before_parity"), true);
  assert.equal((await requestOwnerAmendment(env, { fact: "parity.mizan_before_parity", value: true, actor: "", actorSub: "sub-1" })).error, "owner_identity_required");
  assert.equal((await requestOwnerAmendment(env, { fact: "parity.mizan_before_parity", value: true, actor: "owner@example.com", actorSub: "" })).error, "owner_identity_required");
  assert.equal((await requestOwnerAmendment(env, { fact: "parity.mizan_before_parity", value: "true", actor: "owner@example.com", actorSub: "sub-1" })).error, "invalid_value");
});

test("OA3. value matching the doctrine in force returns already_in_force without a kernel call", async () => {
  resetDoctrineSchemaCacheForTests();
  const db = d1();
  let calls = 0;
  const env = { AETHER_DB: db, OWNER_ACCESS_SUB: "sub-1", AGENTS: { syscall: async () => { calls++; return { outcome: "succeeded" }; } } };
  const res = await requestOwnerAmendment(env, { fact: "parity.mizan_before_parity", value: false, actor: "owner@example.com", actorSub: "sub-1" }, { now: NOW });
  assert.equal(res.ok, true);
  assert.equal(res.status, "already_in_force");
  assert.equal(calls, 0);
});

test("OA4. valid owner request audits step 1 and proposes amend_constitution stopping at pending_owner", async () => {
  resetDoctrineSchemaCacheForTests();
  const db = d1();
  const calls = [];
  const proposalId = "cns_11111111-2222-3333-4444-555555555555";
  const env = {
    AETHER_DB: db,
    OWNER_ACCESS_SUB: "owner-sub-1",
    AGENTS: {
      syscall: async (agentId, capability, input) => {
        calls.push({ agentId, capability, input });
        if (capability === "consensus.propose") return { outcome: "succeeded", result: { proposal: { proposal_id: proposalId, status: "pending_owner" } } };
        if (capability === "reports.publish") return { outcome: "succeeded" };
        throw new Error(`unexpected capability ${capability}`);
      }
    }
  };

  const { KnowledgeIngress } = await import("../src/index.mjs");
  const ingress = new KnowledgeIngress({}, env);
  const res = await ingress.requestOwnerAmendment({ fact: "parity.mizan_before_parity", value: true, actor: "owner@example.com", actorSub: "owner-sub-1", reason: "Start Mizan witness parity run" });

  assert.equal(res.ok, true);
  assert.equal(res.rule, "parity_trust_only");
  assert.equal(res.action, "amend_constitution");
  assert.equal(res.status, "pending_owner");
  assert.equal(res.proposal_id, proposalId);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].capability, "consensus.propose");
  assert.equal(calls[0].input.action, "amend_constitution");
  assert.deepEqual(calls[0].input.params.values, { "parity.mizan_before_parity": true });
  assert.equal(calls[0].input.params.owner_requested, true);
  assert.equal(calls[1].capability, "reports.publish");

  const reqRow = db.raw.prepare("SELECT * FROM owner_amendment_requests WHERE request_id = ?").get(res.request_id);
  assert.equal(reqRow.status, "pending_owner");
  assert.equal(reqRow.proposal_id, proposalId);
  assert.equal(reqRow.actor_sub, "owner-sub-1");

  const propRow = db.raw.prepare("SELECT * FROM council_proposals WHERE proposal_id = ?").get(proposalId);
  assert.equal(propRow.rule_id, "parity_trust_only");
  assert.equal(propRow.action, "amend_constitution");
  assert.equal(propRow.status, "pending_owner");

  const view = await doctrineView(env);
  assert.equal(view.council.owner_requests.length, 1);
  assert.equal(view.council.owner_requests[0].actor_sub, undefined, "actor_sub stays internal");
});

test("OA5. duplicate request within 7 days is skipped; kernel denial is audited and final", async () => {
  resetDoctrineSchemaCacheForTests();
  const db = d1();
  const calls = [];
  const env = {
    AETHER_DB: db,
    OWNER_ACCESS_SUB: "sub-1",
    AGENTS: {
      syscall: async (_agentId, capability) => {
        calls.push(capability);
        if (capability === "consensus.propose") return { outcome: "denied", reason: "capability denied" };
        return { outcome: "succeeded" };
      }
    }
  };
  const r1 = await requestOwnerAmendment(env, { fact: "parity.mizan_before_parity", value: true, actor: "owner@example.com", actorSub: "sub-1" }, { now: NOW });
  assert.equal(r1.ok, false);
  assert.equal(r1.status, "denied");
  assert.deepEqual(calls, ["consensus.propose", "reports.publish"]);

  const r2 = await requestOwnerAmendment(env, { fact: "parity.mizan_before_parity", value: true, actor: "owner@example.com", actorSub: "sub-1" }, { now: NOW + 60_000 });
  assert.equal(r2.ok, true);
  assert.equal(r2.status, "skipped");
  assert.equal(calls.length, 2, "duplicate within 7-day cooldown makes no kernel call");
});

const tableRows = (db, table) => {
  try { return db.raw.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n; } catch { return 0; }
};

test("OA6. a forged owner sub is refused before any audit row, proposal or kernel call", async () => {
  resetDoctrineSchemaCacheForTests();
  const db = d1();
  const calls = [];
  const env = { AETHER_DB: db, OWNER_ACCESS_SUB: "the-owner-sub", AGENTS: { syscall: async (_a, cap) => { calls.push(cap); return { outcome: "succeeded" }; } } };
  for (const forged of ["x", "the-owner-su", "the-owner-sub-2", "THE-OWNER-SUB"]) {
    const res = await requestOwnerAmendment(env, { fact: "parity.mizan_before_parity", value: true, actor: "owner", actorSub: forged }, { now: NOW });
    assert.deepEqual(res, { ok: false, error: "not_owner" });
    assert.ok(!JSON.stringify(res).includes("the-owner-sub"), "the configured sub is never echoed");
  }
  assert.deepEqual(calls, []);
  assert.equal(tableRows(db, "owner_amendment_requests"), 0);
  assert.equal(tableRows(db, "council_proposals"), 0);

  // Through the RPC entrypoint too.
  const { KnowledgeIngress } = await import("../src/index.mjs");
  const res = await new KnowledgeIngress({}, env).requestOwnerAmendment({ fact: "parity.mizan_before_parity", value: true, actor: "owner", actorSub: "forged" });
  assert.deepEqual(res, { ok: false, error: "not_owner" });
  assert.deepEqual(calls, []);
});

test("OA7. an unset owner sub refuses everyone, nothing written", async () => {
  resetDoctrineSchemaCacheForTests();
  for (const unset of [undefined, "", "   "]) {
    const db = d1();
    const calls = [];
    const env = { AETHER_DB: db, ...(unset === undefined ? {} : { OWNER_ACCESS_SUB: unset }), AGENTS: { syscall: async (_a, cap) => { calls.push(cap); return { outcome: "succeeded" }; } } };
    const res = await requestOwnerAmendment(env, { fact: "parity.mizan_before_parity", value: true, actor: "owner", actorSub: "any-sub" }, { now: NOW });
    assert.deepEqual(res, { ok: false, error: "owner_sub_unset" });
    assert.deepEqual(calls, []);
    assert.equal(tableRows(db, "owner_amendment_requests"), 0);
    assert.equal(tableRows(db, "council_proposals"), 0);
  }
  assert.equal(ownerSubCheck({}, "a"), "owner_sub_unset");
  assert.equal(ownerSubCheck({ OWNER_ACCESS_SUB: "a" }, ""), "owner_identity_required");
  assert.equal(ownerSubCheck({ OWNER_ACCESS_SUB: "a" }, null), "owner_identity_required");
  assert.equal(ownerSubCheck({ OWNER_ACCESS_SUB: " a " }, "a"), "owner");
  assert.equal(ownerSubCheck({ OWNER_ACCESS_SUB: "ab" }, "a"), "not_owner");
});

test("OA8. the matching owner sub passes and proposes", async () => {
  resetDoctrineSchemaCacheForTests();
  const db = d1();
  const calls = [];
  const env = {
    AETHER_DB: db,
    OWNER_ACCESS_SUB: "the-owner-sub",
    AGENTS: { syscall: async (_a, cap) => { calls.push(cap); return cap === "consensus.propose" ? { outcome: "succeeded", result: { proposal: { proposal_id: "cns_a", status: "pending_owner" } } } : { outcome: "succeeded" }; } }
  };
  const res = await requestOwnerAmendment(env, { fact: "parity.mizan_before_parity", value: true, actor: "owner", actorSub: "the-owner-sub" }, { now: NOW });
  assert.equal(res.ok, true);
  assert.equal(res.status, "pending_owner");
  assert.deepEqual(calls, ["consensus.propose", "reports.publish"]);
  assert.equal(tableRows(db, "owner_amendment_requests"), 1);
});

test("OA9. a rejected or expired proposal does not block a new owner request; pending and denied still do", async () => {
  const propose = (status) => async (_a, cap) => (cap === "consensus.propose" ? { outcome: "succeeded", result: { proposal: { proposal_id: `cns_${status}_${Math.random().toString(36).slice(2, 8)}`, status } } } : { outcome: "succeeded" });
  for (const [first, reaskable] of [["rejected", true], ["expired", true], ["pending_owner", false]]) {
    resetDoctrineSchemaCacheForTests();
    const db = d1();
    const env = { AETHER_DB: db, OWNER_ACCESS_SUB: "sub-1", AGENTS: { syscall: propose("pending_owner") } };
    const r1 = await requestOwnerAmendment(env, { fact: "parity.mizan_before_parity", value: true, actor: "owner", actorSub: "sub-1" }, { now: NOW });
    assert.equal(r1.status, "pending_owner");
    // The platform's answer arrives later (the council's status refresh writes it on the row).
    db.raw.prepare("UPDATE council_proposals SET status = ? WHERE proposal_id = ?").run(first, r1.proposal_id);
    const r2 = await requestOwnerAmendment(env, { fact: "parity.mizan_before_parity", value: true, actor: "owner", actorSub: "sub-1" }, { now: NOW + 3_600_000 });
    if (reaskable) {
      assert.equal(r2.status, "pending_owner", `${first}: the owner can ask again`);
      assert.notEqual(r2.proposal_id, r1.proposal_id);
    } else {
      assert.equal(r2.status, "skipped", `${first}: still within the cooldown`);
    }
  }
  // A kernel denial is final: it keeps the cooldown (see OA5).
  resetDoctrineSchemaCacheForTests();
  const db = d1();
  let proposes = 0;
  const env = { AETHER_DB: db, OWNER_ACCESS_SUB: "sub-1", AGENTS: { syscall: async (_a, cap) => { if (cap === "consensus.propose") { proposes++; return { outcome: "denied", reason: "no" }; } return { outcome: "succeeded" }; } } };
  await requestOwnerAmendment(env, { fact: "parity.mizan_before_parity", value: true, actor: "owner", actorSub: "sub-1" }, { now: NOW });
  const again = await requestOwnerAmendment(env, { fact: "parity.mizan_before_parity", value: true, actor: "owner", actorSub: "sub-1" }, { now: NOW + 3_600_000 });
  assert.equal(again.status, "skipped");
  assert.equal(proposes, 1);
});
