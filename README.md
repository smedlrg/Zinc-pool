# zinc-pool-sol

Trustless Solana mining pool for the [Zinc protocol](https://github.com/sphalerite-foundry/zinc-ts-sdk).

Pooled SOL lives in a program-owned vault PDA. The pool Anchor program signs all Zinc CPIs; no operator key can move user funds directly.

**Zinc is mainnet-only.** There is no devnet deployment of Zinc.

**Pre-audit status.** The on-chain program enforces a `max_total_deposits` cap (default 1 SOL). Do not raise this cap or remove it before a full security audit.

---

## Architecture

```
programs/zinc-pool/          Anchor program (Rust)
  vault PDA [b"vault"]       Holds all deposited SOL; signs Zinc CPIs
  PoolConfig PDA             Authority, fee config, safety cap
  UserAccount PDA            Per-user balance + settings
  RoundRecord PDA            Per-round totals and status
  Participation PDA          Per-user-per-round locked amount + payout flags

pool/                        Node.js crank + REST API (TypeScript)
  src/crank.ts               Main loop — drives round lifecycle
  src/chain.ts               Builds pool program instructions + Zinc direct calls
  src/api.ts                 Hono REST API for user registration and settings
  src/db.ts                  PostgreSQL query layer
  src/ledger.ts              Pro-rata attribution (largest-remainder)
  src/payout.ts              Batched SOL / ZINC / bonus-token dispatch
  migrate.sql                Database schema

programs/bonana-spike/       Original CPI proof-of-concept (historical, ignore)
scripts/                     Original spike scripts (historical, ignore)
```

### Round lifecycle

```
1.  init_round(round_id)                       → crank creates RoundRecord on-chain
2.  lock_participation(user, amount)           → per user: debits balance, creates Participation PDA
3.  deploy_round(mask_key, nonce, ciphertext)  → sweeps 1 % fee to team wallet, CPIs Zinc deploy_round
4.  creditRoundRewards + claimRoundSol         → crank sends directly to Zinc (no program CPI needed)
5.  claim_vault_sol(round_id)                  → program CPIs Zinc claimPlayerSolRewards (vault signs)
6.  claim_vault_zinc(round_id)                 → program CPIs Zinc claimPlayerZincRewards (vault signs)
7.  payout_sol(round_id, user)                 → vault → user wallet, per participant
8.  payout_zinc(round_id, user)                → vault ZINC ATA → user ZINC ATA, per participant
```

---

## Prerequisites

| Tool | Version |
|---|---|
| Rust | 1.96.0 (via `rustup`) |
| Anchor CLI | 0.30.1 |
| Solana CLI | 1.18.x |
| Node.js | ≥ 18 (23.x confirmed) |
| PostgreSQL | ≥ 14 |

**Windows:** Anchor's BPF toolchain requires WSL2. Install it, then install Rust/Solana/Anchor inside WSL. You can edit files from Windows and run build/deploy commands from WSL against the same path via `/mnt/c/...`.

```bash
# Inside WSL — install Solana CLI
sh -c "$(curl -sSfL https://release.solana.com/v1.18.26/install)"

# Install Anchor via avm
cargo install --git https://github.com/coral-xyz/anchor avm --force
avm install 0.30.1
avm use 0.30.1
```

---

## Setup

### 1. Vendor the Zinc TS SDK

The Zinc SDK is not published to npm. Clone and build it locally:

```bash
mkdir -p scripts/vendor
cd scripts/vendor
git clone https://github.com/sphalerite-foundry/zinc-ts-sdk
cd zinc-ts-sdk
npm install
npm run build
cd ../../..
```

> If `npm install` stalls on Windows (IPv6 issue), add `--prefer-ipv4`.

### 2. Install pool dependencies

```bash
cd pool
npm install
```

The pool package references the vendored SDK at `file:../scripts/vendor/zinc-ts-sdk`. If you cloned it somewhere else, update the path in `pool/package.json`.

### 3. Configure environment

```bash
cp pool/.env.example pool/.env
```

Edit `pool/.env`:

| Variable | Description |
|---|---|
| `RPC_URL` | Mainnet RPC endpoint (use a private RPC for production) |
| `DATABASE_URL` | PostgreSQL connection string |
| `POOL_KEYPAIR_PATH` | Path to the pool operator keypair JSON (gitignored) |
| `TEAM_WALLET` | Receives the 1 % deploy fee each round |
| `BONUS_TOKEN_MINT` | Optional SPL token mint for bonus payouts; leave blank to disable |
| `MAX_TOTAL_DEPLOY_LAMPORTS` | Safety cap — default 1 SOL (1000000000). Do not raise before audit. |

### 4. Create the pool operator keypair

```bash
solana-keygen new --outfile pool/pool-keypair.json --no-bip39-passphrase
```

Fund this keypair with enough SOL to cover:
- Transaction fees for each round (~0.001 SOL/round)
- Rent for PDA accounts (~0.003 SOL per user, one-time)
- The initial `initialize` transaction

### 5. Set up PostgreSQL

```bash
createdb zincpool
psql zincpool < pool/migrate.sql
# or via npm:
cd pool && npm run migrate
```

### 6. Build and deploy the Anchor program

From WSL, at the repo root:

```bash
anchor build -p zinc_pool
```

The program keypair is generated at `target/deploy/zinc_pool-keypair.json` (gitignored). Get its public key:

```bash
solana-keygen pubkey target/deploy/zinc_pool-keypair.json
```

That pubkey is already set in `declare_id!` in `programs/zinc-pool/src/lib.rs` and in `Anchor.toml`. If you need to regenerate the keypair, update both files with the new pubkey and rebuild.

Deploy to mainnet:

```bash
anchor deploy \
  --provider.cluster mainnet \
  --provider.wallet ~/.config/solana/id.json \
  --program-name zinc_pool
```

This costs approximately 2–3 SOL for program rent.

### 7. Initialize the pool (one-time)

After deployment, call `initialize` once to create the PoolConfig PDA. You can do this via a small script or with the Anchor CLI. The instruction takes:

- `team_wallet` — your team fee wallet pubkey
- `fee_bps` — `100` (1%)
- `max_total_deposits` — `1000000000` (1 SOL, pre-audit cap)

The signer of `initialize` becomes the pool `authority` (crank keypair).

---

## Running

```bash
cd pool

# Run database migrations (safe to re-run)
npm run migrate

# Start the REST API (port configured in .env, default 3000)
npm run api

# Start the crank (polls every 2 seconds)
npm run crank
```

Run crank and API in separate terminals or as separate processes.

---

## REST API

Authentication uses a signed message: `zinc-mining-pool|<action>|<wallet>|<params>|<timestamp>` signed with the user's keypair (nacl detached signature, base58-encoded).

| Endpoint | Description |
|---|---|
| `POST /register` | Register a wallet with the pool |
| `POST /settings` | Update deploy_per_round and mining_enabled |
| `POST /deposit` | Record an on-chain deposit (user must send SOL to vault PDA first) |
| `POST /withdraw` | Request a bankroll withdrawal |
| `GET /user/:wallet` | Get user balance and settings |
| `GET /pool` | Get current pool state |
| `GET /round/:round_id` | Get round details |

---

## Program ID

| Network | Program ID |
|---|---|
| Mainnet | `CSWiW1E1n6LUdUsqnjZ6qaa9VhLijQYotvboT59ZJJ8j` |

---

## Security notes

- The vault PDA holds all user SOL. The pool program enforces the `max_total_deposits` cap before every deploy.
- The operator keypair (`POOL_KEYPAIR_PATH`) can call authority-gated instructions but cannot move vault funds directly — all transfers go through the program.
- Do not increase `MAX_TOTAL_DEPLOY_LAMPORTS` beyond 1 SOL until after a security audit.
- All keypair files are gitignored. Never commit them.

---

## Zinc protocol references

| Item | Value |
|---|---|
| Zinc program (mainnet) | `zincUFpnqYwdYMc1KfH6rKcBvbcdVtHKckKhvrHLDsV` |
| Zinc TS SDK | `github.com/sphalerite-foundry/zinc-ts-sdk` |
| `deploy_round` discriminator | `[30, 1, 160, 127, 39, 199, 134, 0]` |
| `claimPlayerSolRewards` discriminator | `[252, 223, 200, 209, 252, 5, 243, 65]` |
| `claimPlayerZincRewards` discriminator | `[65, 17, 118, 123, 60, 247, 49, 165]` |
