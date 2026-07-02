import * as db from "./db.js";
import { POOL_FEE_BPS } from "./config.js";

// ── Largest-remainder pro-rata attribution ───────────────────────────────────

export function proRata(
  shares: bigint[],
  total: bigint,
): bigint[] {
  if (total === 0n || shares.every((s) => s === 0n)) {
    return shares.map(() => 0n);
  }

  const sum = shares.reduce((a, b) => a + b, 0n);
  if (sum === 0n) return shares.map(() => 0n);

  // Integer floors
  const floors = shares.map((s) => (s * total) / sum);
  let remainder = total - floors.reduce((a, b) => a + b, 0n);

  // Compute fractional remainders as (share * total) % sum in descending order
  const remainders = shares.map((s, i) => ({
    idx: i,
    rem: (s * total) % sum,
  }));
  remainders.sort((a, b) => (a.rem > b.rem ? -1 : a.rem < b.rem ? 1 : 0));

  const result = [...floors];
  for (const { idx } of remainders) {
    if (remainder <= 0n) break;
    result[idx]! += 1n;
    remainder -= 1n;
  }
  return result;
}

// ── Debit bankrolls and create participations for a round ────────────────────

export type DebitResult = {
  participations: Array<{
    wallet: string;
    bankrollDebit: bigint;
    zincLamports: bigint;
    feeLamports: bigint;
  }>;
  totalZincLamports: bigint;
  totalFee: bigint;
};

export async function debitParticipants(
  roundId: bigint,
): Promise<DebitResult> {
  const miners = await db.getEnabledMiners();
  if (miners.length === 0) {
    return { participations: [], totalZincLamports: 0n, totalFee: 0n };
  }

  const participations: DebitResult["participations"] = [];
  let totalZincLamports = 0n;
  let totalFee = 0n;

  for (const miner of miners) {
    const deployLamports = BigInt(miner.deploy_lamports);
    const feeLamports = (deployLamports * POOL_FEE_BPS) / 10_000n;
    const zincLamports = deployLamports - feeLamports;

    // Debit full deploy amount from bankroll
    await db.debitBankroll(miner.wallet, deployLamports);

    participations.push({
      wallet: miner.wallet,
      bankrollDebit: deployLamports,
      zincLamports,
      feeLamports,
    });
    totalZincLamports += zincLamports;
    totalFee += feeLamports;
  }

  await db.insertParticipations(
    participations.map((p) => ({
      roundId: roundId.toString(),
      wallet: p.wallet,
      bankrollDebit: p.bankrollDebit,
      zincLamports: p.zincLamports,
      feeLamports: p.feeLamports,
    })),
  );

  return { participations, totalZincLamports, totalFee };
}

// ── Attribute round earnings and queue payouts ───────────────────────────────

export async function attributeRound(
  roundId: string,
  solReceived: bigint,
  zincReceived: bigint,
  bonusReceived: bigint,
): Promise<void> {
  const parts = await db.getParticipations(roundId);
  if (parts.length === 0) return;

  const zincShares = parts.map((p) => BigInt(p.zinc_lamports));
  const solAllocations = proRata(zincShares, solReceived);
  const zincAllocations = proRata(zincShares, zincReceived);
  const bonusAllocations = proRata(zincShares, bonusReceived);

  const solPayouts: Array<{ wallet: string; roundId: string; lamports: bigint }> = [];
  const zincPayouts: Array<{ wallet: string; roundId: string; amount: bigint }> = [];
  const bonusPayouts: Array<{ wallet: string; roundId: string; amount: bigint }> = [];

  for (let i = 0; i < parts.length; i++) {
    const p = parts[i]!;
    const solEarned = solAllocations[i]!;
    const zincEarned = zincAllocations[i]!;
    const bonusEarned = bonusAllocations[i]!;

    await db.setParticipationEarnings(
      roundId,
      p.wallet,
      solEarned,
      zincEarned,
      bonusEarned,
    );

    if (solEarned > 0n) {
      solPayouts.push({ wallet: p.wallet, roundId, lamports: solEarned });
    }
    if (zincEarned > 0n) {
      zincPayouts.push({ wallet: p.wallet, roundId, amount: zincEarned });
    }
    if (bonusEarned > 0n) {
      bonusPayouts.push({ wallet: p.wallet, roundId, amount: bonusEarned });
    }
  }

  await db.queueSolPayouts(solPayouts);
  await db.queueZincPayouts(zincPayouts);
  if (bonusPayouts.length > 0) {
    await db.queueBonusPayouts(bonusPayouts);
  }
}
