import {
  AnchorProvider,
  Wallet,
} from "@coral-xyz/anchor";
import {
  getMXEPublicKey,
  RescueCipher,
  x25519,
  createPacker,
} from "@arcium-hq/client";
import {
  Connection,
  Keypair,
  PublicKey,
  Transaction,
  SystemProgram,
  sendAndConfirmTransaction,
  LAMPORTS_PER_SOL,
} from "@solana/web3.js";
import {
  getAssociatedTokenAddress,
  TOKEN_PROGRAM_ID,
  ASSOCIATED_TOKEN_PROGRAM_ID,
} from "@solana/spl-token";
import {
  buildDeployRoundInstructions,
  buildCreditRoundRewardsInstruction,
  buildClaimRoundSolInstruction,
  buildClaimPlayerSolRewardsInstruction,
  buildClaimPlayerZincRewardsInstruction,
  fetchBoardAccount,
  fetchMinerAccount,
  fetchPlayerProfileAccount,
  getMinerAddress,
  getPlayerProfileAddress,
  getClassicAtaAddress,
  unwrapOption,
} from "@sphalerite-foundry/zinc-ts-sdk/codama-ts-custom";
import { POOL_WALLET, MAX_TOTAL_DEPLOY_LAMPORTS } from "./config.js";

const ZINC_PROGRAM_ID = new PublicKey(
  "zincUFpnqYwdYMc1KfH6rKcBvbcdVtHKckKhvrHLDsV",
);
const TILE_COUNT = 30;

function buildTileMaskPlaintext(tileValues: number[]): bigint[] {
  const fields = Array.from({ length: TILE_COUNT }, (_, i) => ({
    name: `tiles[${i}]`,
    type: { Integer: { signed: false as const, width: 8 } },
  }));
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const packer = createPacker<{ tiles: number[] }, Record<string, unknown>>(
    fields as any,
    "DeployMask",
  );
  return packer.pack({ tiles: tileValues });
}

function readU128LE(bytes: Uint8Array): bigint {
  let result = 0n;
  for (let i = 15; i >= 0; i--) result = (result << 8n) | BigInt(bytes[i]!);
  return result;
}

async function buildEncryptedMask(
  connection: Connection,
  wallet: Keypair,
): Promise<{
  maskEncryptionKey: Uint8Array;
  maskNonce: bigint;
  maskCiphertext: Uint8Array;
}> {
  const provider = new AnchorProvider(connection, new Wallet(wallet), {
    commitment: "confirmed",
  });

  const mxePublicKey = await getMXEPublicKey(provider, ZINC_PROGRAM_ID);
  if (!mxePublicKey) throw new Error("Failed to fetch MXE public key");

  const ephemeralPrivKey = x25519.utils.randomSecretKey();
  const maskEncryptionKey = x25519.getPublicKey(ephemeralPrivKey);
  const sharedSecret = x25519.getSharedSecret(ephemeralPrivKey, mxePublicKey);
  const cipher = new RescueCipher(sharedSecret);

  const nonceBytes = crypto.getRandomValues(new Uint8Array(16));
  const maskNonce = readU128LE(nonceBytes);

  const plaintext = buildTileMaskPlaintext(Array(TILE_COUNT).fill(1));
  const blocks = cipher.encrypt(plaintext, nonceBytes);
  if (blocks.length < 2) throw new Error("Expected 2 ciphertext blocks");

  const maskCiphertext = new Uint8Array(64);
  maskCiphertext.set(Uint8Array.from(blocks[0]!), 0);
  maskCiphertext.set(Uint8Array.from(blocks[1]!), 32);

  return { maskEncryptionKey, maskNonce, maskCiphertext };
}

// ── Board ────────────────────────────────────────────────────────────────────

export async function readBoard(connection: Connection): Promise<{
  activeRoundId: bigint | null;
  waitingRoundId: bigint | null;
}> {
  const board = await fetchBoardAccount(connection);
  return {
    activeRoundId: unwrapOption(board.data.activeRoundId) ?? null,
    waitingRoundId: unwrapOption(board.data.waitingRoundId) ?? null,
  };
}

// ── Miner ────────────────────────────────────────────────────────────────────

export async function readMiner(
  connection: Connection,
  roundId: bigint,
): Promise<{ winningStake: bigint | null; solClaimed: boolean; zincCredited: boolean } | null> {
  const minerAddress = getMinerAddress(roundId, POOL_WALLET.publicKey)[0];
  const info = await connection.getAccountInfo(minerAddress);
  if (!info) return null;
  const miner = await fetchMinerAccount(connection, minerAddress);
  return {
    winningStake: unwrapOption(miner.data.winningStake) ?? null,
    solClaimed: miner.data.solClaimed,
    zincCredited: miner.data.zincCredited,
  };
}

// ── Deploy ───────────────────────────────────────────────────────────────────

export async function deployRound(
  connection: Connection,
  roundId: bigint,
  totalLamports: bigint,
  affiliateWallet: PublicKey,
): Promise<string> {
  if (totalLamports > MAX_TOTAL_DEPLOY_LAMPORTS) {
    throw new Error(
      `Safety cap: ${totalLamports} > ${MAX_TOTAL_DEPLOY_LAMPORTS} lamports`,
    );
  }

  const poolBalance = BigInt(
    await connection.getBalance(POOL_WALLET.publicKey),
  );
  if (poolBalance < totalLamports + BigInt(0.01 * LAMPORTS_PER_SOL)) {
    throw new Error(
      `Pool wallet underfunded: has ${poolBalance}, need ${totalLamports}`,
    );
  }

  const { maskEncryptionKey, maskNonce, maskCiphertext } =
    await buildEncryptedMask(connection, POOL_WALLET);

  const ixs = await buildDeployRoundInstructions({
    connection,
    signer: POOL_WALLET.publicKey,
    affiliate: affiliateWallet,
    roundId,
    totalAmount: totalLamports,
    maskEncryptionKey,
    maskNonce,
    maskCiphertext,
  });

  const tx = new Transaction();
  ixs.forEach((ix) => tx.add(ix));

  return sendAndConfirmTransaction(connection, tx, [POOL_WALLET], {
    commitment: "confirmed",
    maxRetries: 3,
  });
}

// ── Claim ────────────────────────────────────────────────────────────────────

export async function claimRound(
  connection: Connection,
  roundId: bigint,
): Promise<{ solReceived: bigint; zincReceived: bigint }> {
  const player = POOL_WALLET.publicKey;

  // 1. Credit round rewards (ZINC → playerProfile)
  const creditIx = await buildCreditRoundRewardsInstruction({
    connection,
    signer: player,
    player,
    roundId,
  });
  const creditTx = new Transaction().add(creditIx);
  await sendAndConfirmTransaction(connection, creditTx, [POOL_WALLET], {
    commitment: "confirmed",
    maxRetries: 3,
  });

  // 2. Claim round SOL (SOL → playerProfile, includes bonanza SOL)
  const claimSolIx = buildClaimRoundSolInstruction({
    signer: player,
    player,
    roundId,
  });
  const claimSolTx = new Transaction().add(claimSolIx);
  await sendAndConfirmTransaction(connection, claimSolTx, [POOL_WALLET], {
    commitment: "confirmed",
    maxRetries: 3,
  });

  // 3. Read playerProfile to snapshot pending claimable amounts
  const profileAddress = getPlayerProfileAddress(player)[0];
  const profile = await fetchPlayerProfileAccount(connection, profileAddress);
  const pendingSol = profile.data.claimableRoundSolLamports;
  const pendingZinc =
    profile.data.claimableRoundZincRewards + profile.data.refinedRoundZincRewards;

  // 4. Claim player SOL rewards (playerProfile → wallet)
  const claimPlayerSolIx = await buildClaimPlayerSolRewardsInstruction({
    signer: player,
  });
  const claimPlayerSolTx = new Transaction().add(claimPlayerSolIx);
  await sendAndConfirmTransaction(
    connection,
    claimPlayerSolTx,
    [POOL_WALLET],
    { commitment: "confirmed", maxRetries: 3 },
  );

  // 5. Claim player ZINC rewards (playerProfile → pool ZINC ATA)
  const claimZincIx = await buildClaimPlayerZincRewardsInstruction({
    connection,
    signer: player,
  });
  const claimZincTx = new Transaction().add(claimZincIx);
  await sendAndConfirmTransaction(connection, claimZincTx, [POOL_WALLET], {
    commitment: "confirmed",
    maxRetries: 3,
  });

  return {
    solReceived: BigInt(pendingSol.toString()),
    zincReceived: BigInt(pendingZinc.toString()),
  };
}

// ── Bonus token balance ──────────────────────────────────────────────────────

export async function getBonusTokenBalance(
  connection: Connection,
  mint: PublicKey,
): Promise<bigint> {
  const ata = getClassicAtaAddress(POOL_WALLET.publicKey, mint);
  const info = await connection.getTokenAccountBalance(ata).catch(() => null);
  if (!info) return 0n;
  return BigInt(info.value.amount);
}

// ── ZINC ATA setup ───────────────────────────────────────────────────────────

export async function ensurePoolZincAta(
  connection: Connection,
  zincMint: PublicKey,
): Promise<void> {
  const ata = await getAssociatedTokenAddress(
    zincMint,
    POOL_WALLET.publicKey,
    false,
    TOKEN_PROGRAM_ID,
    ASSOCIATED_TOKEN_PROGRAM_ID,
  );
  const info = await connection.getAccountInfo(ata);
  if (info) return;

  const { createAssociatedTokenAccountInstruction } = await import(
    "@solana/spl-token"
  );
  const tx = new Transaction().add(
    createAssociatedTokenAccountInstruction(
      POOL_WALLET.publicKey,
      ata,
      POOL_WALLET.publicKey,
      zincMint,
    ),
  );
  await sendAndConfirmTransaction(connection, tx, [POOL_WALLET], {
    commitment: "confirmed",
  });
}

// ── Fee sweep ────────────────────────────────────────────────────────────────

export async function sweepFeesToTeam(
  connection: Connection,
  teamWallet: PublicKey,
  lamports: bigint,
): Promise<string | null> {
  if (lamports < BigInt(0.001 * LAMPORTS_PER_SOL)) return null;
  const tx = new Transaction().add(
    SystemProgram.transfer({
      fromPubkey: POOL_WALLET.publicKey,
      toPubkey: teamWallet,
      lamports: Number(lamports),
    }),
  );
  return sendAndConfirmTransaction(connection, tx, [POOL_WALLET], {
    commitment: "confirmed",
    maxRetries: 3,
  });
}
