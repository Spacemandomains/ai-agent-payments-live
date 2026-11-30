# AI Agent Payments — Live

Wilfred Lee's public showcase page for his AI agents: a Marc Lou-style one-pager that shows, live from the Base blockchain, when his agents get paid in USDC per call.

- One big hero total (USDC paid to the agents in the last 30 days) + current balance
- A card per agent — WebReader, Read Lite, CryptoIntel, Token Verdict, Cleaner Contacts, Hawaii Conditions, Library, FirstCall, Top Gun, Deal Verdict, Agent Menu — with its price and a sparkline of daily payments
- A live feed of incoming payments, auto re-checking every 72 hours (Refresh button for on-demand)

## How it works

`index.html` is fully self-contained (the profile photo is inlined). In the browser it queries public Base JSON-RPC endpoints (publicnode, mainnet.base.org, dRPC, MeowRPC, Tenderly gateway — rotating on failure) for USDC `Transfer` events and the balance of the agents' shared payout wallet, and renders them. No backend, no API keys, no build step.

Amounts are a hint to which agent was paid: several agents share prices and a single payout wallet.

## Deploy

Static site — deploy the repo root to Vercel as-is (`vercel.json` sets no framework).
