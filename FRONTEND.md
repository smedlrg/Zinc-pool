# BonanaPool — Front-End Brief

## What is this?

BonanaPool is a mining pool for **Zinc** — a proof-of-work mining token on Solana. Users deposit SOL into the pool, and every round the pool mines ZINC on their behalf. Rewards (SOL + ZINC) are paid out instantly and pro-rata based on how much each user contributed to that round.

Think of it like a staking dashboard, but for mining: users set a bankroll, choose how much to deploy per round, and watch earnings flow in automatically.

---

## What needs to be built

A clean, minimal web UI. Single page or a few pages. The backend API is already running — your job is to build the front end that talks to it.

The core user journey:

1. User connects their Solana wallet (Phantom, Backpack, etc.)
2. Pool registers their wallet and shows their current balance + earnings
3. User deposits SOL into the pool vault
4. User sets how much SOL to deploy per round and enables mining
5. User watches earnings come in per round
6. User can withdraw their SOL bankroll at any time

---

## Tech expectations

- Any modern framework is fine (Next.js, SvelteKit, plain React, whatever you're most productive in)
- Solana wallet integration via `@solana/wallet-adapter` or equivalent
- The API is REST + JSON — no blockchain calls needed beyond wallet connection and signing
- Mobile-friendly

---

## Wallet authentication

All mutating API calls require a signed message from the user's wallet. No backend login, no passwords — the wallet IS the identity.

**Message format:**
```
zinc-mining-pool|<action>|<wallet>|<params>|<unix_timestamp_seconds>
```

**Example — registering:**
```
zinc-mining-pool|register|4Nd1m...|<timestamp>
```

Sign this string with the user's wallet (most wallet adapters expose a `signMessage` method), then send the signature as base58 alongside the plaintext message and wallet address. The server verifies the signature and rejects anything older than 60 seconds.

**Request shape (all mutating endpoints):**
```json
{
  "wallet": "4Nd1mBQtrMJVYVfKf2PX98AGuLqfesvm7RGrMFmkEs4",
  "message": "zinc-mining-pool|register|4Nd1m...|1751234567",
  "signature": "<base58 nacl detached signature>"
}
```

---

## API reference

Base URL: configured per environment (e.g. `http://localhost:3000` for local dev).

---

### `POST /register`

Register a wallet with the pool (idempotent — safe to call on every connect).

**Body:**
```json
{
  "wallet": "...",
  "message": "zinc-mining-pool|register|<wallet>|<ts>",
  "signature": "..."
}
```

**Response:**
```json
{
  "user": {
    "wallet": "4Nd1m...",
    "bankroll_lamports": "500000000",
    "deploy_lamports": "100000000",
    "mining_enabled": true
  }
}
```

---

### `GET /user/:wallet`

Fetch the current state for a wallet. No auth required.

**Response:**
```json
{
  "user": {
    "wallet": "4Nd1m...",
    "bankroll_lamports": "500000000",
    "deploy_lamports": "100000000",
    "mining_enabled": true
  }
}
```

`bankroll_lamports` and `deploy_lamports` are strings (large integers). Divide by `1_000_000_000` to get SOL.

---

### `POST /settings`

Update how much the user deploys per round and whether mining is active.

**Body:**
```json
{
  "wallet": "...",
  "message": "zinc-mining-pool|settings|<wallet>|<ts>",
  "signature": "...",
  "deploy_lamports": "100000000",
  "mining_enabled": true
}
```

`deploy_lamports` is a string integer (e.g. `"100000000"` = 0.1 SOL).

**Response:** `{ "ok": true }`

---

### `POST /deposit`

Tell the pool about an incoming SOL deposit after the user has sent it on-chain.

The user sends SOL directly to the **vault address** (provided by `GET /pool`) from their connected wallet, then calls this endpoint with the transaction signature to get their balance credited immediately.

**Body:**
```json
{
  "wallet": "...",
  "message": "zinc-mining-pool|deposit|<wallet>|<ts>",
  "signature": "...",
  "tx_sig": "<solana transaction signature>",
  "lamports": "500000000"
}
```

**Response:** `{ "ok": true }`

---

### `POST /withdraw`

Request withdrawal of SOL from the user's bankroll back to their wallet. The crank processes it in the background (usually within seconds).

**Body:**
```json
{
  "wallet": "...",
  "message": "zinc-mining-pool|withdraw|<wallet>|<ts>",
  "signature": "...",
  "lamports": "500000000"
}
```

**Response:**
```json
{ "ok": true, "withdrawal_id": 42 }
```

---

### `GET /pool`

Current pool status. No auth required.

**Response:**
```json
{
  "pool_wallet": "CSWiW1E1n6LUdUsqnjZ6qaa9VhLijQYotvboT59ZJJ8j",
  "active_rounds": 1
}
```

`pool_wallet` is the vault address — users send SOL here to deposit.

---

### `GET /round/:round_id`

Details for a specific round.

**Response:**
```json
{
  "round": {
    "round_id": "42",
    "status": "done",
    "total_deployed": "990000000",
    "total_fee": "10000000",
    "sol_received": "1050000000",
    "zinc_received": "8400000000",
    "deployed_at": "2026-07-01T12:00:00Z",
    "claimed_at": "2026-07-01T12:15:00Z"
  },
  "participations": [
    {
      "wallet": "4Nd1m...",
      "zinc_lamports": "99000000",
      "sol_earned": "105000000",
      "zinc_earned": "840000000"
    }
  ]
}
```

Round statuses: `deploying` → `deployed` → `settling` → `claiming` → `claimed` → `paying` → `done`

---

## Suggested pages / screens

| Page | Content |
|---|---|
| Dashboard | Wallet balance, mining status toggle, deploy amount setting, recent rounds |
| Deposit | Vault address (QR + copy), amount input, send + notify flow |
| Withdraw | Available balance, amount input, confirm |
| Round history | List of recent rounds with status, SOL in/out, ZINC earned |
| Pool stats | Total pool size, active users, current round status |

---

## Notes

- All SOL amounts in the API are in **lamports** (1 SOL = 1,000,000,000 lamports), passed as strings to avoid JS integer overflow
- ZINC token amounts follow the same pattern — raw token units as strings
- The pool takes a **1% fee** per round, already reflected in the numbers you receive from the API
- Zinc is mainnet-only — there is no devnet to test against for live mining, but you can run the API locally against a test database without touching mainnet at all
