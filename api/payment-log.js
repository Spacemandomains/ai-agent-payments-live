// Central x402 payment log: every paid endpoint across Wilfred's services
// reports here so a payment can be matched to the exact endpoint that
// earned it (all services share one payout wallet, so the chain alone
// cannot attribute a payment).
// Endpoint names are "<agent>/<route-or-tool>". Allow any route/tool under a
// known agent prefix so wiring a new paid route never needs a log deploy.
//
// Moved here Dec 15, 2026 from cool-af (app/api/payment-log/route.ts) so the
// ledger lives with the agents dashboard, not the Cool AF app. Contract,
// allowlist, validation, and responses are identical to the old route.

const { neon } = require("@neondatabase/serverless");

const KNOWN_AGENT_PREFIXES = [
  "webreader", "crypto-intel", "library", "verdictx",
  "hawaii-conditions", "nyc-conditions", "new-york-state-conditions",
  "california-conditions", "agent-menu", "cleaner-contacts", "first-call",
  "instagram-mcp", "top-gun", "mcp-registry-search", "theaiwilf", "renderpack", "worldweather",
];
const ENDPOINT_RE = new RegExp(
  `^(${KNOWN_AGENT_PREFIXES.join("|")})/[a-z0-9][a-z0-9_-]{0,60}$`,
);
const ADDR_RE = /^0x[0-9a-fA-F]{40}$/;

function dbUrl() {
  return process.env.DATABASE_URL || process.env.POSTGRES_URL || process.env.POSTGRES_PRISMA_URL || "";
}

async function ensure(sql) {
  await sql`
    CREATE TABLE IF NOT EXISTS payment_log (
      id BIGSERIAL PRIMARY KEY,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      endpoint TEXT NOT NULL,
      amount_usdc NUMERIC NOT NULL,
      payer TEXT,
      network TEXT
    )`;
}

async function readJsonBody(req) {
  if (req.body !== undefined && req.body !== null) {
    if (typeof req.body === "string") return JSON.parse(req.body);
    return req.body;
  }
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

function validate(body) {
  const endpoint = String((body && body.endpoint) ?? "");
  const amount = Number(body && body.amount_usdc);
  const payer = String((body && body.payer) ?? "");
  const network = String((body && body.network) ?? "").slice(0, 40);
  const ok =
    ENDPOINT_RE.test(endpoint) &&
    amount > 0 && amount <= 10 &&
    ADDR_RE.test(payer);
  return { ok, endpoint, amount, payer, network };
}

async function handler(req, res) {
  if (req.method === "POST") {
    const url = dbUrl();
    if (!url) return res.status(503).json({ ok: false });
    let body;
    try { body = await readJsonBody(req); } catch { return res.status(400).json({ ok: false }); }

    const { ok, endpoint, amount, payer, network } = validate(body);
    if (!ok) {
      return res.status(400).json({ ok: false, error: "unrecognized payment record" });
    }

    const sql = neon(url);
    await ensure(sql);
    await sql`INSERT INTO payment_log (endpoint, amount_usdc, payer, network)
              VALUES (${endpoint}, ${amount}, ${payer.toLowerCase()}, ${network || null})`;
    return res.status(200).json({ ok: true });
  }

  if (req.method === "GET") {
    const url = dbUrl();
    if (!url) return res.status(503).json({ ok: false });
    const sql = neon(url);
    await ensure(sql);
    const rows = await sql`
      SELECT endpoint, COUNT(*)::int AS payments,
             COALESCE(SUM(amount_usdc),0)::float AS total_usdc,
             MAX(created_at) AS last_payment_at
      FROM payment_log GROUP BY endpoint ORDER BY total_usdc DESC`;
    const recent = await sql`
      SELECT endpoint, amount_usdc::float AS amount_usdc, payer, created_at
      FROM payment_log ORDER BY id DESC LIMIT 20`;
    // RenderPack (Cadillac product) sales tracking. Own/test + monitor
    // wallets are reported separately, never as outside sales.
    const OWN = [
      "0x9dd0bd354d4883b06b176bc7aadff861e91a93c6",
      "0x570b41091399f04723b20e56a3fda8d77e8d9332", // FirstCall bootstrap wallet
      "0xc9c7b38c0942914fc8ea12063bc92dcd3b581670",
      "0x171d8021b98c53dcbb3c9c30cbbbeb1b01850fca",
    ];
    const rpRows = await sql`
      SELECT endpoint, payer, amount_usdc::float AS amount_usdc, created_at
      FROM payment_log WHERE endpoint LIKE 'renderpack/%' ORDER BY created_at`;
    const ctDay = (d) => new Intl.DateTimeFormat("en-CA",{timeZone:"America/Chicago",year:"numeric",month:"2-digit",day:"2-digit"}).format(new Date(d));
    const todayCT = ctDay(new Date());
    const weekAgo = Date.now() - 7*86400000;
    const rp = { packs_outside:0, premium_outside:0, revenue_outside:0,
      distinct_outside_payers:0, packs_today:0, packs_last_7d:0,
      own_packs:0, own_premium:0, own_revenue:0, last_outside_at:null,
      target_packs_per_day:14, target_monthly_usd:2100, kill_gate:"2027-01-15", launched:"2026-12-18" };
    const payers = new Set();
    for (const r of rpRows) {
      const own = OWN.includes(String(r.payer||"").toLowerCase());
      const isPack = r.endpoint === "renderpack/credits-purchase";
      if (own) { if (isPack) rp.own_packs++; else rp.own_premium++; rp.own_revenue += r.amount_usdc; continue; }
      if (isPack) { rp.packs_outside++; if (ctDay(r.created_at)===todayCT) rp.packs_today++;
        if (new Date(r.created_at).getTime() >= weekAgo) rp.packs_last_7d++; }
      else rp.premium_outside++;
      rp.revenue_outside += r.amount_usdc; payers.add(String(r.payer).toLowerCase());
      rp.last_outside_at = r.created_at;
    }
    rp.distinct_outside_payers = payers.size;
    // Four-week kill gate: resets to last outside sale + 28 days once sold.
    if (rp.last_outside_at) {
      rp.kill_gate = new Date(new Date(rp.last_outside_at).getTime() + 28*86400000).toISOString().slice(0,10);
    }
    rp.revenue_outside = Math.round(rp.revenue_outside*100)/100;
    rp.own_revenue = Math.round(rp.own_revenue*100)/100;
    // Kill gates (Wilfred Dec 18, 2026): every agent must make an outside
    // sale at least every four weeks. Gate = last outside sale + 28 days.
    // Own/test/monitor/FirstCall-bootstrap money never resets the clock.
    // Agents with no outside sale in the ledger: baseline is the earliest
    // ledger evidence for that agent (ledger history starts mid-Dec 2026),
    // unless a launch date is known (RenderPack, Black to the Film).
    const AGENT_OF = (ep) => {
      const [pre, route] = ep.split("/");
      if (pre === "webreader") return route === "read-lite" ? "readlite" : route === "deal-verdict" ? "dealverdict" : "webreader";
      if (pre === "crypto-intel") return ({
        "token-verdict":"tokenverdict", "cleaner-search":"cleaner", "cleaner-contact":"cleaner",
        "crypto-sentiment":"sentiment", "memecoin-radar":"memecoin", "token-price":"tokenprice",
        "liquidations":"liquidations", "stock-quote":"stockquote",
      })[route] || "cryptointel";
      return ({
        "hawaii-conditions":"hawaii", "nyc-conditions":"nyc",
        "new-york-state-conditions":"nys", "california-conditions":"california",
        "library":"library", "top-gun":"topgun", "agent-menu":"agentmenu",
        "first-call":"firstcall", "verdictx":"verdictx",
        "theaiwilf":"flightstatus", "renderpack":"renderpack", "worldweather":"worldweather",
      })[pre] || null;
    };
    const LAUNCHED = { renderpack: "2026-12-18", blacktothefilm: "2026-12-16", worldweather: "2026-12-22" };
    const allRows = await sql`
      SELECT endpoint, payer, created_at FROM payment_log ORDER BY created_at`;
    const gates = {};
    for (const r of allRows) {
      const id = AGENT_OF(r.endpoint); if (!id) continue;
      const g = gates[id] || (gates[id] = { last_outside_at: null, first_evidence_at: null, outside_payments: 0 });
      if (!g.first_evidence_at) g.first_evidence_at = r.created_at;
      if (!OWN.includes(String(r.payer || "").toLowerCase())) {
        g.last_outside_at = r.created_at; g.outside_payments++;
      }
    }
    const kill_gates = {};
    for (const [id, g] of Object.entries(gates)) {
      const base = g.last_outside_at || LAUNCHED[id] || g.first_evidence_at;
      kill_gates[id] = {
        last_outside_at: g.last_outside_at,
        outside_payments: g.outside_payments,
        baseline: g.last_outside_at ? "last_outside_sale" : (LAUNCHED[id] ? "launch" : "first_ledger_evidence"),
        baseline_at: base,
        kill_gate: new Date(new Date(base).getTime() + 28*86400000).toISOString().slice(0,10),
      };
    }
    if (!kill_gates.worldweather) {
      kill_gates.worldweather = { last_outside_at: null, outside_payments: 0,
        baseline: "launch", baseline_at: LAUNCHED.worldweather,
        kill_gate: new Date(new Date(LAUNCHED.worldweather).getTime() + 28*86400000).toISOString().slice(0,10) };
    }
    if (!kill_gates.blacktothefilm) {
      kill_gates.blacktothefilm = { last_outside_at: null, outside_payments: 0,
        baseline: "launch", baseline_at: LAUNCHED.blacktothefilm,
        kill_gate: new Date(new Date(LAUNCHED.blacktothefilm).getTime() + 28*86400000).toISOString().slice(0,10) };
    }
    return res.status(200).json({ ok: true, by_endpoint: rows, recent, renderpack: rp, kill_gates });
  }

  return res.status(405).json({ ok: false });
}

module.exports = handler;
// Exposed for local validation probes only; not part of the HTTP contract.
module.exports._validate = validate;
module.exports._dbUrl = dbUrl;
