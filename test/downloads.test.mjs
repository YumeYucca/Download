import assert from "node:assert/strict";
import { test } from "node:test";
import worker from "../src/index.mjs";

const ENDPOINT = "https://downloads.example/api/downloads";
const catalogs = {
  "latest.json": { tag: "v2.3.4", packages: {} },
  "pre-release.json": { tag: "pre-release", packages: {} },
  "v1.2.3.json": { tag: "v1.2.3", packages: {} },
};

const CATALOGS = {
  async fetch(request) {
    const path = new URL(request.url).pathname.slice(1);
    const entry = catalogs[path];
    return entry ? Response.json(entry) : new Response(null, { status: 404 });
  },
};

const query = (search = "", init, binding = CATALOGS) =>
  worker.fetch(new Request(ENDPOINT + search, init), { CATALOGS: binding });

test("serves current stable, Nightly, and historical stable catalogs without rewriting them", async () => {
  for (const [search, name] of [["", "latest.json"], ["?channel=stable", "latest.json"],
    ["?channel=nightly", "pre-release.json"], ["?tag=v1.2.3", "v1.2.3.json"]]) {
    const res = await query(search);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("Access-Control-Allow-Origin"), "*");
    assert.deepEqual(await res.json(), catalogs[name]);
  }
});

test("rejects invalid queries and distinguishes unknown versions from unpublished channels", async () => {
  assert.equal((await query("?channel=unknown")).status, 400);
  assert.equal((await query("?channel=nightly&tag=v1.2.3")).status, 400);
  assert.equal((await query("?tag=..%2F1.2.3")).status, 400);
  assert.equal((await query("?tag=v0.0.0")).status, 404);
  const absent = await query("?channel=nightly", undefined, { fetch: async () => new Response(null, { status: 404 }) });
  assert.equal(absent.status, 503);
  assert.equal(absent.headers.get("Cache-Control"), "no-store");
});

test("supports cross-origin requests without accepting writes", async () => {
  const preflight = await query("", { method: "OPTIONS" });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get("Access-Control-Allow-Origin"), "*");
  const post = await query("", { method: "POST" });
  assert.equal(post.status, 405);
  assert.equal(post.headers.get("Allow"), "GET, OPTIONS");
});
