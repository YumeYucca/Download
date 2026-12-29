const API = "/api/downloads";
const OPENWRT_FEED = /^\/openwrt\/(stable|nightly)\/(?:(openwrt-24\.10-[A-Za-z0-9_-]+)\/)?([^/]+)$/;
const CATALOGS = "https://raw.githubusercontent.com/YumeYucca/Download/main/catalogs/";
const RELEASE = "https://github.com/YumeYucca/YumeBox/releases/download/";
const FEED_RELEASE = "https://github.com/YumeYucca/OpenWrt/releases/download/";
const PAGES = "https://yumeyucca.github.io/YumeBox";
const ALLOW = "GET, HEAD, OPTIONS";
const CORS = { "Access-Control-Allow-Origin": "*" };
const CACHE = "public, max-age=60";
const PLATFORMS = new Set(["android", "windows", "macos", "linux", "web", "openwrt"]);
const FILTERS = ["arch", "format", "firmware"];
const NAME = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,199}$/;

function response(body, status, headers) {
  return new Response(body, { status, headers: { ...CORS, ...headers } });
}

function failure(status, code, head, headers) {
  return response(head ? null : JSON.stringify({ error: code }), status, {
    "Cache-Control": "no-store", "Content-Type": "application/json", ...headers,
  });
}

function json(body, head) {
  return response(head ? null : JSON.stringify(body), 200, {
    "Content-Type": "application/json", "Cache-Control": CACHE,
  });
}

function feedName(name, code, quick) {
  if (/\.(?:apk|ipk)$/.test(name)) return name;
  if (name.endsWith(".adb")) return `OpenWrt-${name.replace(/^openwrt-/, "").slice(0, -4)}-${code}.adb`;
  return `OpenWrt-${quick ? "common-" : ""}${code}-${name}`;
}

function fileResponse(tag, file, output, head, feedCode, quick = false) {
  if (!file) return failure(404, "download_not_found", head);
  const { name, href, sha256 } = file;
  const filename = feedCode ? feedName(name, feedCode, quick) : name;
  const path = tag + "/" + encodeURIComponent(filename);
  // During migration cached feed catalogs can still point at the application release.
  const stableFeed = /^v\d+\.\d+\.\d+$/.test(tag) &&
    /^(Packages\.(gz|sig)|install\.sh|feed\.json|key-build\.pub|public-key\.pem|.+\.(adb|ipk)|(?:luci-app-)?yumebox-.*\.apk)$/.test(name);
  const dedicatedFeed = (feedCode && href === FEED_RELEASE + path) ||
    (stableFeed && href === FEED_RELEASE + "feed-" + path);
  if (!NAME.test(name) || (href !== RELEASE + path && !dedicatedFeed)) {
    return failure(502, "invalid_catalog_link", head);
  }
  if (output === "redirect") return response(null, 302, { Location: href, "Cache-Control": "no-store" });
  if (output === "tsv") {
    if (!/^[a-f0-9]{64}$/.test(sha256)) return failure(502, "invalid_catalog_checksum", head);
    return response(head ? null : `${name}\t${href}\t${sha256}\n`, 200, {
      "Content-Type": "text/plain; charset=utf-8", "Cache-Control": CACHE,
    });
  }
  return json(file, head);
}

export default {
  async fetch(request) {
    const url = new URL(request.url);
    const route = OPENWRT_FEED.exec(url.pathname);
    const opkg = route?.[2]?.replace("openwrt-24.10-", "openwrt-24.10/");
    const openwrtAsset = route?.[3] ?? null;
    const feed = /^\/(?:apt\/(?:dists|pool)|rpm\/(?:x86_64|aarch64))\/[A-Za-z0-9._+/-]+$/.test(url.pathname) ||
      url.pathname === "/yumebox-archive-key.asc";
    const head = request.method === "HEAD";
    if (url.pathname !== API && !feed && (openwrtAsset === null || !NAME.test(openwrtAsset))) {
      return failure(404, "not_found", head);
    }
    if (request.method === "OPTIONS") return response(null, 204, { "Access-Control-Allow-Methods": ALLOW });
    if (request.method !== "GET" && !head) return failure(405, "method_not_allowed", head, { Allow: ALLOW });
    if (feed) return response(null, 302, { Location: PAGES + url.pathname, "Cache-Control": "no-store" });

    const query = url.searchParams;
    const channel = route?.[1] ?? query.get("channel") ?? "stable";
    const nightly = channel === "nightly" || channel === "ci";
    const platform = openwrtAsset ? null : query.get("platform");
    const filters = openwrtAsset ? [] : FILTERS.filter(key => query.has(key));
    const asset = openwrtAsset ?? query.get("asset");
    const output = openwrtAsset ? "redirect" : query.get("output") ?? "json";
    if ((!nightly && channel !== "stable" && channel !== "release") ||
        query.has("tag") ||
        (platform !== null && !PLATFORMS.has(platform)) ||
        filters.some(key => !NAME.test(query.get(key))) ||
        (asset !== null && (!NAME.test(asset) || platform || filters.length)) ||
        (output !== "json" && (output !== "redirect" && output !== "tsv" || !platform && !asset))) {
      return failure(400, "invalid_download_query", head);
    }

    // A single catalog switches the signed quick and full indexes atomically.
    const nightlyFeed = nightly && (route || asset === "install.sh" || asset === "feed.json");
    const load = name => fetch(CATALOGS + `${name}.json?schema=2`, {
      redirect: "manual", signal: AbortSignal.timeout(5000),
      cf: { cacheTtlByStatus: { "200-299": 60, "400-599": 0 } },
    }).catch(error => {
      console.warn(`Download catalog fetch failed: ${name}`, error.message);
      return null;
    });
    let name = nightlyFeed ? "openwrt-nightly" : nightly ? "nightly" : "latest";
    let source = await load(name);
    // The first full Nightly publishes its catalog only after verifying all assets.
    if (name === "nightly" && source?.status === 404) {
      name = "pre-release";
      source = await load(name);
    }
    if (!source?.ok) {
      if (source && source.status !== 404) console.warn(`Download catalog returned HTTP ${source.status}: ${name}`);
      if (source?.status === 404 && nightlyFeed) return failure(404, "download_not_found", head);
      return failure(503, "catalog_not_published", head);
    }
    // Normalize cached catalogs from before the repository rename, including the full JSON response.
    const catalog = await source.json().catch(() => null);
    for (const file of [...(catalog?.packages?.openwrt ?? []), ...Object.values(catalog?.assets ?? {}),
      ...Object.values(catalog?.common?.assets ?? {})]) {
      if (typeof file?.href === "string") {
        file.href = file.href.replace(/^https:\/\/github\.com\/YumeYucca\/YumeBox-OpenWrt\/releases\/download\//, FEED_RELEASE);
      }
    }
    // Cached Nightly catalogs may still refer to the temporary archive mirror.
    if (nightly && !nightlyFeed && catalog?.tag === name) {
      for (const file of catalog.packages?.openwrt ?? []) {
        if (NAME.test(file.name) && file.name.startsWith("YumeBox-openwrt-") && file.name.endsWith(".tar.gz") &&
            file.href === `${FEED_RELEASE}nightly/${file.name}`) {
          file.href = `${RELEASE}${name}/${file.name}`;
        }
      }
    }
    const validTag = nightlyFeed ? ["nightly", "pre-release"].includes(catalog?.tag) :
      nightly ? catalog?.tag === name : /^v\d+\.\d+\.\d+$/.test(catalog?.tag);
    if (!catalog?.packages || !validTag) {
      return failure(502, "invalid_catalog", head);
    }
    if (!asset && !platform && !filters.length) return json(catalog, head);
    if (asset) {
      if (nightlyFeed && (!Number.isSafeInteger(catalog.code) || catalog.code < 1)) {
        return failure(502, "invalid_feed_catalog", head);
      }
      if (opkg && (!nightlyFeed || !catalog.targets?.includes(opkg) ||
          !/^(?:Packages\.(?:gz|sig)|.+\.ipk)$/.test(asset))) {
        return failure(404, "download_not_found", head);
      }
      const common = nightlyFeed && catalog.common;
      // Legacy flat opkg URLs have no architecture, so keep serving the full index.
      const quick = common && (opkg ? common.updated.includes(opkg) :
        !asset.startsWith("Packages.") && Object.hasOwn(common.assets, asset));
      const selected = quick ? common : catalog;
      if (quick && (!Number.isSafeInteger(common.code) || common.code <= catalog.code)) {
        return failure(502, "invalid_feed_catalog", head);
      }
      const entry = Object.hasOwn(selected.assets ?? {}, asset) ? selected.assets[asset] : null;
      return fileResponse(catalog.tag, entry && { ...entry, name: asset }, output, head,
        nightlyFeed ? selected.code : undefined, quick);
    }

    const packages = {};
    for (const [os, files] of Object.entries(catalog.packages)) {
      if (platform && os !== platform) continue;
      const matching = files.filter(file => filters.every(key => file[key] === query.get(key)));
      if (matching.length) packages[os] = matching;
    }
    if (output === "json") return json({ ...catalog, packages }, head);
    const matches = packages[platform] ?? [];
    if (matches.length > 1) return failure(409, "ambiguous_download", head);
    return fileResponse(catalog.tag, matches[0], output, head);
  },
};
