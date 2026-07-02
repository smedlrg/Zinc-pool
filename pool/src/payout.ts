import {
  Connection,
  Keypair,
  PublicKey,
  SystemProgram,
  Transaction,
  sendAndConfirmTransaction,
} from "@solana/web3.js";
import {
  createTransferInstruction,
  createAssociatedTokenAccountIdempotentInstruction,
  getAssociatedTokenAddressSync,
  TOKEN_PROGRAM_ID,
  ASSOCIATED_TOKEN_PROGRAM_ID,
} from "@solana/spl-token";
import * as db from "./db.js";
import { POOL_WALLET } from "./config.js";

// ── SOL payouts ──────────────────────────────────────────────────────────────
// Batch up to 15 SystemProgram.transfer per tx

export async function processSolPayouts(
  connection: Connection,
): Promise<void> {
  const payouts = await db.getPendingSolPayouts();
  if (payouts.length === 0) return;

  const BATCH = 15;
  for (let i = 0; i < payouts.length; i += BATCH) {
    const batch = payouts.slice(i, i + BATCH);
    const tx = new Transaction();
    for (const p of batch) {
      tx.add(
        SystemProgram.transfer({
          fromPubkey: POOL_WALLET.publicKey,
          toPubkey: new PublicKey(p.wallet),
          lamports: Number(BigInt(p.lamports)),
        }),
      );
    }
    try {
      const sig = await sendAndConfirmTransaction(connection, tx, [POOL_WALLET], {
        commitment: "confirmed",
        maxRetries: 3,
      });
      await db.markPayoutsSent(
        "sol_payouts",
        batch.map((p) => p.id),
        sig,
      );
    } catch (err) {
      console.error("SOL payout batch failed:", err);
      await db.markPayoutsFailed(
        "sol_payouts",
        batch.map((p) => p.id),
      );
    }
  }
}

// ── Token payouts (ZINC and bonus token) ────────────────────────────────────
// Batch up to 5 per tx; create destination ATA if missing (idempotent)

async function processTokenPayouts(
  connection: Connection,
  mint: PublicKey,
  table: "zinc_payouts" | "bonus_payouts",
  payouts: db.TokenPayout[],
): Promise<void> {
  if (payouts.length === 0) return;

  const sourceAta = getAssociatedTokenAddressSync(
    mint,
    POOL_WALLET.publicKey,
    false,
    TOKEN_PROGRAM_ID,
    ASSOCIATED_TOKEN_PROGRAM_ID,
  );

  const BATCH = 5;
  for (let i = 0; i < payouts.length; i += BATCH) {
    const batch = payouts.slice(i, i + BATCH);
    const tx = new Transaction();

    for (const p of batch) {
      const destWallet = new PublicKey(p.wallet);
      const destAta = getAssociatedTokenAddressSync(
        mint,
        destWallet,
        false,
        TOKEN_PROGRAM_ID,
        ASSOCIATED_TOKEN_PROGRAM_ID,
      );

      // Create ATA if needed (idempotent — safe to always include)
      tx.add(
        createAssociatedTokenAccountIdempotentInstruction(
          POOL_WALLET.publicKey,
          destAta,
          destWallet,
          mint,
          TOKEN_PROGRAM_ID,
          ASSOCIATED_TOKEN_PROGRAM_ID,
        ),
      );

      tx.add(
        createTransferInstruction(
          sourceAta,
          destAta,
          POOL_WALLET.publicKey,
          BigInt(p.amount),
          [],
          TOKEN_PROGRAM_ID,
        ),
      );
    }

    try {
      const sig = await sendAndConfirmTransaction(connection, tx, [POOL_WALLET], {
        commitment: "confirmed",
        maxRetries: 3,
      });
      await db.markPayoutsSent(
        table,
        batch.map((p) => p.id),
        sig,
      );
    } catch (err) {
      console.error(`${table} batch failed:`, err);
      await db.markPayoutsFailed(
        table,
        batch.map((p) => p.id),
      );
    }
  }
}

export async function processZincPayouts(
  connection: Connection,
  zincMint: PublicKey,
): Promise<void> {
  const payouts = await db.getPendingZincPayouts();
  await processTokenPayouts(connection, zincMint, "zinc_payouts", payouts);
}

export async function processBonusPayouts(
  connection: Connection,
  bonusMint: PublicKey,
): Promise<void> {
  const payouts = await db.getPendingBonusPayouts();
  await processTokenPayouts(connection, bonusMint, "bonus_payouts", payouts);
}

// ── Bankroll withdrawals ─────────────────────────────────────────────────────

export async function processWithdrawals(
  connection: Connection,
): Promise<void> {
  const withdrawals = await db.getPendingWithdrawals();
  for (const w of withdrawals) {
    const lamports = BigInt(w.lamports);
    const tx = new Transaction().add(
      SystemProgram.transfer({
        fromPubkey: POOL_WALLET.publicKey,
        toPubkey: new PublicKey(w.wallet),
        lamports: Number(lamports),
      }),
    );
    try {
      const sig = await sendAndConfirmTransaction(connection, tx, [POOL_WALLET], {
        commitment: "confirmed",
        maxRetries: 3,
      });
      await db.markWithdrawalSent(w.id, sig);
    } catch (err) {
      console.error(`Withdrawal ${w.id} failed:`, err);
      await db.markWithdrawalFailed(w.id);
    }
  }
}
