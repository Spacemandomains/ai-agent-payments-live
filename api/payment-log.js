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
  "instagram-mcp", "top-gun", "mcp-registry-search", "theaiwilf",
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
    return res.status(200).json({ ok: true, by_endpoint: rows, recent });
  }

  return res.status(405).json({ ok: false });
}

module.exports = handler;
// Exposed for local validation probes only; not part of the HTTP contract.
module.exports._validate = validate;
module.exports._dbUrl = dbUrl;
