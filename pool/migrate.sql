-- Zinc pool schema
-- Drop order respects FK dependencies
DROP TABLE IF EXISTS bonus_payouts CASCADE;
DROP TABLE IF EXISTS zinc_payouts CASCADE;
DROP TABLE IF EXISTS sol_payouts CASCADE;
DROP TABLE IF EXISTS withdrawals CASCADE;
DROP TABLE IF EXISTS participations CASCADE;
DROP TABLE IF EXISTS rounds CASCADE;
DROP TABLE IF EXISTS users CASCADE;

CREATE TABLE IF NOT EXISTS users (
  wallet          TEXT PRIMARY KEY,
  -- balance in the pool wallet held on behalf of this user
  bankroll_lamports NUMERIC(30,0) NOT NULL DEFAULT 0,
  -- per-round deploy amount the user has configured
  deploy_lamports NUMERIC(30,0) NOT NULL DEFAULT 0,
  mining_enabled  BOOLEAN NOT NULL DEFAULT false,
  registered_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Zinc round lifecycle
CREATE TABLE IF NOT EXISTS rounds (
  round_id        TEXT PRIMARY KEY,
  status          TEXT NOT NULL,  -- deploying|deployed|settling|claiming|claimed|paying|done|failed|skipped
  total_deployed  NUMERIC(30,0),  -- total lamports sent to Zinc (after pool fee deduction)
  total_fee       NUMERIC(30,0),  -- 1% pool fee collected this round
  deploy_tx       TEXT,
  deployed_at     TIMESTAMPTZ,
  settled_at      TIMESTAMPTZ,
  claimed_at      TIMESTAMPTZ,
  sol_received    NUMERIC(30,0),
  zinc_received   NUMERIC(30,0),
  bonus_received  NUMERIC(30,0),
  error           TEXT,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Per-user participation in a round
CREATE TABLE IF NOT EXISTS participations (
  round_id        TEXT NOT NULL REFERENCES rounds(round_id),
  wallet          TEXT NOT NULL REFERENCES users(wallet),
  -- gross lamports debited from bankroll
  bankroll_debit  NUMERIC(30,0) NOT NULL,
  -- lamports actually sent to Zinc (after 1% fee)
  zinc_lamports   NUMERIC(30,0) NOT NULL,
  -- 1% pool fee
  fee_lamports    NUMERIC(30,0) NOT NULL,
  -- attributed earnings (set after round settles)
  sol_earned      NUMERIC(30,0),
  zinc_earned     NUMERIC(30,0),
  bonus_earned    NUMERIC(30,0),
  PRIMARY KEY (round_id, wallet)
);

-- Pending SOL payouts to users (SOL rewards from Zinc)
CREATE TABLE IF NOT EXISTS sol_payouts (
  id              SERIAL PRIMARY KEY,
  wallet          TEXT NOT NULL REFERENCES users(wallet),
  round_id        TEXT NOT NULL REFERENCES rounds(round_id),
  lamports        NUMERIC(30,0) NOT NULL,
  status          TEXT NOT NULL DEFAULT 'pending',  -- pending|sent|failed
  tx_sig          TEXT,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  sent_at         TIMESTAMPTZ
);

-- Pending ZINC payouts
CREATE TABLE IF NOT EXISTS zinc_payouts (
  id              SERIAL PRIMARY KEY,
  wallet          TEXT NOT NULL REFERENCES users(wallet),
  round_id        TEXT NOT NULL REFERENCES rounds(round_id),
  amount          NUMERIC(30,0) NOT NULL,  -- raw token units
  status          TEXT NOT NULL DEFAULT 'pending',
  tx_sig          TEXT,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  sent_at         TIMESTAMPTZ
);

-- Pending bonus token payouts
CREATE TABLE IF NOT EXISTS bonus_payouts (
  id              SERIAL PRIMARY KEY,
  wallet          TEXT NOT NULL REFERENCES users(wallet),
  round_id        TEXT NOT NULL REFERENCES rounds(round_id),
  amount          NUMERIC(30,0) NOT NULL,
  status          TEXT NOT NULL DEFAULT 'pending',
  tx_sig          TEXT,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  sent_at         TIMESTAMPTZ
);

-- Bankroll withdrawal requests (return deposited SOL to user)
CREATE TABLE IF NOT EXISTS withdrawals (
  id              SERIAL PRIMARY KEY,
  wallet          TEXT NOT NULL REFERENCES users(wallet),
  lamports        NUMERIC(30,0) NOT NULL,
  status          TEXT NOT NULL DEFAULT 'pending',  -- pending|sent|failed
  tx_sig          TEXT,
  requested_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  sent_at         TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_rounds_status ON rounds(status);
CREATE INDEX IF NOT EXISTS idx_participations_round ON participations(round_id);
CREATE INDEX IF NOT EXISTS idx_sol_payouts_status ON sol_payouts(status);
CREATE INDEX IF NOT EXISTS idx_zinc_payouts_status ON zinc_payouts(status);
CREATE INDEX IF NOT EXISTS idx_bonus_payouts_status ON bonus_payouts(status);
CREATE INDEX IF NOT EXISTS idx_withdrawals_status ON withdrawals(status);
