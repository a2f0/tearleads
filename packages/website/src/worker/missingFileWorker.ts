/**
 * The script of the website Worker (`wrangler.jsonc`). Cloudflare serves a
 * request that matches a file straight from static assets, so this runs only
 * for one that matches none, navigations included: the configuration sets
 * `assets_navigation_has_no_effect` for that.
 *
 * `public/_headers` picks headers by path, whether or not the file exists, so
 * a missing file under `/_astro/` would answer 404 with the year-long rule. A
 * page asking for a file before a deploy has finished spreading would then
 * keep failing in that browser long after the file arrives.
 */

interface AssetsBinding {
  fetch(request: Request): Promise<Response>;
}

interface MissingFileWorkerEnv {
  ASSETS: AssetsBinding;
}

export default {
  async fetch(request: Request, env: MissingFileWorkerEnv): Promise<Response> {
    // A browser that already kept such a 404 asks whether it changed, and "not
    // modified" would keep it for another year. Ask for the whole answer.
    const asked = new Headers(request.headers);
    asked.delete("if-none-match");
    const response = await env.ASSETS.fetch(
      new Request(request, { headers: asked }),
    );
    // A moved page's redirect from `public/_redirects` passes through as it is.
    if (response.status < 400) return response;
    const headers = new Headers(response.headers);
    headers.set("cache-control", "no-store");
    return new Response(response.body, { status: response.status, headers });
  },
};
