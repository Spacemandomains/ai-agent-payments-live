// Server-rendered homepage shell for wilfredleeagentslive.vercel.app.
//
// Why (Wilfred, Dec 16, 2026): the static page hardcoded the Dec 12
// audited baseline ($0.275 at the time) and the client counted up through
// partial segment renders ($0.297 -> ... -> real total) on every load.
// First paint must show the real last-known total, never a low
// placeholder. So "/" rewrites here: this function computes the
// outside-sales counter from the same CDN-cached /api/payments
// segments the client uses and injects it into the HTML. The response
// itself is NOT CDN-cached (Wilfred, Dec 16: "the current number at
// the time the page is launched") — every launch recomputes from the
// segments, and seg 0 (today) refreshes every 30s, so first paint is
// the current total, never a minutes-old cached page.
// The client still refreshes live and can only move the number up
// from the injected floor until a full 30-segment load completes.
//
// Counter definition MUST stay in sync with dashboard.html:
// audited baseline + price-matched outside payments after it,
// own FirstCall/test/monitor wallets excluded.

const fs = require("fs");
const path = require("path");

const BASELINE_USD = 2.513;
const BASELINE_TS = 1798039155; // 2026-12-23 15:19 UTC audit scan head; rolled by Dec 23 audit (was $2.206 @ 2026-12-19, +$0.307 / 31 outside price-matched payments)
// Static fallback if segment computation ever fails cold: last verified
// total (Dec 23, 2026 audit, chain-scanned and matched live counter). Never a
// stale low baseline — that was the bug.
const FALLBACK_USD = 2.513;
// Explicit counter price set (raw USDC units) — MUST match PRICE_SET
// in dashboard.html. Not derived from displayed agent cards: removing
// a card (Token Verdict $0.02, Dec 19) must not erase its past outside
// sales. Includes RenderPack $5 packs (5000000), which the client
// already counted — without it first paint would lag a pack sale.
const PRICE_SET = new Set([
  1000, 2000, 3000, 5000, 10000, 20000, 25000, 50000, 100000, 250000,
  500000, 1500000, 5000000,
]);
const EXCLUDED = new Set([
  "0x570b41091399f04723b20e56a3fda8d77e8d9332", // own FirstCall bootstrap
  "0x9dd0bd354d4883b06b176bc7aadff861e91a93c6", // own machine / test
  "0xc9c7b38c0942914fc8ea12063bc92dcd3b581670", // monitor
  "0x171d8021b98c53dcbb3c9c30cbbbeb1b01850fca", // monitor
]);

let shellCache = null;
let lastGoodCounter = null; // warm-instance last-known total

function shell() {
  if (!shellCache) {
    shellCache = fs.readFileSync(path.join(process.cwd(), "dashboard.html"), "utf8");
  }
  return shellCache;
}

function fmt$(n) {
  return (
    "$" +
    n.toLocaleString("en-US", {
      minimumFractionDigits: n < 10 && n > 0 ? 3 : 2,
      maximumFractionDigits: n < 10 && n > 0 ? 3 : 2,
    })
  );
}

async function fetchSegment(origin, seg) {
  const r = await fetch(`${origin}/api/payments?seg=${seg}`, {
    headers: { Accept: "application/json" },
    signal: AbortSignal.timeout(8000),
  });
  if (!r.ok) throw new Error("seg " + seg + " HTTP " + r.status);
  const j = await r.json();
  if (!j.ok || !Array.isArray(j.payments)) throw new Error("seg " + seg + " bad payload");
  return j;
}

async function computeCounter(origin) {
  // All 30 in parallel: segments are CDN-cached with staggered TTLs
  // (stale-while-revalidate), so this is normally 30 cache hits and
  // first paint stays fast even though the page itself is uncached.
  const segs = await Promise.all(
    Array.from({ length: 30 }, (_, s) => fetchSegment(origin, s))
  );
  const seen = new Set();
  let counter = BASELINE_USD;
  for (const j of segs) {
    for (const p of j.payments) {
      const key = p.hash + "-" + (p.logIndex || 0);
      if (seen.has(key)) continue;
      seen.add(key);
      if (EXCLUDED.has(String(p.from).toLowerCase())) continue;
      if (!PRICE_SET.has(p.raw)) continue;
      const ts =
        p.ts ||
        Math.round(j.headTs - (j.head - p.bn) * (j.secPerBlock || 0.2));
      if (ts > BASELINE_TS) counter += p.raw / 1e6;
    }
  }
  return Math.round(counter * 1e6) / 1e6;
}

module.exports = async (req, res) => {
  const host = req.headers["x-forwarded-host"] || req.headers.host;
  const proto = req.headers["x-forwarded-proto"] || "https";
  const origin = `${proto}://${host}`;

  let counter = lastGoodCounter;
  try {
    // Hard budget: never hold first paint hostage to a cold segment
    // scan. On timeout/failure serve the warm last-known total (or the
    // baked fallback) — still never a low placeholder. The segment
    // fetches keep warming the CDN for the next revalidation.
    const computing = computeCounter(origin).then((c) => {
      if (c >= BASELINE_USD) lastGoodCounter = c;
      return c;
    });
    counter = await Promise.race([
      computing,
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error("counter timeout")), 10000)
      ),
    ]);
    if (counter >= BASELINE_USD) lastGoodCounter = counter;
    else counter = lastGoodCounter;
  } catch (e) {
    counter = lastGoodCounter;
  }
  if (!(counter > 0)) counter = FALLBACK_USD;

  const text = fmt$(counter);
  const html = shell()
    .replace(
      "<!--SERVER_COUNTER-->",
      `<script>window.__serverCounter=${counter};</script>`
    )
    // Function replacers: text contains "$1..." which String.replace
    // would otherwise read as a capture-group reference.
    .replace(/(id="outsideCounter"[^>]*>)[^<]*(<)/, (m, a, b) => a + text + b)
    .replace(/(id="kpiSales"[^>]*>)[^<]*(<)/, (m, a, b) => a + text + b)
    .replace(/(id="wBalance"[^>]*>)[^<]*(<)/, (m, a, b) => a + text + b);

  res.setHeader("Content-Type", "text/html; charset=utf-8");
  // No CDN cache on the page: every launch recomputes the counter.
  res.setHeader("Cache-Control", "public, max-age=0, s-maxage=0, must-revalidate");
  res.setHeader("X-Outside-Counter", String(counter));
  res.status(200).send(html);
};
