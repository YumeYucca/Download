import assert from "node:assert/strict";
import { test } from "node:test";
import worker from "../src/index.mjs";

const ORIGIN = "https://update.yumebox.yumeyuka.moe";
const RELEASE = "https://github.com/YumeYucca/YumeBox/releases/download";
const HASH = "1".repeat(64);
function catalog(tag) {
  const stamp = tag === "nightly" ? "261228.9230" : tag;
  const apk = `YumeBox-android-arm64-${stamp}.apk`;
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
  ["/latest.json", catalog("v2.3.4")], ["/nightly.json", catalog("nightly")],
]);
function useCatalog(t) {
  return t.mock.method(globalThis, "fetch", async url => {
    const source = new URL(url);
    assert.equal(source.origin, "https://raw.githubusercontent.com");
    const entry = catalogs.get(source.pathname.slice(source.pathname.lastIndexOf("/")));
    return entry ? Response.json(entry) : new Response(null, { status: 404 });
  });
}
const request = (path, method = "GET") => worker.fetch(new Request(ORIGIN + path, { method }));
const query = (search = "") => request(`/api/downloads${search}`);

test("only the latest stable and Nightly catalogs are served", async t => {
  const mock = useCatalog(t);
  for (const search of ["?tag=v1.2.3", "?channel=stable&tag=v2.3.4", "?channel=nightly&tag=v1.2.3"]) {
    assert.equal((await query(search)).status, 400);
  }
  assert.equal(mock.mock.callCount(), 0);
  for (const [search, name] of [["", "latest"], ["?channel=stable", "latest"], ["?channel=release", "latest"],
    ["?channel=nightly", "nightly"], ["?channel=ci", "nightly"]]) {
    const res = await query(search);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("Access-Control-Allow-Origin"), "*");
    assert.deepEqual(await res.json(), catalogs.get(`/${name}.json`));
  }
});

test("only a missing Nightly catalog falls back to the previous tag", async t => {
  const mock = useCatalog(t);
  const url = "?channel=nightly&asset=latest.json&output=redirect";
  mock.mock.mockImplementationOnce(async () => new Response(null, { status: 404 }));
  mock.mock.mockImplementationOnce(async () => Response.json(catalog("pre-release")), 1);
  assert.equal((await query(url)).headers.get("Location"), `${RELEASE}/pre-release/latest.json`);
  assert.match(mock.mock.calls[1].arguments[0], /\/pre-release\.json\?/);
  mock.mock.mockImplementationOnce(async () => new Response(null, { status: 503 }));
  assert.equal((await query(url)).status, 503);
  mock.mock.mockImplementationOnce(async () => Response.json(catalog("pre-release")));
  assert.equal((await query(url)).status, 502);
  assert.equal((await query(url)).headers.get("Location"), `${RELEASE}/nightly/latest.json`);
});

test("a mismatched channel never serves the other channel's inventory", async t => {
  const mock = useCatalog(t);
  mock.mock.mockImplementationOnce(async () => Response.json(catalog("nightly")));
  assert.equal((await query("?channel=stable")).status, 502);
  mock.mock.mockImplementationOnce(async () => Response.json(catalog("v2.3.4")));
  assert.equal((await query("?channel=nightly&platform=android&output=redirect")).status, 502);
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
  const update = await request("/api/downloads?channel=nightly&asset=latest.json&output=redirect", "HEAD");
  assert.equal(update.status, 302);
  assert.equal(update.headers.get("Location"), `${RELEASE}/nightly/latest.json`);
  const signedFeed = await request("/openwrt/stable/Packages.gz");
  assert.equal(signedFeed.headers.get("Location"), `${RELEASE}/v2.3.4/Packages.gz`);
  assert.equal((await request("/openwrt/stable/no-such-file.sig")).status, 404);
});

test("the full Nightly feed stays separate from quick builds and stable", async t => {
  const mock = useCatalog(t);
  const files = {
    "install.sh": "OpenWrt-45-install.sh",
    "feed.json": "OpenWrt-45-feed.json",
    "Packages.gz": "OpenWrt-45-Packages.gz",
    "openwrt-25.12-x86_64.adb": "OpenWrt-25.12-x86_64-45.adb",
    "SNAPSHOT-x86_64.adb": "OpenWrt-SNAPSHOT-x86_64-45.adb",
    "yumebox_1.1.0-r45_all.ipk": "yumebox_1.1.0-r45_all.ipk",
    "yumebox-1.1.0-r45-openwrt-25.12-noarch.apk": "yumebox-1.1.0-r45-openwrt-25.12-noarch.apk",
  };
  const assets = Object.fromEntries(Object.entries(files).map(([name, filename]) => [name, {
    href: `${RELEASE}/nightly/${filename}`, sha256: HASH,
  }]));
  const snapshot = { tag: "nightly", code: 45, packages: {}, assets };
  catalogs.set("/openwrt-nightly.json", snapshot);
  t.after(() => catalogs.delete("/openwrt-nightly.json"));
  for (const name of Object.keys(files)) {
    const r = await request(`/openwrt/nightly/${name}?channel=stable`);
    assert.equal(r.status, 302);
    assert.equal(r.headers.get("Location"), assets[name].href);
  }
  const installer = await query("?channel=nightly&asset=install.sh&output=tsv");
  assert.equal(await installer.text(), `install.sh\t${assets["install.sh"].href}\t${HASH}\n`);
  assert.equal((await request("/openwrt/nightly/latest.json")).status, 404);
  assert.equal((await request("/openwrt/stable/Packages.gz?channel=nightly")).headers.get("Location"),
    `${RELEASE}/v2.3.4/Packages.gz`);
  for (const invalid of [{ ...snapshot, code: 46 }, { ...snapshot, tag: "v2.3.4" }]) {
    mock.mock.mockImplementationOnce(async () => Response.json(invalid));
    assert.equal((await request("/openwrt/nightly/Packages.gz")).status, 502);
  }
});

test("only signed Nightly feed routes accept the dedicated repository", async t => {
  const mock = useCatalog(t);
  const root = "https://github.com/YumeYucca/OpenWrt/releases/download/nightly/";
  const href = root + "OpenWrt-45-Packages.gz";
  const feed = { tag: "nightly", code: 45, packages: {}, assets: { "Packages.gz": { href, sha256: HASH } } };
  const route = "/openwrt/nightly/Packages.gz";
  mock.mock.mockImplementationOnce(async () => Response.json(feed));
  assert.equal((await request(route)).headers.get("Location"), href);
  feed.assets["Packages.gz"].href = root + "OpenWrt-46-Packages.gz";
  mock.mock.mockImplementationOnce(async () => Response.json(feed));
  assert.equal((await request(route)).status, 502);
  const app = catalog("nightly");
  app.assets["latest.json"].href = root + "latest.json";
  mock.mock.mockImplementationOnce(async () => Response.json(app));
  assert.equal((await query("?channel=nightly&asset=latest.json&output=redirect")).status, 502);
});

test("cached OpenWrt bundles resolve to the main release while feeds stay separate", async t => {
  const mock = useCatalog(t);
  const name = "YumeBox-openwrt-25.12-x86_64-v1.1.0-261228.9230.tar.gz";
  const href = `https://github.com/YumeYucca/OpenWrt/releases/download/nightly/${name}`;
  const live = catalog("nightly");
  Object.assign(live.packages.openwrt[1], { name, href });
  const queryString = "?channel=nightly&platform=openwrt&firmware=25.12&arch=x86_64&output=redirect";
  mock.mock.mockImplementationOnce(async () => Response.json(live));
  assert.equal((await query(queryString)).headers.get("Location"), `${RELEASE}/nightly/${name}`);
  live.packages.openwrt[1].href = href.replace("/nightly/", "/pre-release/");
  mock.mock.mockImplementationOnce(async () => Response.json(live));
  assert.equal((await query(queryString)).status, 502);
});

test("Nightly routes common and extended opkg and apk targets independently", async t => {
  useCatalog(t);
  const asset = name => ({ href: `${RELEASE}/nightly/${name}`, sha256: HASH });
  const prefix = "/openwrt/nightly/";
  const full = { tag: "nightly", code: 40, packages: {}, targets: ["openwrt-24.10/x86_64", "openwrt-24.10/mips_24kc"],
    assets: { "Packages.gz": asset("OpenWrt-40-Packages.gz"), "openwrt-25.12-mips_24kc.adb": asset("OpenWrt-25.12-mips_24kc-40.adb"),
      "old.apk": asset("old.apk") } };
  catalogs.set("/openwrt-nightly.json", full);
  t.after(() => catalogs.delete("/openwrt-nightly.json"));
  async function expectFile(path, filename) {
    const result = await request(prefix + path);
    assert.equal(result.headers.get("Location"), `${RELEASE}/nightly/${filename}`);
  }
  await expectFile("openwrt-24.10-x86_64/Packages.gz", "OpenWrt-40-Packages.gz");
  full.common = { code: 44, updated: ["openwrt-24.10/x86_64", "openwrt-25.12/x86_64"],
    assets: { "Packages.gz": asset("OpenWrt-common-44-Packages.gz"), "new.ipk": asset("new.ipk"),
      "openwrt-25.12-x86_64.adb": asset("OpenWrt-25.12-x86_64-44.adb"), "new.apk": asset("new.apk") } };
  await expectFile("openwrt-24.10-x86_64/Packages.gz", "OpenWrt-common-44-Packages.gz");
  await expectFile("openwrt-24.10-x86_64/new.ipk", "new.ipk");
  await expectFile("Packages.gz", "OpenWrt-40-Packages.gz");
  await expectFile("openwrt-24.10-mips_24kc/Packages.gz", "OpenWrt-40-Packages.gz");
  await expectFile("openwrt-25.12-x86_64.adb", "OpenWrt-25.12-x86_64-44.adb");
  await expectFile("openwrt-25.12-mips_24kc.adb", "OpenWrt-25.12-mips_24kc-40.adb");
  await expectFile("old.apk", "old.apk");
  await expectFile("new.apk", "new.apk");
  assert.equal((await request(prefix + "openwrt-24.10-unknown/Packages.gz")).status, 404);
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
  mock.mock.mockImplementationOnce(async () => new Response(null, { status: 404 }));
  const absent = await query("?channel=ci");
  assert.equal(absent.status, 503);
  assert.equal(absent.headers.get("Cache-Control"), "no-store");
  const malicious = catalog("v2.3.4");
  malicious.assets["latest.json"].href = "https://example.net/other.json";
  mock.mock.mockImplementationOnce(async () => Response.json(malicious));
  assert.equal((await request("/api/downloads?asset=latest.json&output=redirect")).status, 502);
  assert.equal((await request("/api/downloads", "POST")).status, 405);
  assert.equal((await request("/api/downloads", "OPTIONS")).status, 204);
});

test("the old Android manifest and APK paths are no longer served", async () => {
  for (const channel of ["stable", "nightly"]) {
    assert.equal((await request(`/releases/${channel}/latest.json`)).status, 404);
    assert.equal((await request(`/releases/${channel}/YumeBox-external.apk?v=6619-e62545d3`)).status, 404);
  }
});
