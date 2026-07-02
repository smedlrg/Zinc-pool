import dotenv from "dotenv";
import { readFileSync } from "node:fs";
import { Keypair, PublicKey } from "@solana/web3.js";

dotenv.config();

function env(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`Missing required env var: ${name}`);
  return v;
}

export const RPC_URL =
  process.env.RPC_URL ?? "https://api.mainnet-beta.solana.com";
export const DATABASE_URL = env("DATABASE_URL");
export const API_PORT = Number(process.env.API_PORT ?? "3000");
export const CRANK_INTERVAL_MS = 2_000;

// Grace window between round settlement and claim (ms)
export const CLAIM_GRACE_MS = 3 * 60 * 1_000;

// 1% pool fee on each deploy
export const POOL_FEE_BPS = 100n;

// Hard cap on total lamports deployable in a single round across all users.
// Default 1 SOL for pre-audit operation.
export const MAX_TOTAL_DEPLOY_LAMPORTS = BigInt(
  process.env.MAX_TOTAL_DEPLOY_LAMPORTS ?? "1_000_000_000",
);

export const POOL_WALLET: Keypair = Keypair.fromSecretKey(
  Uint8Array.from(
    JSON.parse(readFileSync(env("POOL_KEYPAIR_PATH"), "utf-8")) as number[],
  ),
);

export const TEAM_WALLET = new PublicKey(env("TEAM_WALLET"));

const bonusMintRaw = process.env.BONUS_TOKEN_MINT;
export const BONUS_TOKEN_MINT: PublicKey | null = bonusMintRaw
  ? new PublicKey(bonusMintRaw)
  : null;
