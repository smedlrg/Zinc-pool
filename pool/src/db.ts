import pg from "pg";
import { DATABASE_URL } from "./config.js";

const { Pool } = pg;

export const pool = new Pool({ connectionString: DATABASE_URL });

export async function query<T extends pg.QueryResultRow = pg.QueryResultRow>(
  text: string,
  values?: unknown[],
): Promise<pg.QueryResult<T>> {
  return pool.query<T>(text, values);
}

// ── Users ────────────────────────────────────────────────────────────────────

export type User = {
  wallet: string;
  bankroll_lamports: string;
  deploy_lamports: string;
  mining_enabled: boolean;
};

export async function getUser(wallet: string): Promise<User | null> {
  const r = await query<User>(
    "SELECT * FROM users WHERE wallet = $1",
    [wallet],
  );
  return r.rows[0] ?? null;
}

export async function upsertUser(wallet: string): Promise<User> {
  const r = await query<User>(
    `INSERT INTO users (wallet) VALUES ($1)
     ON CONFLICT (wallet) DO UPDATE SET wallet = EXCLUDED.wallet
     RETURNING *`,
    [wallet],
  );
  return r.rows[0]!;
}

export async function updateUserSettings(
  wallet: string,
  deployLamports: bigint,
  miningEnabled: boolean,
): Promise<void> {
  await query(
    `UPDATE users SET deploy_lamports = $2, mining_enabled = $3 WHERE wallet = $1`,
    [wallet, deployLamports.toString(), miningEnabled],
  );
}

export async function creditBankroll(
  wallet: string,
  lamports: bigint,
): Promise<void> {
  await query(
    `UPDATE users SET bankroll_lamports = bankroll_lamports + $2 WHERE wallet = $1`,
    [wallet, lamports.toString()],
  );
}

export async function debitBankroll(
  wallet: string,
  lamports: bigint,
): Promise<void> {
  await query(
    `UPDATE users SET bankroll_lamports = bankroll_lamports - $2 WHERE wallet = $1`,
    [wallet, lamports.toString()],
  );
}

export async function getEnabledMiners(): Promise<User[]> {
  const r = await query<User>(
    `SELECT * FROM users
     WHERE mining_enabled = true
       AND deploy_lamports > 0
       AND bankroll_lamports >= deploy_lamports`,
  );
  return r.rows;
}

// ── Rounds ───────────────────────────────────────────────────────────────────

export type Round = {
  round_id: string;
  status: string;
  total_deployed: string | null;
  total_fee: string | null;
  deploy_tx: string | null;
  deployed_at: Date | null;
  settled_at: Date | null;
  claimed_at: Date | null;
  sol_received: string | null;
  zinc_received: string | null;
  bonus_received: string | null;
  error: string | null;
  created_at: Date;
};

export async function getRound(roundId: string): Promise<Round | null> {
  const r = await query<Round>(
    "SELECT * FROM rounds WHERE round_id = $1",
    [roundId],
  );
  return r.rows[0] ?? null;
}

export async function getIncompleteRounds(): Promise<Round[]> {
  const r = await query<Round>(
    `SELECT * FROM rounds
     WHERE status NOT IN ('done', 'failed', 'skipped')
     ORDER BY created_at ASC`,
  );
  return r.rows;
}

export async function insertRound(
  roundId: string,
  status: string,
): Promise<void> {
  await query(
    `INSERT INTO rounds (round_id, status) VALUES ($1, $2)
     ON CONFLICT (round_id) DO NOTHING`,
    [roundId, status],
  );
}

export async function updateRound(
  roundId: string,
  fields: Partial<{
    status: string;
    total_deployed: bigint;
    total_fee: bigint;
    deploy_tx: string;
    deployed_at: Date;
    settled_at: Date;
    claimed_at: Date;
    sol_received: bigint;
    zinc_received: bigint;
    bonus_received: bigint;
    error: string;
  }>,
): Promise<void> {
  const sets: string[] = [];
  const vals: unknown[] = [roundId];
  let idx = 2;
  for (const [k, v] of Object.entries(fields)) {
    sets.push(`${k} = $${idx++}`);
    vals.push(typeof v === "bigint" ? v.toString() : v);
  }
  if (sets.length === 0) return;
  await query(
    `UPDATE rounds SET ${sets.join(", ")} WHERE round_id = $1`,
    vals,
  );
}

// ── Participations ───────────────────────────────────────────────────────────

export type Participation = {
  round_id: string;
  wallet: string;
  bankroll_debit: string;
  zinc_lamports: string;
  fee_lamports: string;
  sol_earned: string | null;
  zinc_earned: string | null;
  bonus_earned: string | null;
};

export async function insertParticipations(
  rows: Array<{
    roundId: string;
    wallet: string;
    bankrollDebit: bigint;
    zincLamports: bigint;
    feeLamports: bigint;
  }>,
): Promise<void> {
  if (rows.length === 0) return;
  const placeholders = rows
    .map(
      (_, i) =>
        `($${i * 5 + 1}, $${i * 5 + 2}, $${i * 5 + 3}, $${i * 5 + 4}, $${i * 5 + 5})`,
    )
    .join(", ");
  const vals = rows.flatMap((r) => [
    r.roundId,
    r.wallet,
    r.bankrollDebit.toString(),
    r.zincLamports.toString(),
    r.feeLamports.toString(),
  ]);
  await query(
    `INSERT INTO participations (round_id, wallet, bankroll_debit, zinc_lamports, fee_lamports)
     VALUES ${placeholders}`,
    vals,
  );
}

export async function getParticipations(
  roundId: string,
): Promise<Participation[]> {
  const r = await query<Participation>(
    "SELECT * FROM participations WHERE round_id = $1",
    [roundId],
  );
  return r.rows;
}

export async function setParticipationEarnings(
  roundId: string,
  wallet: string,
  solEarned: bigint,
  zincEarned: bigint,
  bonusEarned: bigint,
): Promise<void> {
  await query(
    `UPDATE participations
     SET sol_earned = $3, zinc_earned = $4, bonus_earned = $5
     WHERE round_id = $1 AND wallet = $2`,
    [roundId, wallet, solEarned.toString(), zincEarned.toString(), bonusEarned.toString()],
  );
}

// ── Payout queues ────────────────────────────────────────────────────────────

export type SolPayout = {
  id: number;
  wallet: string;
  round_id: string;
  lamports: string;
  status: string;
  tx_sig: string | null;
};

export type TokenPayout = {
  id: number;
  wallet: string;
  round_id: string;
  amount: string;
  status: string;
  tx_sig: string | null;
};

export async function queueSolPayouts(
  rows: Array<{ wallet: string; roundId: string; lamports: bigint }>,
): Promise<void> {
  if (rows.length === 0) return;
  const placeholders = rows
    .map((_, i) => `($${i * 3 + 1}, $${i * 3 + 2}, $${i * 3 + 3})`)
    .join(", ");
  const vals = rows.flatMap((r) => [r.wallet, r.roundId, r.lamports.toString()]);
  await query(
    `INSERT INTO sol_payouts (wallet, round_id, lamports) VALUES ${placeholders}`,
    vals,
  );
}

export async function queueZincPayouts(
  rows: Array<{ wallet: string; roundId: string; amount: bigint }>,
): Promise<void> {
  if (rows.length === 0) return;
  const placeholders = rows
    .map((_, i) => `($${i * 3 + 1}, $${i * 3 + 2}, $${i * 3 + 3})`)
    .join(", ");
  const vals = rows.flatMap((r) => [r.wallet, r.roundId, r.amount.toString()]);
  await query(
    `INSERT INTO zinc_payouts (wallet, round_id, amount) VALUES ${placeholders}`,
    vals,
  );
}

export async function queueBonusPayouts(
  rows: Array<{ wallet: string; roundId: string; amount: bigint }>,
): Promise<void> {
  if (rows.length === 0) return;
  const placeholders = rows
    .map((_, i) => `($${i * 3 + 1}, $${i * 3 + 2}, $${i * 3 + 3})`)
    .join(", ");
  const vals = rows.flatMap((r) => [r.wallet, r.roundId, r.amount.toString()]);
  await query(
    `INSERT INTO bonus_payouts (wallet, round_id, amount) VALUES ${placeholders}`,
    vals,
  );
}

export async function getPendingSolPayouts(): Promise<SolPayout[]> {
  const r = await query<SolPayout>(
    "SELECT * FROM sol_payouts WHERE status = 'pending' ORDER BY id ASC LIMIT 20",
  );
  return r.rows;
}

export async function getPendingZincPayouts(): Promise<TokenPayout[]> {
  const r = await query<TokenPayout>(
    "SELECT * FROM zinc_payouts WHERE status = 'pending' ORDER BY id ASC LIMIT 8",
  );
  return r.rows;
}

export async function getPendingBonusPayouts(): Promise<TokenPayout[]> {
  const r = await query<TokenPayout>(
    "SELECT * FROM bonus_payouts WHERE status = 'pending' ORDER BY id ASC LIMIT 8",
  );
  return r.rows;
}

export async function markPayoutsSent(
  table: "sol_payouts" | "zinc_payouts" | "bonus_payouts",
  ids: number[],
  txSig: string,
): Promise<void> {
  if (ids.length === 0) return;
  const placeholders = ids.map((_, i) => `$${i + 2}`).join(", ");
  await query(
    `UPDATE ${table} SET status = 'sent', tx_sig = $1, sent_at = now()
     WHERE id IN (${placeholders})`,
    [txSig, ...ids],
  );
}

export async function markPayoutsFailed(
  table: "sol_payouts" | "zinc_payouts" | "bonus_payouts",
  ids: number[],
): Promise<void> {
  if (ids.length === 0) return;
  const placeholders = ids.map((_, i) => `$${i + 1}`).join(", ");
  await query(
    `UPDATE ${table} SET status = 'failed' WHERE id IN (${placeholders})`,
    ids,
  );
}

// ── Withdrawals ──────────────────────────────────────────────────────────────

export type Withdrawal = {
  id: number;
  wallet: string;
  lamports: string;
  status: string;
  tx_sig: string | null;
};

export async function insertWithdrawal(
  wallet: string,
  lamports: bigint,
): Promise<number> {
  const r = await query<{ id: number }>(
    `INSERT INTO withdrawals (wallet, lamports) VALUES ($1, $2) RETURNING id`,
    [wallet, lamports.toString()],
  );
  return r.rows[0]!.id;
}

export async function getPendingWithdrawals(): Promise<Withdrawal[]> {
  const r = await query<Withdrawal>(
    "SELECT * FROM withdrawals WHERE status = 'pending' ORDER BY id ASC LIMIT 10",
  );
  return r.rows;
}

export async function markWithdrawalSent(
  id: number,
  txSig: string,
): Promise<void> {
  await query(
    `UPDATE withdrawals SET status = 'sent', tx_sig = $2, sent_at = now() WHERE id = $1`,
    [id, txSig],
  );
}

export async function markWithdrawalFailed(id: number): Promise<void> {
  await query(`UPDATE withdrawals SET status = 'failed' WHERE id = $1`, [id]);
}
