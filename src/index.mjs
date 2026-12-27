const PATH = "/api/downloads";
const ALLOW = "GET, OPTIONS";
const CORS = { "Access-Control-Allow-Origin": "*" };

function error(status, code, headers) {
  return Response.json({ error: code }, {
    status,
    headers: { ...CORS, "Cache-Control": "no-store", ...headers },
  });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname !== PATH) return error(404, "not_found");
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: { ...CORS, "Access-Control-Allow-Methods": ALLOW } });
    }
    if (request.method !== "GET") return error(405, "method_not_allowed", { Allow: ALLOW });

    const channel = url.searchParams.get("channel") ?? "stable";
    const tag = url.searchParams.get("tag");
    if ((channel !== "stable" && channel !== "nightly") ||
        (tag !== null && (channel !== "stable" || !/^v\d{1,15}\.\d{1,15}\.\d{1,15}$/.test(tag)))) {
      return error(400, "invalid_channel_or_tag");
    }

    const name = tag ?? (channel === "nightly" ? "pre-release" : "latest");
    const catalog = await env.CATALOGS.fetch(new Request(new URL(`/${name}.json`, url)));
    if (catalog.status === 404) {
      return tag ? error(404, "release_not_found") : error(503, "catalog_not_published");
    }
    if (!catalog.ok) return error(502, "catalog_unavailable");
    return new Response(catalog.body, {
      headers: { ...CORS, "Content-Type": "application/json", "Cache-Control": "public, max-age=60" },
    });
  },
};
