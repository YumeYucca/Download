import assert from "node:assert/strict";
import { test } from "node:test";
import worker from "../src/index.mjs";

const ORIGIN = "https://update.yumebox.yumeyuka.moe";
const RELEASE = "https://github.com/YumeYucca/YumeBox/releases/download";
const HASH = "1".repeat(64);
const apk = "YumeBox-android-v2.3.4.apk";

function catalog(tag) {
  const asset = name => ({ href: `${RELEASE}/${tag}/${name}`, size: 20, sha256: HASH });
  const file = (name, arch, format, firmware) => ({ name, arch, format, ...(firmware && { firmware }), ...asset(name) });
  return {
    tag, checksums: true,
    assets: { "latest.json": asset("latest.json"), "Packages.gz": asset("Packages.gz") },
    packages: {
      android: [file(apk, "arm64", "apk")],
      linux: [file("x64.deb", "amd64", "deb"), file("arm.deb", "arm64", "deb")],
      openwrt: [file("wrt-old.tar.gz", "x86_64", "tar.gz", "24.10"), file("wrt.tar.gz", "x86_64", "tar.gz", "25.12")],
    },
  };
}

const catalogs = new Map([
  ["/latest.json", catalog("v2.3.4")], ["/pre-release.json", catalog("pre-release")],
  ["/v1.2.3.json", catalog("v1.2.3")],
]);
function useCatalog(t) {
  return t.mock.method(globalThis, "fetch", async url => {
    const source = new URL(url);
    assert.equal(source.origin, "https://raw.githubusercontent.com");
    const entry = catalogs.get(source.pathname.slice(source.pathname.lastIndexOf("/")));
    return entry ? Response.json(entry) : new Response(null, { status: 404 });
  });
}
const request = (path, method = "GET", legacy) =>
  worker.fetch(new Request(ORIGIN + path, { method }), { LEGACY: legacy });
const query = (search = "") => request(`/api/downloads${search}`);

test("stable, release, CI, nightly and exact tag use the synchronized snapshots", async t => {
  useCatalog(t);
  for (const [search, name] of [["", "latest"], ["?channel=release", "latest"], ["?channel=nightly", "pre-release"],
    ["?channel=ci", "pre-release"], ["?tag=v1.2.3", "v1.2.3"]]) {
    const res = await query(search);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("Access-Control-Allow-Origin"), "*");
    assert.deepEqual(await res.json(), catalogs.get(`/${name}.json`));
  }
});

test("selects a package by firmware, architecture and format and returns the original link and checksum", async t => {
  useCatalog(t);
  const selected = await query("?platform=openwrt&arch=x86_64&format=tar.gz&firmware=25.12&output=tsv");
  assert.equal(selected.status, 200);
  assert.equal(await selected.text(), `wrt.tar.gz\t${RELEASE}/v2.3.4/wrt.tar.gz\t${HASH}\n`);
  const filtered = await query("?platform=linux&arch=arm64");
  assert.deepEqual(Object.values((await filtered.json()).packages).flat().map(file => file.name), ["arm.deb"]);
  assert.equal((await query("?platform=linux&output=tsv")).status, 409);
  assert.equal((await query("?platform=linux&arch=i386&output=tsv")).status, 404);
});

test("installer and update clients can request named assets without using the GitHub Latest URL", async t => {
  useCatalog(t);
  const key = await query("?asset=Packages.gz&output=tsv");
  assert.equal(await key.text(), `Packages.gz\t${RELEASE}/v2.3.4/Packages.gz\t${HASH}\n`);
  const update = await request("/releases/nightly/latest.json", "HEAD");
  assert.equal(update.status, 302);
  assert.equal(update.headers.get("Location"), `${RELEASE}/pre-release/latest.json`);
  const signedFeed = await request("/releases/stable/Packages.gz");
  assert.equal(signedFeed.headers.get("Location"), `${RELEASE}/v2.3.4/Packages.gz`);
  assert.equal((await request("/releases/stable/YumeBox-external.apk?v=100-deadbeef")).status, 410);
  const apkLink = await request("/releases/stable/YumeBox-external.apk?v=100-11111111");
  assert.equal(apkLink.headers.get("Location"), `${RELEASE}/v2.3.4/${apk}`);
});

test("native Linux feed paths redirect only to the signed GitHub Pages repository", async () => {
  for (const path of ["/apt/dists/stable/InRelease", "/rpm/aarch64/repodata/repomd.xml", "/yumebox-archive-key.asc"]) {
    const feed = await request(path);
    assert.equal(feed.status, 302);
    assert.equal(feed.headers.get("Location"), `https://yumeyucca.github.io/YumeBox${path}`);
  }
  assert.equal((await request("/apt/untrusted/page")).status, 404);
});

test("rejects invalid selectors, unpublished data and arbitrary redirects", async t => {
  const mock = useCatalog(t);
  for (const search of ["?channel=unknown", "?channel=ci&tag=v1.2.3", "?tag=..%2F1.2.3", "?asset=latest.json&arch=arm64",
    "?platform=other", "?arch="]) assert.equal((await query(search)).status, 400);
  assert.equal((await query("?tag=v0.0.0")).status, 404);
  mock.mock.mockImplementationOnce(async () => new Response(null, { status: 404 }));
  const absent = await query("?channel=ci");
  assert.equal(absent.status, 503);
  assert.equal(absent.headers.get("Cache-Control"), "no-store");
  const malicious = catalog("v2.3.4");
  malicious.assets["latest.json"].href = "https://example.net/other.json";
  mock.mock.mockImplementationOnce(async () => Response.json(malicious));
  assert.equal((await request("/releases/stable/latest.json")).status, 502);
  assert.equal((await request("/api/downloads", "POST")).status, 405);
  assert.equal((await request("/api/downloads", "OPTIONS")).status, 204);
});

test("old stable manifests and cached APK links still serve exactly the legacy R2 object", async t => {
  const stable = catalog("v1.0.0");
  delete stable.assets["latest.json"];
  t.mock.method(globalThis, "fetch", async () => Response.json(stable));
  const path = "/releases/stable/YumeBox-external.apk";
  const version = "6619-e62545d3";
  const manifest = { packages: [{ downloadUrl: `${ORIGIN}${path}?v=${version}` }] };
  const object = (text, type) => ({
    body: text, size: Buffer.byteLength(text), json: async () => JSON.parse(text), httpEtag: '"etag"',
    writeHttpMetadata: headers => headers.set("Content-Type", type),
  });
  const bucket = { async get(key) {
    if (key === "releases/stable/latest.json") return object(JSON.stringify(manifest), "application/json");
    if (key === path.slice(1)) return object("old package", "application/vnd.android.package-archive");
    return null;
  } };
  assert.deepEqual(await (await request("/releases/stable/latest.json", "GET", bucket)).json(), manifest);
  assert.equal(await (await request(`${path}?v=${version}`, "GET", bucket)).text(), "old package");
  assert.equal((await request(`${path}?v=6618-deadbeef`, "GET", bucket)).status, 410);
});
