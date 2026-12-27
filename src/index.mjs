const API = "/api/downloads";
const CATALOGS = "https://raw.githubusercontent.com/YumeYucca/download/main/catalogs/";
const RELEASE = "https://github.com/YumeYucca/YumeBox/releases/download/";
const PAGES = "https://yumeyucca.github.io/YumeBox";
const ALLOW = "GET, HEAD, OPTIONS";
const CORS = { "Access-Control-Allow-Origin": "*" };
const CACHE = "public, max-age=60";
const PLATFORMS = new Set(["android", "windows", "macos", "linux", "web", "openwrt"]);
const FILTERS = ["arch", "format", "firmware"];
const ALIASES = new Set(["YumeBox-android.apk", "YumeBox-external.apk"]);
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

function fileResponse(tag, file, output, head) {
  if (!file) return failure(404, "download_not_found", head);
  const { name, href, sha256 } = file;
  if (!NAME.test(name) || href !== RELEASE + tag + "/" + encodeURIComponent(name)) {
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

async function legacyObject(bucket, channel, name, version, head) {
  if (!bucket || (name !== "latest.json" && !ALIASES.has(name))) return null;
  const prefix = `releases/${channel}/`;
  if (name !== "latest.json" && version !== null) {
    const manifest = await bucket.get(prefix + "latest.json");
    if (!manifest) return null;
    const update = await manifest.json();
    if (!update.packages?.some(file => {
      const url = new URL(file.downloadUrl);
      return url.pathname === `/${prefix}${name}` && url.searchParams.get("v") === version;
    })) return null;
  }
  const object = await (head ? bucket.head(prefix + name) : bucket.get(prefix + name));
  if (!object) return null;
  const headers = new Headers(CORS);
  object.writeHttpMetadata(headers);
  headers.set("ETag", object.httpEtag);
  headers.set("Content-Length", String(object.size));
  headers.set("Cache-Control", CACHE);
  return new Response(head ? null : object.body, { headers });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const legacy = /^\/releases\/(stable|nightly)\/([A-Za-z0-9][A-Za-z0-9._+-]{0,199})$/.exec(url.pathname);
    const feed = /^\/(?:apt\/(?:dists|pool)|rpm\/(?:x86_64|aarch64))\/[A-Za-z0-9._+/-]+$/.test(url.pathname) ||
      url.pathname === "/yumebox-archive-key.asc";
    const head = request.method === "HEAD";
    if (url.pathname !== API && !legacy && !feed) return failure(404, "not_found", head);
    if (request.method === "OPTIONS") return response(null, 204, { "Access-Control-Allow-Methods": ALLOW });
    if (request.method !== "GET" && !head) return failure(405, "method_not_allowed", head, { Allow: ALLOW });
    if (feed) return response(null, 302, { Location: PAGES + url.pathname, "Cache-Control": "no-store" });

    const query = url.searchParams;
    const channel = legacy?.[1] ?? query.get("channel") ?? "stable";
    const nightly = channel === "nightly" || channel === "ci";
    const tag = legacy ? null : query.get("tag");
    const platform = legacy ? null : query.get("platform");
    const filters = legacy ? [] : FILTERS.filter(key => query.has(key));
    const asset = legacy?.[2] ?? query.get("asset");
    const output = legacy ? "redirect" : query.get("output") ?? "json";
    if ((!nightly && channel !== "stable" && channel !== "release") ||
        (tag !== null && (nightly || !/^v\d{1,15}\.\d{1,15}\.\d{1,15}$/.test(tag))) ||
        (platform !== null && !PLATFORMS.has(platform)) ||
        filters.some(key => !NAME.test(query.get(key))) ||
        (asset !== null && (!NAME.test(asset) || platform || filters.length)) ||
        (output !== "json" && (output !== "redirect" && output !== "tsv" || !platform && !asset))) {
      return failure(400, "invalid_download_query", head);
    }

    const name = tag ?? (nightly ? "pre-release" : "latest");
    const version = legacy ? query.get("v") : null;
    const readLegacy = () => legacyObject(env.LEGACY, channel, asset, version, head);
    const source = await fetch(CATALOGS + `${name}.json`, {
      redirect: "manual", signal: AbortSignal.timeout(5000),
      cf: { cacheTtlByStatus: { "200-299": 60, "400-599": 0 } },
    }).catch(error => {
      console.warn(`Download catalog fetch failed: ${name}`, error.message);
      return null;
    });
    if (!source?.ok) {
      if (source && source.status !== 404) console.warn(`Download catalog returned HTTP ${source.status}: ${name}`);
      if (legacy) {
        const old = await readLegacy();
        if (old) return old;
      }
      if (source?.status === 404 && tag) return failure(404, "release_not_found", head);
      return failure(503, "catalog_not_published", head);
    }
    if (!asset && !platform && !filters.length) {
      return response(head ? null : source.body, 200, { "Content-Type": "application/json", "Cache-Control": CACHE });
    }

    const catalog = await source.json().catch(() => null);
    if (!catalog?.packages || typeof catalog.tag !== "string") return failure(502, "invalid_catalog", head);
    if (asset) {
      if (legacy && ALIASES.has(asset)) {
        const apk = catalog.packages.android?.find(file => file.arch === "arm64" && file.format === "apk");
        if (version !== null && (!/^\d+-[a-f0-9]{8}$/.test(version) || !apk?.sha256?.startsWith(version.split("-")[1]))) {
          return await readLegacy() ?? failure(410, "download_version_obsolete", head);
        }
        return fileResponse(catalog.tag, apk, output, head);
      }
      const entry = Object.hasOwn(catalog.assets ?? {}, asset) ? catalog.assets[asset] : null;
      if (!entry && legacy) {
        const old = await readLegacy();
        if (old) return old;
      }
      return fileResponse(catalog.tag, entry && { ...entry, name: asset }, output, head);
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
