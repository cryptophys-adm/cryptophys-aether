// /health is liveness plus the deployed version with no D1 read (2026-12-02: the platform drift detector probes it
// under a timeout and its D1 queries timed out; the platform's desired_version needs version.tag). The counts it
// carried are served by /status.
import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { registerHooks } from "node:module";
import { CANON } from "../src/canon.generated.mjs";

const WORKERS_STUB = "data:text/javascript," + encodeURIComponent("export class WorkerEntrypoint { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }");
registerHooks({ resolve: (specifier, context, next) => (specifier === "cloudflare:workers" ? { url: WORKERS_STUB, shortCircuit: true } : next(specifier, context)) });
const worker = (await import("../src/index.mjs")).default;
const { deployedVersion } = await import("../src/index.mjs");

function d1() {
  const raw = new DatabaseSync(":memory:");
  const calls = [];
  return {
    calls,
    prepare(sql) {
      calls.push(sql);
      let params = [];
      const stmt = {
        bind(...a) { params = a.map((v) => (v === undefined ? null : v)); return stmt; },
        async run() { const r = raw.prepare(sql).run(...params); return { meta: { changes: Number(r.changes) } }; },
        async first() { return raw.prepare(sql).get(...params) ?? null; },
        async all() { return { results: raw.prepare(sql).all(...params) }; }
      };
      return stmt;
    }
  };
}
const get = async (env, path) => {
  const res = await worker.fetch(new Request(`https://aether.internal${path}`), env);
  return { status: res.status, body: await res.json() };
};

test("HS1. /health makes no D1 call and reports version.tag from the version_metadata binding", async () => {
  const touched = [];
  const db = { prepare(sql) { touched.push(sql); throw new Error("D1 must not be read by /health"); } };
  const env = { AETHER_DB: db, AETHER_PHASE: "A6", CF_VERSION_METADATA: { id: "0a1b2c3d-version", tag: "bb0cf7041ab3", timestamp: "2026-12-02T06:00:00Z" } };
  for (const path of ["/health", "/"]) {
    const { status, body } = await get(env, path);
    assert.equal(status, 200);
    assert.deepEqual(body, { service: "cryptophys-aether", status: "ok", phase: "A6", canon: { version: CANON.version, content_sha256: CANON.content_sha256 }, version: { id: "0a1b2c3d-version", tag: "bb0cf7041ab3" } });
  }
  assert.deepEqual(touched, [], "no D1 statement prepared");
  // The platform drift detector reads status "ok" and a 7 to 40 lowercase hex version.tag.
  const { body } = await get(env, "/health");
  assert.match(body.version.tag, /^[0-9a-f]{7,40}$/);
});

test("HS2. /health without the binding (or an untagged version) reports null fields, still ok", async () => {
  assert.deepEqual((await get({}, "/health")).body.version, { id: null, tag: null });
  assert.deepEqual(deployedVersion({ CF_VERSION_METADATA: { id: "v1" } }), { id: "v1", tag: null });
  assert.deepEqual(deployedVersion({ CF_VERSION_METADATA: { id: "", tag: "" } }), { id: null, tag: null });
  assert.equal((await get({}, "/health")).body.status, "ok");
});

test("HS3. /status serves the counts /health carried (cards, indexes, ai, knowledge, weighting) and the version", async () => {
  const db = d1();
  const env = { AETHER_DB: db, AETHER_PHASE: "A6", CF_VERSION_METADATA: { id: "v1", tag: "bb0cf7041ab3" } };
  const { status, body } = await get(env, "/status");
  assert.equal(status, 200);
  for (const k of ["cards", "indexes", "ai", "knowledge", "weighting"]) assert.ok(Object.hasOwn(body, k), `/status carries ${k}`);
  assert.equal(body.ai.daily_limit, null, "metered, never limited");
  assert.deepEqual(body.version, { id: "v1", tag: "bb0cf7041ab3" });
  assert.equal(body.status, "ok");
  assert.ok(db.calls.length > 0, "/status reads D1");
  // Without D1 the counts are null, never an error page.
  const bare = await get({}, "/status");
  assert.equal(bare.status, 200);
  assert.equal(bare.body.cards, null);
});

test("HS4. the 404 lists /status; /health stays read-only", async () => {
  const { status, body } = await get({}, "/nope");
  assert.equal(status, 404);
  assert.ok(body.endpoints.includes("GET /status"));
  const res = await worker.fetch(new Request("https://aether.internal/health", { method: "POST" }), {});
  assert.equal(res.status, 405);
});

test("HS5. the DNA's deploy_commit and /health's version.tag come from the same binding and agree", async () => {
  const { OrganismDna } = await import("../src/index.mjs");
  const env = { CF_VERSION_METADATA: { id: "v1", tag: "e2a983f7511b" } };
  const health = (await get(env, "/health")).body;
  const dna = await new OrganismDna({}, env).dna();
  assert.equal(dna.organs.find((o) => o.service === "cryptophys-aether").deploy_commit, health.version.tag);
});
