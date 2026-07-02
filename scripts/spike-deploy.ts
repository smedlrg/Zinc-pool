/**
 * spike-deploy.ts
 *
 * Off-chain script for the BonanaPool CPI spike.
 *
 * What it does:
 *   1. Funds the vault PDA from a throwaway keypair.
 *   2. Reads the current active round and stockpile from Zinc's board account.
 *   3. Encrypts an all-tiles mask using the Arcium MXE's X25519 public key.
 *   4. Calls bonana_spike::spike_deploy, which CPIs into Zinc's deploy_round
 *      with the vault PDA as the signing player.
 *   5. Asserts that a Zinc miner account now exists for (round_id, vault_pda).
 *
 * Pre-conditions:
 *   - PAYER_KEYPAIR env var: path to throwaway keypair JSON (default: ./throwaway-keypair.json)
 *   - PROGRAM_ID env var: bonana_spike program ID after deploy
 *   - MAINNET_RPC env var: mainnet RPC URL (default: https://api.mainnet-beta.solana.com)
 *   - The bonana_spike program must already be deployed to mainnet.
 *   - Run: `anchor build && anchor deploy --provider.cluster mainnet` first.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  Connection,
  Keypair,
  PublicKey,
  SystemProgram,
  Transaction,
  TransactionInstruction,
  ComputeBudgetProgram,
  sendAndConfirmTransaction,
  LAMPORTS_PER_SOL,
} from "@solana/web3.js";
import { AnchorProvider, Program, Wallet, BN, Idl } from "@coral-xyz/anchor";
import {
  createPacker,
  RescueCipher,
  x25519,
  getMXEPublicKey,
  getMXEAccAddress,
} from "@arcium-hq/client";

// ── Custom SDK imports (from vendored zinc-ts-sdk) ──
// These use the web3.js-based custom wrappers, not the codama-ts kit bindings.
import {
  getBoardAddress,
  getConfigAddress,
  getTreasuryAddress,
  getRoundAddress,
  getMinerAddress,
  getPlayerProfileAddress,
  getStockpileAddress,
} from "@sphalerite-foundry/zinc-ts-sdk/codama-ts-custom";

// ── Constants ──
const ZINC_PROGRAM_ID = new PublicKey(
  "zincUFpnqYwdYMc1KfH6rKcBvbcdVtHKckKhvrHLDsV"
);

const STOCKPILE_SOL_VAULT_SEED = "stockpile-sol-vault";
const BONANZA_SOL_VAULT_SEED = "bonanza-sol-vault";
const BUYBACK_SOL_VAULT_SEED = "buyback-sol-vault";

// Heap frame required by Zinc's deploy_round (from zinc-ts-sdk).
const DEPLOY_ROUND_HEAP_FRAME_BYTES = 256 * 1024;

// ── Helpers ──

function loadKeypair(filePath: string): Keypair {
  const raw = fs.readFileSync(path.resolve(filePath), "utf-8");
  return Keypair.fromSecretKey(Uint8Array.from(JSON.parse(raw)));
}

/** Serialize a bigint as an 8-byte little-endian Uint8Array. */
function u64ToLE(n: bigint | number): Uint8Array {
  const buf = Buffer.allocUnsafe(8);
  buf.writeBigUInt64LE(BigInt(n));
  return new Uint8Array(buf);
}

/** Deserialize 16 bytes (LE) into a u128 bigint (for the nonce). */
function readU128LE(bytes: Uint8Array): bigint {
  let result = 0n;
  for (let i = 15; i >= 0; i--) result = (result << 8n) | BigInt(bytes[i]!);
  return result;
}

const TILE_COUNT = 30;

/**
 * Pack 30 uint8 tile-selection values into Arcium field elements using
 * createPacker, matching Zinc's on-chain Pack<[u8; 30]> circuit layout.
 *
 * This mirrors src/chain.ts in the zinc-pool repo exactly.
 */
function buildTileMaskPlaintext(tileValues: number[]): bigint[] {
  const fields = Array.from({ length: TILE_COUNT }, (_: unknown, i: number) => ({
    name: `tiles[${i}]`,
    type: { Integer: { signed: false as const, width: 8 } },
  }));
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const packer = createPacker<{ tiles: number[] }, Record<string, unknown>>(fields as any, "DeployMask");
  return packer.pack({ tiles: tileValues });
}

/**
 * Derive the three fixed Zinc SOL-vault PDAs (no seed args beyond the string).
 */
function getStaticVaultAddress(seed: string): PublicKey {
  const te = new TextEncoder();
  return PublicKey.findProgramAddressSync([te.encode(seed)], ZINC_PROGRAM_ID)[0];
}

// ── Board parsing (minimal, raw) ──
// We parse only the fields we need.  The Board account layout (from Codama):
//   discriminator [8]
//   active_round_id  Option<u64>  → 1-byte tag + 8-byte value if Some
//   active_stockpile_id Option<u64>
//   ... (more fields we ignore)

interface ParsedBoard {
  activeRoundId: bigint | null;
  activeStockpileId: bigint | null;
}

function parseBoard(data: Buffer): ParsedBoard {
  let offset = 8; // skip 8-byte discriminator

  function readOptionU64(): bigint | null {
    const tag = data.readUInt8(offset);
    offset += 1;
    if (tag === 0) return null;
    const val = data.readBigUInt64LE(offset);
    offset += 8;
    return val;
  }

  const activeRoundId = readOptionU64();
  const activeStockpileId = readOptionU64();
  return { activeRoundId, activeStockpileId };
}

// ── Main ──

async function main() {
  // ── Config from env ──
  const payerPath = process.env.PAYER_KEYPAIR ?? "./throwaway-keypair.json";
  const programId = new PublicKey(
    process.env.PROGRAM_ID ??
      (() => {
        throw new Error(
          "Set PROGRAM_ID env var to the deployed bonana_spike program ID"
        );
      })()
  );
  const rpcUrl =
    process.env.MAINNET_RPC ?? "https://api.mainnet-beta.solana.com";

  console.log("=== BonanaPool CPI Spike ===");
  console.log("RPC:", rpcUrl);
  console.log("Program:", programId.toBase58());

  // ── Connect ──
  const connection = new Connection(rpcUrl, "confirmed");
  const payer = loadKeypair(payerPath);
  console.log("Payer:", payer.publicKey.toBase58());

  const balance = await connection.getBalance(payer.publicKey);
  console.log(`Payer balance: ${balance / LAMPORTS_PER_SOL} SOL`);
  if (balance < 0.1 * LAMPORTS_PER_SOL) {
    throw new Error(
      `Payer has insufficient balance (${balance / LAMPORTS_PER_SOL} SOL). ` +
        "Fund with at least 0.1 SOL before running."
    );
  }

  // ── Vault PDA ──
  const [vaultPda] = PublicKey.findProgramAddressSync(
    [Buffer.from("vault")],
    programId
  );
  console.log("Vault PDA:", vaultPda.toBase58());

  // ── Read Zinc board ──
  const [boardAddr] = getBoardAddress();
  console.log("Board:", boardAddr.toBase58());
  const boardInfo = await connection.getAccountInfo(boardAddr);
  if (!boardInfo) throw new Error("Zinc board account not found on mainnet");
  const board = parseBoard(boardInfo.data as Buffer);

  console.log(
    "activeRoundId:",
    board.activeRoundId !== null ? board.activeRoundId.toString() : "null"
  );
  console.log(
    "activeStockpileId:",
    board.activeStockpileId !== null ? board.activeStockpileId.toString() : "null"
  );

  if (board.activeRoundId === null) {
    throw new Error(
      "No active round on Zinc right now. Wait for a round to open and retry."
    );
  }

  const roundId = board.activeRoundId;

  // ── Derive all Zinc PDAs ──
  const [configAddr] = getConfigAddress();
  const [roundAddr] = getRoundAddress(roundId);
  const [minerAddr] = getMinerAddress(roundId, vaultPda);
  const [playerProfileAddr] = getPlayerProfileAddress(vaultPda);
  const [treasuryAddr] = getTreasuryAddress();
  const stockpileSolVault = getStaticVaultAddress(STOCKPILE_SOL_VAULT_SEED);
  const bonanzaSolVault = getStaticVaultAddress(BONANZA_SOL_VAULT_SEED);
  const buybackSolVault = getStaticVaultAddress(BUYBACK_SOL_VAULT_SEED);

  // Active stockpile (optional account; Zinc program ID acts as null sentinel).
  const stockpileAddr =
    board.activeStockpileId !== null
      ? getStockpileAddress(board.activeStockpileId)[0]
      : ZINC_PROGRAM_ID;

  console.log("Round:", roundAddr.toBase58(), `(id=${roundId})`);
  console.log("Miner:", minerAddr.toBase58());
  console.log("PlayerProfile:", playerProfileAddr.toBase58());
  console.log("Stockpile:", stockpileAddr.toBase58());

  // ── Check if miner already exists ──
  const existingMiner = await connection.getAccountInfo(minerAddr);
  if (existingMiner) {
    console.log("\n✓ Miner account already exists — spike already succeeded!");
    console.log("  Miner:", minerAddr.toBase58());
    return;
  }

  // ── Fund vault if needed ──
  // Min deploy is ~0.05 SOL; add 0.01 SOL buffer for Zinc treasury fee & rent.
  const DEPLOY_AMOUNT_LAMPORTS = 55_000_000n; // 0.055 SOL
  const VAULT_TARGET_LAMPORTS = DEPLOY_AMOUNT_LAMPORTS + 2_000_000n; // +0.002 SOL buffer

  const vaultBalance = BigInt(
    (await connection.getBalance(vaultPda))
  );
  if (vaultBalance < VAULT_TARGET_LAMPORTS) {
    const needed = VAULT_TARGET_LAMPORTS - vaultBalance;
    console.log(`\nFunding vault with ${Number(needed) / LAMPORTS_PER_SOL} SOL…`);
    const fundTx = new Transaction().add(
      SystemProgram.transfer({
        fromPubkey: payer.publicKey,
        toPubkey: vaultPda,
        lamports: Number(needed),
      })
    );
    const fundSig = await sendAndConfirmTransaction(connection, fundTx, [payer]);
    console.log("  Fund tx:", fundSig);
  } else {
    console.log(
      `\nVault already funded (${Number(vaultBalance) / LAMPORTS_PER_SOL} SOL)`
    );
  }

  // ── Arcium mask encryption ──
  // Get the Zinc program's MXE X25519 public key.
  // We use AnchorProvider here because getMXEPublicKey expects one.
  const provider = new AnchorProvider(
    connection,
    new Wallet(payer),
    { commitment: "confirmed" }
  );

  console.log("\nFetching Zinc MXE public key…");
  let mxePublicKey: Uint8Array;
  try {
    const result = await getMXEPublicKey(provider, ZINC_PROGRAM_ID);
    if (!result) {
      throw new Error(
        "getMXEPublicKey returned null — MXE account may not exist on mainnet.\n" +
          "MXE account: " + getMXEAccAddress(ZINC_PROGRAM_ID).toBase58()
      );
    }
    mxePublicKey = result;
    console.log("MXE pubkey (hex):", Buffer.from(mxePublicKey).toString("hex"));
  } catch (err) {
    throw new Error(
      `Failed to fetch MXE public key: ${err}\n` +
        "Ensure the Arcium MXE account for the Zinc program exists on mainnet.\n" +
        "MXE account: " + getMXEAccAddress(ZINC_PROGRAM_ID).toBase58()
    );
  }

  // Generate ephemeral X25519 keypair.
  const ephemeralPrivKey = x25519.utils.randomSecretKey();
  const maskEncryptionKey = x25519.getPublicKey(ephemeralPrivKey);

  // Derive shared secret and instantiate cipher.
  const sharedSecret = x25519.getSharedSecret(ephemeralPrivKey, mxePublicKey);
  const cipher = new RescueCipher(sharedSecret);

  // Random 16-byte nonce → u128 LE bigint.
  const nonceBytes = crypto.getRandomValues(new Uint8Array(16));
  const maskNonce = readU128LE(nonceBytes);

  // Pack all-tiles mask via Arcium's canonical packer (matches Pack<[u8;30]> on-chain).
  const plaintext = buildTileMaskPlaintext(Array(TILE_COUNT).fill(1));
  const blocks = cipher.encrypt(plaintext, nonceBytes);

  if (blocks.length < 2) {
    throw new Error(`Expected 2 ciphertext blocks, got ${blocks.length}.`);
  }
  const maskCiphertext = new Uint8Array(64);
  maskCiphertext.set(Uint8Array.from(blocks[0]!), 0);
  maskCiphertext.set(Uint8Array.from(blocks[1]!), 32);

  console.log("mask_encryption_key:", Buffer.from(maskEncryptionKey).toString("hex"));
  console.log("mask_nonce:", maskNonce.toString());

  // ── Load program IDL and build instruction ──
  // After `anchor build`, the IDL lives at ./target/idl/bonana_spike.json
  // relative to the workspace root.  We load it from there.
  const idlPath = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    "../target/idl/bonana_spike.json"
  );
  if (!fs.existsSync(idlPath)) {
    throw new Error(
      `IDL not found at ${idlPath}.\nRun 'anchor build' in the workspace root first.`
    );
  }
  const idl = JSON.parse(fs.readFileSync(idlPath, "utf-8")) as Idl;
  const program = new Program(idl, provider);

  // ── Build the spike_deploy instruction ──
  const spikeTx = new Transaction();

  // Zinc's deploy_round needs extra compute and heap.
  spikeTx.add(
    ComputeBudgetProgram.setComputeUnitLimit({ units: 1_400_000 }),
    ComputeBudgetProgram.requestHeapFrame({ bytes: DEPLOY_ROUND_HEAP_FRAME_BYTES })
  );

  const spikeIx = await (program.methods as any)
    .spikeDeploy({
      totalAmount: new BN(DEPLOY_AMOUNT_LAMPORTS.toString()),
      maskEncryptionKey: Array.from(maskEncryptionKey),
      maskNonce: new BN(maskNonce.toString()),
      maskCiphertext: Array.from(maskCiphertext),
    })
    .accounts({
      payer: payer.publicKey,
      vault: vaultPda,
      round: roundAddr,
      config: configAddr,
      miner: minerAddr,
      playerProfile: playerProfileAddr,
      board: boardAddr,
      treasury: treasuryAddr,
      stockpileSolVault: stockpileSolVault,
      bonanzaSolVault: bonanzaSolVault,
      buybackSolVault: buybackSolVault,
      stockpile: stockpileAddr,
      affiliate: ZINC_PROGRAM_ID,       // null sentinel
      affiliateProfile: ZINC_PROGRAM_ID, // null sentinel
      systemProgram: SystemProgram.programId,
    })
    .instruction();

  spikeTx.add(spikeIx);

  console.log("\nSending spike_deploy transaction…");
  console.log(
    "  This will debit ~" +
      (Number(DEPLOY_AMOUNT_LAMPORTS) / LAMPORTS_PER_SOL).toFixed(3) +
      " SOL from the vault PDA."
  );
  console.log("  Vault:", vaultPda.toBase58());

  const sig = await sendAndConfirmTransaction(connection, spikeTx, [payer], {
    commitment: "confirmed",
    maxRetries: 3,
  });
  console.log("  Tx:", sig);

  // ── Assert success ──
  const minerAccount = await connection.getAccountInfo(minerAddr);
  if (!minerAccount) {
    throw new Error(
      "SPIKE FAILED: miner account not found after transaction.\n" +
        "Check transaction logs: https://explorer.solana.com/tx/" + sig
    );
  }

  console.log("\n🎉 SPIKE SUCCEEDED!");
  console.log("  Miner account:", minerAddr.toBase58());
  console.log("  Owner:", minerAccount.owner.toBase58());
  console.log(
    "  Zinc confirmed the vault PDA (" +
      vaultPda.toBase58() +
      ") as a player for round " +
      roundId +
      "."
  );
  console.log("\nNext steps:");
  console.log("  - Verify: solana account " + minerAddr.toBase58() + " --url mainnet-beta");
  console.log("  - The full trustless pool build can begin.");
  console.log("  - Remember: add an on-chain max_total_deposits cap before any user funds.");
}

main().catch((err) => {
  console.error("\nFATAL:", err instanceof Error ? err.message : err);
  process.exit(1);
});
