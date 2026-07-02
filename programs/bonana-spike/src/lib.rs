use anchor_lang::prelude::*;
use anchor_lang::solana_program::{
    instruction::{AccountMeta, Instruction},
    program::invoke_signed,
};

declare_id!("8ftxwDd8iXMMtX1wwZv12b98EWcKyhqeQzwfkPYM5PbT");

/// deploy_round instruction discriminator (from Zinc TS SDK, DEPLOY_ROUND_DISCRIMINATOR).
const DEPLOY_ROUND_DISC: [u8; 8] = [30, 1, 160, 127, 39, 199, 134, 0];

#[program]
pub mod bonana_spike {
    use super::*;

    /// CPI into Zinc's deploy_round using the vault PDA as the signing player.
    ///
    /// The vault must already hold enough lamports to cover total_amount plus
    /// Zinc's treasury fee.  The caller is responsible for funding the vault
    /// and for computing the encrypted tile mask off-chain.
    pub fn spike_deploy(ctx: Context<SpikeDeploy>, args: SpikeDeployArgs) -> Result<()> {
        let vault_bump = ctx.bumps.vault;

        // Zinc program ID on mainnet.
        let zinc_program_id: Pubkey = "zincUFpnqYwdYMc1KfH6rKcBvbcdVtHKckKhvrHLDsV"
            .parse()
            .unwrap();

        // ── Instruction data (Borsh, same layout as Zinc's on-chain decoder) ──
        // discriminator(8) + total_amount(8) + mask_key(32) + nonce(16) + ciphertext(64) + option_tag(1)
        let mut data: Vec<u8> = Vec::with_capacity(129);
        data.extend_from_slice(&DEPLOY_ROUND_DISC);
        data.extend_from_slice(&args.total_amount.to_le_bytes());
        data.extend_from_slice(&args.mask_encryption_key);
        data.extend_from_slice(&args.mask_nonce.to_le_bytes());
        data.extend_from_slice(&args.mask_ciphertext);
        data.push(0); // zkMaskAttestation = None

        // ── Account metas (14 in the canonical order) ──
        let accounts = vec![
            AccountMeta::new(ctx.accounts.vault.key(), true),           // 0 signer
            AccountMeta::new(ctx.accounts.round.key(), false),           // 1 round
            AccountMeta::new_readonly(ctx.accounts.config.key(), false), // 2 config
            AccountMeta::new(ctx.accounts.miner.key(), false),           // 3 miner
            AccountMeta::new(ctx.accounts.player_profile.key(), false),  // 4 player_profile
            AccountMeta::new(ctx.accounts.board.key(), false),           // 5 board
            AccountMeta::new(ctx.accounts.treasury.key(), false),        // 6 treasury
            AccountMeta::new(ctx.accounts.stockpile_sol_vault.key(), false), // 7
            AccountMeta::new(ctx.accounts.bonanza_sol_vault.key(), false),   // 8
            AccountMeta::new(ctx.accounts.buyback_sol_vault.key(), false),   // 9
            AccountMeta::new_readonly(ctx.accounts.stockpile.key(), false),  // 10 optional
            AccountMeta::new_readonly(ctx.accounts.affiliate.key(), false),  // 11 optional
            AccountMeta::new(ctx.accounts.affiliate_profile.key(), false),   // 12 optional
            AccountMeta::new_readonly(ctx.accounts.system_program.key(), false), // 13
        ];

        let ix = Instruction {
            program_id: zinc_program_id,
            accounts,
            data,
        };

        // ── invoke_signed with vault PDA as signer ──
        invoke_signed(
            &ix,
            &[
                ctx.accounts.vault.to_account_info(),
                ctx.accounts.round.to_account_info(),
                ctx.accounts.config.to_account_info(),
                ctx.accounts.miner.to_account_info(),
                ctx.accounts.player_profile.to_account_info(),
                ctx.accounts.board.to_account_info(),
                ctx.accounts.treasury.to_account_info(),
                ctx.accounts.stockpile_sol_vault.to_account_info(),
                ctx.accounts.bonanza_sol_vault.to_account_info(),
                ctx.accounts.buyback_sol_vault.to_account_info(),
                ctx.accounts.stockpile.to_account_info(),
                ctx.accounts.affiliate.to_account_info(),
                ctx.accounts.affiliate_profile.to_account_info(),
                ctx.accounts.system_program.to_account_info(),
            ],
            &[&[b"vault", &[vault_bump]]],
        )?;

        msg!(
            "spike_deploy: miner created at {}",
            ctx.accounts.miner.key()
        );

        Ok(())
    }
}

/// Arguments for spike_deploy.
#[derive(AnchorSerialize, AnchorDeserialize, Clone)]
pub struct SpikeDeployArgs {
    /// Gross lamports committed (before Zinc's treasury skim).
    pub total_amount: u64,
    /// Ephemeral X25519 public key used to encrypt the tile mask.
    pub mask_encryption_key: [u8; 32],
    /// Rescue CTR nonce (u128 LE).
    pub mask_nonce: u128,
    /// 64-byte ciphertext for Pack<[u8;30]> encrypted tile mask.
    pub mask_ciphertext: [u8; 64],
}

#[derive(Accounts)]
pub struct SpikeDeploy<'info> {
    /// Transaction fee payer.
    #[account(mut)]
    pub payer: Signer<'info>,

    /// Vault PDA — holds the SOL for the deploy; signs the Zinc CPI.
    /// No on-chain data; funded externally before calling this instruction.
    /// CHECK: PDA seeds verified; no data.
    #[account(
        mut,
        seeds = [b"vault"],
        bump,
    )]
    pub vault: UncheckedAccount<'info>,

    // ── Zinc PDAs (all unchecked — validated by Zinc on-chain) ──

    /// CHECK: Zinc round PDA, must match the active round.
    #[account(mut)]
    pub round: UncheckedAccount<'info>,

    /// CHECK: Zinc config singleton PDA.
    pub config: UncheckedAccount<'info>,

    /// CHECK: Zinc miner PDA for (round_id, vault); created by deploy_round.
    #[account(mut)]
    pub miner: UncheckedAccount<'info>,

    /// CHECK: Zinc player-profile PDA for the vault pubkey.
    #[account(mut)]
    pub player_profile: UncheckedAccount<'info>,

    /// CHECK: Zinc board singleton PDA.
    #[account(mut)]
    pub board: UncheckedAccount<'info>,

    /// CHECK: Zinc treasury PDA.
    #[account(mut)]
    pub treasury: UncheckedAccount<'info>,

    /// CHECK: Zinc stockpile SOL vault PDA.
    #[account(mut)]
    pub stockpile_sol_vault: UncheckedAccount<'info>,

    /// CHECK: Zinc bonanza SOL vault PDA.
    #[account(mut)]
    pub bonanza_sol_vault: UncheckedAccount<'info>,

    /// CHECK: Zinc buyback SOL vault PDA.
    #[account(mut)]
    pub buyback_sol_vault: UncheckedAccount<'info>,

    /// CHECK: Active stockpile PDA, or Zinc program ID if no stockpile.
    pub stockpile: UncheckedAccount<'info>,

    /// CHECK: Affiliate pubkey, or Zinc program ID if none.
    pub affiliate: UncheckedAccount<'info>,

    /// CHECK: Affiliate player-profile PDA, or Zinc program ID if none.
    #[account(mut)]
    pub affiliate_profile: UncheckedAccount<'info>,

    pub system_program: Program<'info, System>,
}
