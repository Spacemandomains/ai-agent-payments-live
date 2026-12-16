// Server-side Base scan for wilfredleeagentslive.vercel.app.
//
// Accuracy history:
// - Dec 15, 2026 (morning): page scanned from every visitor's browser
//   across 5 public RPCs, only 2 of which answer eth_getLogs free.
//   Moved the scan here, CDN-cached, shared by all visitors.
// - Dec 15, 2026 (later): Wilfred said it still felt inaccurate. He was
//   right. Base block time is now ~0.2s, not 2s, so the "30-day" window
//   (1,296,000 blocks) was really 3 days, and every timestamp/date on
//   the page was stretched 10x. A true 30-day scan is 12.96M blocks =
//   260 PublicNode calls (50k max each) and rate-limits hard.
//   Fix: measured seconds-per-block, exact block timestamps for every
//   displayed payment, and the all-time counter anchored to an audited
//   baseline that a scheduled job rolls forward.
// - Dec 15, 2026 (Wilfred: "Space it out so we don't go over"): true
//   30-day window, but spaced out. The scan is split into 30 one-day
//   segments (?seg=0..29), each scanned gently (3 chunks at a time,
//   pauses between batches) and cached separately on the CDN with
//   staggered TTLs, so the ~260 RPC calls never land at once: today
//   refreshes every 2 minutes, yesterday every 15, older days every
//   1-3.5 hours, staggered so expiries don't bunch up.

const PAYOUT = "0xea8B7221507d1A0549e1ab96000a54401A7fDaC1";
const USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const TRANSFER_SIG =
  "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
const PAD_TO = "0x" + "0".repeat(24) + PAYOUT.toLowerCase().slice(2);
const WINDOW_DAYS = 30;
const SEGMENTS = 30; // one segment per day, scanned + cached separately

// Never displayed publicly (own machine/test + monitor/verifier wallets),
// so they are filtered here; that keeps exact-timestamp lookups cheap.
const HIDDEN = new Set([
  "0x9dd0bd354d4883b06b176bc7aadff861e91a93c6", // own machine / test
  "0xc9c7b38c0942914fc8ea12063bc92dcd3b581670", // monitor
  "0x171d8021b98c53dcbb3c9c30cbbbeb1b01850fca", // monitor
]);

const PUBLICNODE = "https://base-rpc.publicnode.com"; // 50k-block getLogs
const TENDERLY = "https://base.gateway.tenderly.co"; // 10k-block getLogs

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function rpc(url, method, params) {
  const r = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    signal: AbortSignal.timeout(10000),
  });
  if (!r.ok) throw new Error(url + " HTTP " + r.status);
  const j = await r.json();
  if (j.error) throw new Error(url + " " + (j.error.message || "RPC error"));
  return j.result;
}

async function rpcRetry(url, method, params, tries = 4) {
  let lastErr;
  for (let a = 0; a < tries; a++) {
    try {
      return await rpc(url, method, params);
    } catch (e) {
      lastErr = e;
      if (a < tries - 1) await sleep(1200 * (a + 1));
    }
  }
  throw lastErr;
}

async function rpcAny(method, params) {
  let lastErr;
  for (const url of [PUBLICNODE, TENDERLY]) {
    try {
      return await rpcRetry(url, method, params, 2);
    } catch (e) {
      lastErr = e;
    }
  }
  throw lastErr;
}

function getLogsParams(fromBlock, toBlock) {
  return [
    {
      address: USDC,
      topics: [TRANSFER_SIG, null, PAD_TO],
      fromBlock: "0x" + fromBlock.toString(16),
      toBlock: "0x" + toBlock.toString(16),
    },
  ];
}

// One 50k chunk via PublicNode (with retries for rate limits); if that
// still fails, five 10k chunks via Tenderly.
async function scanChunk(fromBlock, toBlock) {
  try {
    return await rpcRetry(PUBLICNODE, "eth_getLogs", getLogsParams(fromBlock, toBlock));
  } catch (e) {
    const parts = [];
    for (let s = fromBlock; s <= toBlock; s += 10000) {
      parts.push(
        rpcRetry(TENDERLY, "eth_getLogs", getLogsParams(s, Math.min(toBlock, s + 9999)))
      );
    }
    return (await Promise.all(parts)).flat();
  }
}

module.exports = async (req, res) => {
  try {
    const segParam = new URL(req.url, "https://x").searchParams.get("seg");
    const seg = Math.max(0, Math.min(SEGMENTS - 1, parseInt(segParam || "0", 10) || 0));
    const [balHex, headHex] = await Promise.all([
      rpcAny("eth_call", [
        { to: USDC, data: "0x70a08231" + "0".repeat(24) + PAYOUT.toLowerCase().slice(2) },
        "latest",
      ]),
      rpcAny("eth_blockNumber", []),
    ]);
    const head = parseInt(headHex, 16);
    // Measure real seconds-per-block instead of assuming it (Base moved
    // from 2s to ~0.2s blocks; assuming broke every date on the page).
    const probeBack = 432000; // ~1 day at 0.2s
    const [headBlock, probeBlock] = await Promise.all([
      rpcAny("eth_getBlockByNumber", ["0x" + head.toString(16), false]),
      rpcAny("eth_getBlockByNumber", ["0x" + (head - probeBack).toString(16), false]),
    ]);
    const headTs = parseInt(headBlock.timestamp, 16);
    const probeTs = parseInt(probeBlock.timestamp, 16);
    const secPerBlock = (headTs - probeTs) / probeBack;
    const blocksPerDay = Math.round(86400 / secPerBlock);
    const segEnd = head - seg * blocksPerDay;
    // Pad the older edge by half a day: segments are cached at different
    // times, so overlap (deduped by the client) prevents boundary gaps.
    const segStart = Math.max(0, segEnd - blocksPerDay - Math.round(blocksPerDay / 2) + 1);
    const fromBlock = segStart;
    const toBlock = segEnd;

    const chunks = [];
    for (let s = fromBlock; s <= toBlock; s += 50000) {
      chunks.push([s, Math.min(toBlock, s + 49999)]);
    }
    let logs = [];
    // Spaced out: 3 chunks at a time with a pause, never a burst.
    for (let i = 0; i < chunks.length; i += 3) {
      const batch = await Promise.all(
        chunks.slice(i, i + 3).map(([s, e]) => scanChunk(s, e))
      );
      logs = logs.concat(batch.flat());
      if (i + 3 < chunks.length) await sleep(250);
    }

    const seen = new Set();
    let payments = [];
    for (const l of logs) {
      const key = l.transactionHash + "-" + l.logIndex;
      if (seen.has(key)) continue;
      seen.add(key);
      const from = "0x" + l.topics[1].slice(-40);
      if (HIDDEN.has(from)) continue;
      payments.push({
        from,
        raw: parseInt(l.data, 16),
        bn: parseInt(l.blockNumber, 16),
        hash: l.transactionHash,
        logIndex: parseInt(l.logIndex, 16),
      });
    }
    payments.sort((a, b) => b.bn - a.bn || b.logIndex - a.logIndex);

    // Exact block timestamps for displayed payments (unique blocks,
    // capped; anything past the cap falls back to measured-rate estimate
    // on the client).
    const uniqueBlocks = [...new Set(payments.map((p) => p.bn))].slice(0, 150);
    const tsByBlock = {};
    for (let i = 0; i < uniqueBlocks.length; i += 10) {
      await Promise.all(
        uniqueBlocks.slice(i, i + 10).map(async (bn) => {
          try {
            const b = await rpcRetry(
              PUBLICNODE,
              "eth_getBlockByNumber",
              ["0x" + bn.toString(16), false],
              2
            );
            tsByBlock[bn] = parseInt(b.timestamp, 16);
          } catch (e) {
            /* client estimates this one */
          }
        })
      );
    }
    payments = payments.map((p) => ({ ...p, ts: tsByBlock[p.bn] || null }));

    // Staggered TTLs so segment expiries never bunch into one burst.
    // Seg 0 is today: 30s TTL so a page launch shows the current
    // outside-sales number (Wilfred, Dec 16), not a minutes-old one.
    const ttl = seg === 0 ? 30 : seg === 1 ? 900 : 3600 + seg * 300;
    res.setHeader(
      "Cache-Control",
      `public, s-maxage=${ttl}, stale-while-revalidate=86400`
    );
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.status(200).json({
      ok: true,
      head,
      headTs,
      secPerBlock,
      windowDays: WINDOW_DAYS,
      seg,
      balance: parseInt(balHex, 16) / 1e6,
      payments,
      scannedAt: new Date().toISOString(),
    });
  } catch (e) {
    res.setHeader("Cache-Control", "no-store");
    res.status(502).json({ ok: false, error: String((e && e.message) || e) });
  }
};
