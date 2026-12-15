// Server-side Base scan for wilfredleeagentslive.vercel.app.
//
// Why this exists (diagnosed Dec 15, 2026): the page used to scan 30 days
// (~1.3M blocks) from every visitor's browser in 10k-block chunks = ~130
// eth_getLogs calls per visitor, rotated across 5 public RPCs of which only
// 2 actually answer eth_getLogs at that range:
//   - base-rpc.publicnode.com   OK, up to 50k blocks per call
//   - base.gateway.tenderly.co  OK, up to 10k blocks per call (no key)
//   - mainnet.base.org          HTTP 429 "request limit reached"
//   - base.drpc.org             free plan: ranges over 100 blocks unsupported
//   - base.meowrpc.com          eth_getLogs not supported
// So most calls failed, the survivors got hammered, and the page's silent
// error handler left visitors staring at "Waiting for the next payment…"
// under a fake LIVE label.
//
// Fix, all free: scan once here (26 PublicNode calls at 50k, Tenderly 10k
// fallback per chunk), let Vercel's CDN cache the answer for 20s with
// stale-while-revalidate, and every visitor shares that one scan.

const PAYOUT = "0xea8B7221507d1A0549e1ab96000a54401A7fDaC1";
const USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const TRANSFER_SIG =
  "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
const PAD_TO = "0x" + "0".repeat(24) + PAYOUT.toLowerCase().slice(2);
const RANGE_BLOCKS = 1296000; // ~30 days at 2s blocks

const PUBLICNODE = "https://base-rpc.publicnode.com"; // 50k-block getLogs
const TENDERLY = "https://base.gateway.tenderly.co"; // 10k-block getLogs

async function rpc(url, method, params) {
  const r = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    signal: AbortSignal.timeout(8000),
  });
  if (!r.ok) throw new Error(url + " HTTP " + r.status);
  const j = await r.json();
  if (j.error) throw new Error(url + " " + (j.error.message || "RPC error"));
  return j.result;
}

async function rpcAny(method, params) {
  let lastErr;
  for (const url of [PUBLICNODE, TENDERLY]) {
    try {
      return await rpc(url, method, params);
    } catch (e) {
      lastErr = e;
    }
  }
  throw lastErr;
}

function getLogs(fromBlock, toBlock) {
  return rpcAny("eth_getLogs", [
    {
      address: USDC,
      topics: [TRANSFER_SIG, null, PAD_TO],
      fromBlock: "0x" + fromBlock.toString(16),
      toBlock: "0x" + toBlock.toString(16),
    },
  ]);
}

// One 50k chunk via PublicNode; if that fails, five 10k chunks via Tenderly.
async function scanChunk(fromBlock, toBlock) {
  try {
    return await rpc(PUBLICNODE, "eth_getLogs", [
      {
        address: USDC,
        topics: [TRANSFER_SIG, null, PAD_TO],
        fromBlock: "0x" + fromBlock.toString(16),
        toBlock: "0x" + toBlock.toString(16),
      },
    ]);
  } catch (e) {
    const parts = [];
    for (let s = fromBlock; s <= toBlock; s += 10000) {
      parts.push(getLogs(s, Math.min(toBlock, s + 9999)));
    }
    return (await Promise.all(parts)).flat();
  }
}

module.exports = async (req, res) => {
  try {
    const [balHex, headHex] = await Promise.all([
      rpcAny("eth_call", [
        { to: USDC, data: "0x70a08231" + "0".repeat(24) + PAYOUT.toLowerCase().slice(2) },
        "latest",
      ]),
      rpcAny("eth_blockNumber", []),
    ]);
    const head = parseInt(headHex, 16);
    const headBlock = await rpcAny("eth_getBlockByNumber", [
      "0x" + head.toString(16),
      false,
    ]);
    const headTs = parseInt(headBlock.timestamp, 16);
    const fromBlock = Math.max(0, head - RANGE_BLOCKS + 1);

    const chunks = [];
    for (let s = fromBlock; s <= head; s += 50000) {
      chunks.push([s, Math.min(head, s + 49999)]);
    }
    // 6 at a time: fast, without bursting the free RPC.
    let logs = [];
    for (let i = 0; i < chunks.length; i += 6) {
      const batch = await Promise.all(
        chunks.slice(i, i + 6).map(([s, e]) => scanChunk(s, e))
      );
      logs = logs.concat(batch.flat());
    }

    const seen = new Set();
    const payments = [];
    for (const l of logs) {
      const key = l.transactionHash + "-" + l.logIndex;
      if (seen.has(key)) continue;
      seen.add(key);
      payments.push({
        from: "0x" + l.topics[1].slice(-40),
        raw: parseInt(l.data, 16),
        bn: parseInt(l.blockNumber, 16),
        hash: l.transactionHash,
        logIndex: parseInt(l.logIndex, 16),
      });
    }
    payments.sort((a, b) => b.bn - a.bn || b.logIndex - a.logIndex);

    res.setHeader(
      "Cache-Control",
      "public, s-maxage=20, stale-while-revalidate=600"
    );
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.status(200).json({
      ok: true,
      head,
      headTs,
      balance: parseInt(balHex, 16) / 1e6,
      payments,
      scannedAt: new Date().toISOString(),
    });
  } catch (e) {
    // No cache on failure: the client falls back to a direct browser scan,
    // and the next visitor retries the shared scan.
    res.setHeader("Cache-Control", "no-store");
    res.status(502).json({ ok: false, error: String(e && e.message || e) });
  }
};
