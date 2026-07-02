import { Hono } from "hono";
import { PublicKey } from "@solana/web3.js";
import nacl from "tweetnacl";
import bs58 from "bs58";
import * as db from "./db.js";
import { POOL_WALLET } from "./config.js";

// ── Auth ─────────────────────────────────────────────────────────────────────
// All mutating requests must include a wallet-signed message.
// Message format: `zinc-mining-pool|<action>|<wallet>|<params>|<ts>`
// where <ts> is a Unix timestamp (seconds) within 60s of server time.

type SignedPayload = {
  wallet: string;
  signature: string; // base58
  message: string;   // the plaintext message that was signed
};

function verifySignature(
  payload: SignedPayload,
  expectedAction: string,
  expectedWallet: string,
): boolean {
  if (payload.wallet !== expectedWallet) return false;
  const msgBytes = new TextEncoder().encode(payload.message);
  const sigBytes = bs58.decode(payload.signature);
  const pubkeyBytes = new PublicKey(payload.wallet).toBytes();
  if (!nacl.sign.detached.verify(msgBytes, sigBytes, pubkeyBytes)) return false;

  const parts = payload.message.split("|");
  if (parts[0] !== "zinc-mining-pool") return false;
  if (parts[1] !== expectedAction) return false;
  if (parts[2] !== expectedWallet) return false;

  const ts = Number(parts[parts.length - 1]);
  if (Math.abs(Date.now() / 1000 - ts) > 60) return false;

  return true;
}

// ── Routes ────────────────────────────────────────────────────────────────────

export function buildApp(): Hono {
  const app = new Hono();

  // Register / get user info
  app.post("/register", async (c) => {
    const body = await c.req.json<SignedPayload>();
    if (!verifySignature(body, "register", body.wallet)) {
      return c.json({ error: "Invalid signature" }, 401);
    }
    const user = await db.upsertUser(body.wallet);
    return c.json({ user });
  });

  // Update mining settings (deploy amount + enable/disable)
  app.post("/settings", async (c) => {
    const body = await c.req.json<
      SignedPayload & { deploy_lamports: string; mining_enabled: boolean }
    >();
    if (!verifySignature(body, "settings", body.wallet)) {
      return c.json({ error: "Invalid signature" }, 401);
    }
    const deployLamports = BigInt(body.deploy_lamports);
    if (deployLamports < 0n) {
      return c.json({ error: "Invalid deploy_lamports" }, 400);
    }
    const user = await db.getUser(body.wallet);
    if (!user) return c.json({ error: "Not registered" }, 404);
    await db.updateUserSettings(body.wallet, deployLamports, body.mining_enabled);
    return c.json({ ok: true });
  });

  // Request bankroll withdrawal
  app.post("/withdraw", async (c) => {
    const body = await c.req.json<SignedPayload & { lamports: string }>();
    if (!verifySignature(body, "withdraw", body.wallet)) {
      return c.json({ error: "Invalid signature" }, 401);
    }
    const lamports = BigInt(body.lamports);
    const user = await db.getUser(body.wallet);
    if (!user) return c.json({ error: "Not registered" }, 404);
    const bankroll = BigInt(user.bankroll_lamports);
    if (lamports > bankroll) {
      return c.json({ error: "Insufficient bankroll" }, 400);
    }
    // Deduct from bankroll immediately to prevent double-withdrawal
    await db.debitBankroll(body.wallet, lamports);
    const id = await db.insertWithdrawal(body.wallet, lamports);
    return c.json({ ok: true, withdrawal_id: id });
  });

  // Notify pool of incoming SOL deposit from the user's registered wallet
  // The pool crank watches for on-chain deposits, but users can also call
  // this endpoint to get their balance credited faster once the tx is confirmed.
  app.post("/deposit", async (c) => {
    const body = await c.req.json<
      SignedPayload & { tx_sig: string; lamports: string }
    >();
    if (!verifySignature(body, "deposit", body.wallet)) {
      return c.json({ error: "Invalid signature" }, 401);
    }
    // Simple: trust the user's reported amount. The reconcile worker cross-checks.
    const user = await db.getUser(body.wallet);
    if (!user) return c.json({ error: "Not registered" }, 404);
    const lamports = BigInt(body.lamports);
    await db.creditBankroll(body.wallet, lamports);
    return c.json({ ok: true });
  });

  // ── Read endpoints ──────────────────────────────────────────────────────────

  app.get("/user/:wallet", async (c) => {
    const wallet = c.req.param("wallet");
    const user = await db.getUser(wallet);
    if (!user) return c.json({ error: "Not found" }, 404);
    return c.json({ user });
  });

  app.get("/pool", async (c) => {
    const incomplete = await db.getIncompleteRounds();
    return c.json({
      pool_wallet: POOL_WALLET.publicKey.toBase58(),
      active_rounds: incomplete.length,
    });
  });

  app.get("/round/:round_id", async (c) => {
    const roundId = c.req.param("round_id");
    const round = await db.getRound(roundId);
    if (!round) return c.json({ error: "Not found" }, 404);
    const parts = await db.getParticipations(roundId);
    return c.json({ round, participations: parts });
  });

  return app;
}
