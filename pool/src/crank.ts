import { Connection, PublicKey } from "@solana/web3.js";
import { fetchTreasuryAccount, getTreasuryAddress } from "@sphalerite-foundry/zinc-ts-sdk/codama-ts-custom";
import * as db from "./db.js";
import * as chain from "./chain.js";
import * as ledger from "./ledger.js";
import * as payout from "./payout.js";
import {
  RPC_URL,
  POOL_WALLET,
  TEAM_WALLET,
  BONUS_TOKEN_MINT,
  CRANK_INTERVAL_MS,
  CLAIM_GRACE_MS,
} from "./config.js";

const connection = new Connection(RPC_URL, "confirmed");
let zincMint: PublicKey | null = null;

async function getZincMint(): Promise<PublicKey> {
  if (zincMint) return zincMint;
  const treasury = getTreasuryAddress()[0];
  const treasuryAccount = await fetchTreasuryAccount(connection, treasury);
  zincMint = new PublicKey(treasuryAccount.data.zincMint);
  return zincMint;
}

// ── Process an incomplete round through its lifecycle ─────────────────────────

async function processRound(round: db.Round): Promise<void> {
  const roundId = BigInt(round.round_id);

  if (round.status === "deployed") {
    const miner = await chain.readMiner(connection, roundId);
    if (!miner) {
      console.log(`[${round.round_id}] Miner account not found — skipping`);
      return;
    }
    if (miner.winningStake !== null) {
      console.log(`[${round.round_id}] Settled — entering grace window`);
      await db.updateRound(round.round_id, {
        status: "settling",
        settled_at: new Date(),
      });
    }
    return;
  }

  if (round.status === "settling") {
    const settledAt = round.settled_at?.getTime() ?? 0;
    const elapsed = Date.now() - settledAt;
    if (elapsed < CLAIM_GRACE_MS) {
      console.log(
        `[${round.round_id}] Grace window: ${Math.floor((CLAIM_GRACE_MS - elapsed) / 1000)}s remaining`,
      );
      return;
    }

    console.log(`[${round.round_id}] Claiming`);
    await db.updateRound(round.round_id, { status: "claiming" });

    let bonusBalanceBefore = 0n;
    if (BONUS_TOKEN_MINT) {
      bonusBalanceBefore = await chain.getBonusTokenBalance(
        connection,
        BONUS_TOKEN_MINT,
      );
    }

    let solReceived: bigint;
    let zincReceived: bigint;
    try {
      ({ solReceived, zincReceived } = await chain.claimRound(
        connection,
        roundId,
      ));
    } catch (err) {
      console.error(`[${round.round_id}] Claim failed:`, err);
      await db.updateRound(round.round_id, {
        status: "failed",
        error: String(err),
      });
      return;
    }

    let bonusReceived = 0n;
    if (BONUS_TOKEN_MINT) {
      const bonusBalanceAfter = await chain.getBonusTokenBalance(
        connection,
        BONUS_TOKEN_MINT,
      );
      bonusReceived =
        bonusBalanceAfter > bonusBalanceBefore
          ? bonusBalanceAfter - bonusBalanceBefore
          : 0n;
    }

    const feeReceived = BigInt(round.total_fee ?? "0");

    await db.updateRound(round.round_id, {
      status: "claimed",
      claimed_at: new Date(),
      sol_received: solReceived,
      zinc_received: zincReceived,
      bonus_received: bonusReceived,
    });

    // Sweep 1% fee to team wallet
    if (feeReceived > 0n) {
      try {
        const feeSig = await chain.sweepFeesToTeam(
          connection,
          TEAM_WALLET,
          feeReceived,
        );
        if (feeSig) {
          console.log(`[${round.round_id}] Fee swept: ${feeSig}`);
        }
      } catch (err) {
        console.error(`[${round.round_id}] Fee sweep failed (non-fatal):`, err);
      }
    }

    console.log(
      `[${round.round_id}] Claimed — SOL: ${solReceived} lamports, ZINC: ${zincReceived}, bonus: ${bonusReceived}`,
    );
    return;
  }

  if (round.status === "claimed") {
    console.log(`[${round.round_id}] Attributing`);
    await db.updateRound(round.round_id, { status: "paying" });

    await ledger.attributeRound(
      round.round_id,
      BigInt(round.sol_received ?? "0"),
      BigInt(round.zinc_received ?? "0"),
      BigInt(round.bonus_received ?? "0"),
    );

    await db.updateRound(round.round_id, { status: "done" });
    console.log(`[${round.round_id}] Done`);
    return;
  }
}

// ── Deploy for a new active round ─────────────────────────────────────────────

async function maybeDeployNewRound(activeRoundId: bigint): Promise<void> {
  const roundIdStr = activeRoundId.toString();
  const existing = await db.getRound(roundIdStr);
  if (existing) return; // Already handled this round

  console.log(`[${roundIdStr}] New round — debiting participants`);

  // Insert placeholder so concurrent ticks don't double-deploy
  await db.insertRound(roundIdStr, "deploying");

  let debitResult: ledger.DebitResult;
  try {
    debitResult = await ledger.debitParticipants(activeRoundId);
  } catch (err) {
    console.error(`[${roundIdStr}] Debit failed:`, err);
    await db.updateRound(roundIdStr, { status: "failed", error: String(err) });
    return;
  }

  if (debitResult.totalZincLamports === 0n) {
    console.log(`[${roundIdStr}] No participants — skipping`);
    await db.updateRound(roundIdStr, { status: "skipped" });
    return;
  }

  console.log(
    `[${roundIdStr}] Deploying ${debitResult.totalZincLamports} lamports for ${debitResult.participations.length} miners`,
  );

  let sig: string;
  try {
    sig = await chain.deployRound(
      connection,
      activeRoundId,
      debitResult.totalZincLamports,
      TEAM_WALLET,
    );
  } catch (err) {
    console.error(`[${roundIdStr}] Deploy failed:`, err);
    await db.updateRound(roundIdStr, { status: "failed", error: String(err) });
    // Refund bankrolls
    for (const p of debitResult.participations) {
      await db.creditBankroll(p.wallet, p.bankrollDebit);
    }
    return;
  }

  await db.updateRound(roundIdStr, {
    status: "deployed",
    total_deployed: debitResult.totalZincLamports,
    total_fee: debitResult.totalFee,
    deploy_tx: sig,
    deployed_at: new Date(),
  });

  console.log(`[${roundIdStr}] Deployed: ${sig}`);
}

// ── Main crank tick ───────────────────────────────────────────────────────────

async function tick(): Promise<void> {
  let board: { activeRoundId: bigint | null };
  try {
    board = await chain.readBoard(connection);
  } catch (err) {
    console.error("Board read failed:", err);
    return;
  }

  // Process in-flight rounds
  const inFlight = await db.getIncompleteRounds();
  for (const round of inFlight) {
    try {
      await processRound(round);
    } catch (err) {
      console.error(`[${round.round_id}] Unexpected error:`, err);
    }
  }

  // Deploy for new active round
  if (board.activeRoundId !== null) {
    try {
      await maybeDeployNewRound(board.activeRoundId);
    } catch (err) {
      console.error("Deploy tick error:", err);
    }
  }

  // Process outgoing payouts
  try {
    await payout.processSolPayouts(connection);
    const mint = await getZincMint();
    await payout.processZincPayouts(connection, mint);
    if (BONUS_TOKEN_MINT) {
      await payout.processBonusPayouts(connection, BONUS_TOKEN_MINT);
    }
    await payout.processWithdrawals(connection);
  } catch (err) {
    console.error("Payout processing error:", err);
  }
}

// ── Start ─────────────────────────────────────────────────────────────────────

export async function startCrank(): Promise<void> {
  console.log("Pool wallet:", POOL_WALLET.publicKey.toBase58());
  console.log("RPC:", RPC_URL);
  console.log(
    "Balance:",
    (await connection.getBalance(POOL_WALLET.publicKey)) / 1e9,
    "SOL",
  );

  // Ensure pool ZINC ATA exists
  const mint = await getZincMint();
  await chain.ensurePoolZincAta(connection, mint);

  console.log("Crank started");
  setInterval(() => {
    tick().catch((err) => console.error("Tick error:", err));
  }, CRANK_INTERVAL_MS);

  // Run first tick immediately
  await tick();
}
