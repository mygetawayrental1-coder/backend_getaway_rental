/**
 * Triggers Next.js on-demand cache revalidation on the website.
 * Pings /api/revalidate on each frontend URL configured in FRONTEND_URL
 * (comma-separated). Requires REVALIDATE_SECRET (must match website env)
 * — no hardcoded fallback for the secret.
 *
 * Awaitable and bounded: resolves once every ping has finished, failed,
 * or timed out, and never throws — a cache ping must not fail the admin
 * save that triggered it (the change is already committed). Callers that
 * need the public cache fresh before responding (pricing plans) await it.
 * Non-2xx responses and network errors are logged with the URL and
 * status only; the secret is never logged.
 */
const DEFAULT_TIMEOUT_MS = 3000;
// Public site (same default as src/config/paypal.js getWebsiteBaseUrl).
const PUBLIC_WEBSITE_URL = 'https://www.mygetawayrental.com';

function revalidateUrls(env = process.env) {
  const configured = (env.FRONTEND_URL || '')
    .split(',')
    .map((u) => u.trim().replace(/\/+$/, ''))
    .filter((u) => u.startsWith('http'));
  const urls = [...new Set(configured)];
  if (urls.length) return urls;
  // FRONTEND_URL missing in production would leave the public pricing
  // cache stale until it expires on its own; fall back to the public
  // site. Outside production, stay silent rather than ping production
  // from a dev machine.
  if (env.NODE_ENV === 'production') return [PUBLIC_WEBSITE_URL];
  return [];
}

async function triggerWebsiteRevalidation({ tags = [], paths = [], timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  const REVALIDATE_SECRET = process.env.REVALIDATE_SECRET;
  if (!REVALIDATE_SECRET) {
    console.warn('[revalidate] Skipped — set REVALIDATE_SECRET in backend env.');
    return [];
  }

  const urls = revalidateUrls();
  if (!urls.length) {
    console.warn('[revalidate] Skipped — set FRONTEND_URL in backend env.');
    return [];
  }
  if (typeof fetch !== 'function') {
    console.warn('[revalidate] Skipped — fetch is not available in this runtime.');
    return [];
  }

  return Promise.all(urls.map(async (baseUrl) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetch(`${baseUrl}/api/revalidate`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-revalidate-secret': REVALIDATE_SECRET,
        },
        body: JSON.stringify({ tags, paths }),
        signal: controller.signal,
      });
      if (!response.ok) {
        console.warn(`[revalidate] ${baseUrl}/api/revalidate responded ${response.status} — website cache may be stale.`);
      }
      return { url: baseUrl, ok: response.ok, status: response.status };
    } catch (err) {
      console.warn(`[revalidate] ${baseUrl}/api/revalidate failed: ${err.name === 'AbortError' ? `timed out after ${timeoutMs}ms` : err.message}`);
      return { url: baseUrl, ok: false, status: null };
    } finally {
      clearTimeout(timer);
    }
  }));
}

module.exports = { triggerWebsiteRevalidation, revalidateUrls };
