# Claude Code Handoff — BonanaPool trustless pool: devnet CPI spike

Paste everything below into Claude Code in a fresh, empty repo.

---

## Context

I'm building **BonanaPool**, a mining pool on the **Zinc** protocol (a
privacy-preserving proof-of-work mining token on Solana that uses Arcium MPC).
There's already a working *custodial* version (a single wallet I control holds
everyone's SOL). I want to move to a **trustless** version where pooled SOL lives
in a program-owned vault PDA and my custom program is the Zinc "player," so I can
never touch user funds.

**Critical constraint: Zinc is NOT on devnet — it only exists on mainnet.** So
the CPI integration can only be exercised against mainnet Zinc. This makes
discipline essential. The rules below are not optional:

- **This spike uses ONLY my own SOL, in trivial amounts (~0.05–0.1 SOL).** No
  other person's funds touch any contract until it has been audited and I've run
  many full cycles.
- The spike contract holds essentially no value — it does ONE deploy with my own
  minimum-size SOL and reads back the result. That's a genuinely low-risk thing
  to run on mainnet.
- The *real* pool build (later, separate) MUST include an on-chain
  `max_total_deposits` cap (e.g. 1 SOL) for its entire pre-audit life, so the
  blast radius is bounded even if the address leaks. Mention this but don't build
  it in the spike.

**This task is NOT the full pool.** It is a deliberately minimal **spike** to
prove the single make-or-break assumption before I invest weeks: that my program
can CPI into Zinc's `deploy_round` with one of my PDAs as the signing player, via
`invoke_signed`. Success = a Zinc miner account appears on mainnet from a deploy
my program triggered, using my own trivial SOL.

The Zinc dev has confirmed `deploy_round` is CPI-able. I've confirmed from the
Zinc SDKs that the encrypted tile mask is passed to `deploy_round` as **plain
input bytes** (`mask_encryption_key: [u8;32]`, `mask_nonce: u128`,
`mask_ciphertext: [u8;64]`) — the Arcium encryption happens off-chain in the
client, NOT in the program. So my program does not encrypt anything; my off-chain
script computes the ciphertext and passes it in.

## Key facts (verify against current sources; some may have changed)

- Zinc program ID (mainnet): `zincUFpnqYwdYMc1KfH6rKcBvbcdVtHKckKhvrHLDsV`.
  **Confirm the devnet deployment / program ID before building** — it may differ
  on devnet, and these details can be out of date.
- Zinc TS SDK: `@sphalerite-foundry/zinc-ts-sdk` (UNLICENSED, not on npm; vendor
  via git clone from github.com/sphalerite-foundry/zinc-ts-sdk and build).
- Zinc Rust SDK: github.com/sphalerite-foundry/zinc-rust-sdk — has the
  `deploy_round` instruction builder, account structs, and PDA helpers.
- `deploy_round`'s `signer` account is `[writable, signer]` with no constraint
  that it be a system wallet (a PDA can sign via `invoke_signed`). The
  `player_profile`, `miner`, and reward accounts all derive from `signer`'s
  pubkey, so a PDA signer yields pool-owned Zinc accounts.
- Board = 30 tiles. The pool deploys an **all-tiles mask** (every tile selected).
- Min deploy historically 0.05 SOL; round duration changes — read it dynamically
  from Zinc's config account, don't hardcode.

## What to build (scope discipline — resist building more than this)

1. **A minimal Anchor program** (`bonana_spike`) with:
   - A `vault` PDA (seeds `["vault"]`) that holds SOL.
   - A single instruction `spike_deploy` that:
     - takes the encrypted mask bytes + `total_amount` + `round_id` as args,
     - CPIs Zinc's `deploy_round` via `invoke_signed`, with the **vault PDA (or a
       dedicated `pool` PDA) as the `signer`/player**, funding the deploy from
       the vault.
   - Keep accounting to the bare minimum — this spike is about proving the CPI,
     not about correct attribution.

2. **An off-chain script** (TS, using the vendored Zinc TS SDK) that:
   - Computes the all-tiles `mask_ciphertext`/`mask_encryption_key`/`mask_nonce`
     exactly the way the SDK's deploy path does (reuse the SDK's packer/encrypt;
     do not reimplement Arcium crypto).
   - Reads the current active round id + required accounts from Zinc on devnet.
   - Funds the vault PDA, then calls `bonana_spike::spike_deploy`.
   - Then reads back the Zinc `miner` account for `(round_id, poolPda)` and
     asserts it exists — that's the success signal.

3. A short `README` documenting how to run it on devnet and what "success" looks
   like (a miner account exists on-chain for the pool PDA).

## Constraints & non-goals

- **Mainnet only (Zinc isn't on devnet), but with my own trivial SOL only.** Use
  ~0.05–0.1 SOL of mine. Do NOT design anything that would let another person
  deposit into the spike.
- **Separate what needs mainnet from what doesn't.** The Arcium mask computation +
  the actual Zinc CPI deploy can only be tested against mainnet Zinc. But any
  program logic that does NOT depend on live Zinc (account init, PDA derivation,
  the vault funding mechanics) should be unit-tested locally first (anchor test on
  localnet with the Zinc CPI stubbed/mocked), so the only thing I'm proving on
  mainnet is the CPI itself. Minimize what touches mainnet.
- Do **not** build deposits/withdrawals/claim accounting/the reward-per-share
  accumulator yet. That's the real project, after this spike passes — and it'll
  carry an on-chain deposit cap and an audit before it ever holds other people's
  money.
- Do **not** reimplement the Arcium encryption in Rust or in the script —
  reuse the Zinc SDK's existing encryption.
- I'm on **Windows** (PowerShell + Git Bash), Node 23.3.0. I've had IPv6 issues
  reaching some CDNs — if npm/cargo fetches time out, it may be the IPv4/IPv6
  thing (pin hosts to IPv4 if needed). Anchor/Rust toolchain may need WSL — advise
  if so.
- Use a **fresh throwaway keypair** for the spike, funded with a small amount —
  not my main wallet, not the existing custodial pool wallet.

## How I want you to work

- Start by **confirming the unknowns before writing the program**: confirm the
  current mainnet Zinc program id, and read the *current* Rust + TS SDKs to get
  the exact accounts `deploy_round` requires this version. Pull the real deploy
  instruction rather than trusting my summary above — it may have changed.
- Then scaffold the Anchor workspace, write the program, write the script.
- Build iteratively; get the program compiling and the CPI wired before worrying
  about the off-chain mask computation. Test everything that doesn't need live
  Zinc on localnet first.
- Tell me explicitly when the spike is ready to run, the exact commands, and
  exactly how much SOL it will spend and what wallet it uses, BEFORE I run
  anything that touches mainnet.
- Flag anything that contradicts my assumptions above — treat my facts as
  possibly-stale notes, not gospel.

## Definition of done

Using a throwaway wallet with ~0.05–0.1 SOL on mainnet, I run one command, my
program triggers a Zinc deploy with a PDA as player, and we read back a real Zinc
miner account owned by the pool PDA. Once that works, I'll come back to build the
full trustless pool (vault + deposits + withdrawals + reward-per-share claim
accounting + settle/claim CPI, WITH an on-chain deposit cap and an audit before
real user funds), which is already scoped in a separate design doc.