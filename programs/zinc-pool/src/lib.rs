use anchor_lang::prelude::*;
use anchor_lang::solana_program::{
    instruction::{AccountMeta, Instruction},
    program::invoke_signed,
    system_instruction,
};
use anchor_spl::token::{self, Token, TokenAccount, Transfer as SplTransfer};

declare_id!("CSWiW1E1n6LUdUsqnjZ6qaa9VhLijQYotvboT59ZJJ8j");

const ZINC_PROGRAM: Pubkey = pubkey!("zincUFpnqYwdYMc1KfH6rKcBvbcdVtHKckKhvrHLDsV");

// Zinc instruction discriminators (from codama-generated TS SDK)
const DEPLOY_ROUND_DISC: [u8; 8] = [30, 1, 160, 127, 39, 199, 134, 0];
const CLAIM_SOL_DISC: [u8; 8] = [252, 223, 200, 209, 252, 5, 243, 65];
const CLAIM_ZINC_DISC: [u8; 8] = [65, 17, 118, 123, 60, 247, 49, 165];

pub const STATUS_LOCKING: u8 = 0;
pub const STATUS_DEPLOYED: u8 = 1;
pub const STATUS_SOL_CLAIMED: u8 = 2;
pub const STATUS_ZINC_CLAIMED: u8 = 3;

// â”€â”€ State â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

#[account]
#[derive(InitSpace)]
pub struct PoolConfig {
    pub authority: Pubkey,
    pub team_wallet: Pubkey,
    pub fee_bps: u64,
    pub max_total_deposits: u64,
    pub vault_bump: u8,
    pub bump: u8,
}

#[account]
#[derive(InitSpace)]
pub struct UserAccount {
    pub wallet: Pubkey,
    pub balance: u64,
    pub deploy_per_round: u64,
    pub mining_enabled: bool,
    pub bump: u8,
}

#[account]
#[derive(InitSpace)]
pub struct RoundRecord {
    pub round_id: u64,
    pub status: u8,
    pub total_deployed: u64,
    pub total_fee: u64,
    pub sol_received: u64,
    pub zinc_received: u64,
    pub total_participants: u32,
    pub bump: u8,
}

#[account]
#[derive(InitSpace)]
pub struct Participation {
    pub round_id: u64,
    pub user: Pubkey,
    pub bankroll_debit: u64,
    pub zinc_lamports: u64,
    pub fee_lamports: u64,
    pub sol_paid: bool,
    pub zinc_paid: bool,
    pub bump: u8,
}

// â”€â”€ Errors â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

#[error_code]
pub enum PoolError {
    #[msg("amount must be greater than zero")]
    ZeroAmount,
    #[msg("user balance is insufficient")]
    InsufficientBalance,
    #[msg("mining is disabled for this user")]
    MiningDisabled,
    #[msg("round is already deployed")]
    RoundAlreadyDeployed,
    #[msg("no participants locked for this round")]
    NoParticipants,
    #[msg("total deploy exceeds pool safety cap")]
    CapExceeded,
    #[msg("round is not in the expected status")]
    InvalidRoundStatus,
    #[msg("payout already made for this participation")]
    AlreadyPaid,
}

// â”€â”€ Program â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

#[program]
pub mod zinc_pool {
    use super::*;

    /// One-time pool initialisation. Caller becomes the authority (crank).
    pub fn initialize(
        ctx: Context<Initialize>,
        team_wallet: Pubkey,
        fee_bps: u64,
        max_total_deposits: u64,
    ) -> Result<()> {
        let cfg = &mut ctx.accounts.pool_config;
        cfg.authority = ctx.accounts.authority.key();
        cfg.team_wallet = team_wallet;
        cfg.fee_bps = fee_bps;
        cfg.max_total_deposits = max_total_deposits;
        cfg.vault_bump = ctx.bumps.vault;
        cfg.bump = ctx.bumps.pool_config;
        Ok(())
    }

    /// User deposits SOL into the pool vault and their on-chain balance is credited.
    pub fn deposit(ctx: Context<Deposit>, amount: u64) -> Result<()> {
        require!(amount > 0, PoolError::ZeroAmount);

        let cpi_ctx = CpiContext::new(
            ctx.accounts.system_program.to_account_info(),
            anchor_lang::system_program::Transfer {
                from: ctx.accounts.user.to_account_info(),
                to: ctx.accounts.vault.to_account_info(),
            },
        );
        anchor_lang::system_program::transfer(cpi_ctx, amount)?;

        let ua = &mut ctx.accounts.user_account;
        ua.wallet = ctx.accounts.user.key();
        ua.bump = ctx.bumps.user_account;
        ua.balance = ua.balance.saturating_add(amount);
        Ok(())
    }

    /// User withdraws available (unlocked) SOL from the pool vault to their wallet.
    pub fn withdraw(ctx: Context<Withdraw>, amount: u64) -> Result<()> {
        require!(amount > 0, PoolError::ZeroAmount);
        let ua = &mut ctx.accounts.user_account;
        require!(ua.balance >= amount, PoolError::InsufficientBalance);
        ua.balance -= amount;

        let vault_bump = ctx.accounts.pool_config.vault_bump;
        invoke_signed(
            &system_instruction::transfer(
                ctx.accounts.vault.key,
                ctx.accounts.user.key,
                amount,
            ),
            &[
                ctx.accounts.vault.to_account_info(),
                ctx.accounts.user.to_account_info(),
                ctx.accounts.system_program.to_account_info(),
            ],
            &[&[b"vault", &[vault_bump]]],
        )?;
        Ok(())
    }

    /// User configures their per-round deploy size and enables/disables mining.
    pub fn update_settings(
        ctx: Context<UpdateSettings>,
        deploy_per_round: u64,
        mining_enabled: bool,
    ) -> Result<()> {
        let ua = &mut ctx.accounts.user_account;
        ua.deploy_per_round = deploy_per_round;
        ua.mining_enabled = mining_enabled;
        Ok(())
    }

    /// Authority creates the RoundRecord PDA for an upcoming Zinc round.
    pub fn init_round(ctx: Context<InitRound>, round_id: u64) -> Result<()> {
        let rr = &mut ctx.accounts.round_record;
        rr.round_id = round_id;
        rr.status = STATUS_LOCKING;
        rr.bump = ctx.bumps.round_record;
        Ok(())
    }

    /// Authority locks a user's balance into a round participation.
    pub fn lock_participation(
        ctx: Context<LockParticipation>,
        round_id: u64,
        amount: u64,
    ) -> Result<()> {
        require!(amount > 0, PoolError::ZeroAmount);
        let rr = &mut ctx.accounts.round_record;
        require!(rr.status == STATUS_LOCKING, PoolError::RoundAlreadyDeployed);

        let ua = &mut ctx.accounts.user_account;
        require!(ua.mining_enabled, PoolError::MiningDisabled);
        require!(ua.balance >= amount, PoolError::InsufficientBalance);

        let fee_bps = ctx.accounts.pool_config.fee_bps;
        let fee = amount.checked_mul(fee_bps).unwrap().checked_div(10_000).unwrap();
        let zinc_lamports = amount.checked_sub(fee).unwrap();

        ua.balance -= amount;

        let p = &mut ctx.accounts.participation;
        p.round_id = round_id;
        p.user = ctx.accounts.user_wallet.key();
        p.bankroll_debit = amount;
        p.zinc_lamports = zinc_lamports;
        p.fee_lamports = fee;
        p.sol_paid = false;
        p.zinc_paid = false;
        p.bump = ctx.bumps.participation;

        rr.total_deployed = rr.total_deployed.saturating_add(zinc_lamports);
        rr.total_fee = rr.total_fee.saturating_add(fee);
        rr.total_participants = rr.total_participants.saturating_add(1);
        Ok(())
    }

    /// Authority reverses a participation before the round is deployed.
    /// Refunds the user's balance and closes the Participation PDA (rent to authority).
    pub fn cancel_participation(
        ctx: Context<CancelParticipation>,
        _round_id: u64,
    ) -> Result<()> {
        let rr = &mut ctx.accounts.round_record;
        require!(rr.status == STATUS_LOCKING, PoolError::RoundAlreadyDeployed);

        let bankroll_debit = ctx.accounts.participation.bankroll_debit;
        let zinc_lamports = ctx.accounts.participation.zinc_lamports;
        let fee_lamports = ctx.accounts.participation.fee_lamports;

        ctx.accounts.user_account.balance =
            ctx.accounts.user_account.balance.saturating_add(bankroll_debit);
        rr.total_deployed = rr.total_deployed.saturating_sub(zinc_lamports);
        rr.total_fee = rr.total_fee.saturating_sub(fee_lamports);
        rr.total_participants = rr.total_participants.saturating_sub(1);
        Ok(())
    }

    /// Authority deploys the pooled SOL to Zinc via CPI (vault PDA signs).
    /// Also sweeps the 1% pool fee to team_wallet before the CPI.
    pub fn deploy_round(
        ctx: Context<DeployRound>,
        _round_id: u64,
        mask_encryption_key: [u8; 32],
        mask_nonce: u128,
        mask_ciphertext: [u8; 64],
    ) -> Result<()> {
        let rr = &mut ctx.accounts.round_record;
        require!(rr.status == STATUS_LOCKING, PoolError::RoundAlreadyDeployed);
        require!(rr.total_deployed > 0, PoolError::NoParticipants);
        require!(
            rr.total_deployed <= ctx.accounts.pool_config.max_total_deposits,
            PoolError::CapExceeded,
        );

        let vault_bump = ctx.accounts.pool_config.vault_bump;

        // Sweep 1% fee to team_wallet first
        let fee = rr.total_fee;
        if fee > 0 {
            invoke_signed(
                &system_instruction::transfer(
                    ctx.accounts.vault.key,
                    ctx.accounts.team_wallet.key,
                    fee,
                ),
                &[
                    ctx.accounts.vault.to_account_info(),
                    ctx.accounts.team_wallet.to_account_info(),
                    ctx.accounts.system_program.to_account_info(),
                ],
                &[&[b"vault", &[vault_bump]]],
            )?;
        }

        // CPI: vault â†’ Zinc deploy_round
        let mut data: Vec<u8> = Vec::with_capacity(129);
        data.extend_from_slice(&DEPLOY_ROUND_DISC);
        data.extend_from_slice(&rr.total_deployed.to_le_bytes());
        data.extend_from_slice(&mask_encryption_key);
        data.extend_from_slice(&mask_nonce.to_le_bytes());
        data.extend_from_slice(&mask_ciphertext);
        data.push(0); // zkMaskAttestation = None

        let accs = vec![
            AccountMeta::new(ctx.accounts.vault.key(), true),
            AccountMeta::new(ctx.accounts.zinc_round.key(), false),
            AccountMeta::new_readonly(ctx.accounts.zinc_config.key(), false),
            AccountMeta::new(ctx.accounts.zinc_miner.key(), false),
            AccountMeta::new(ctx.accounts.zinc_player_profile.key(), false),
            AccountMeta::new(ctx.accounts.zinc_board.key(), false),
            AccountMeta::new(ctx.accounts.zinc_treasury.key(), false),
            AccountMeta::new(ctx.accounts.zinc_stockpile_sol_vault.key(), false),
            AccountMeta::new(ctx.accounts.zinc_bonanza_sol_vault.key(), false),
            AccountMeta::new(ctx.accounts.zinc_buyback_sol_vault.key(), false),
            AccountMeta::new_readonly(ctx.accounts.zinc_stockpile.key(), false),
            AccountMeta::new_readonly(ctx.accounts.zinc_affiliate.key(), false),
            AccountMeta::new(ctx.accounts.zinc_affiliate_profile.key(), false),
            AccountMeta::new_readonly(ctx.accounts.system_program.key(), false),
        ];

        invoke_signed(
            &Instruction { program_id: ZINC_PROGRAM, accounts: accs, data },
            &[
                ctx.accounts.vault.to_account_info(),
                ctx.accounts.zinc_round.to_account_info(),
                ctx.accounts.zinc_config.to_account_info(),
                ctx.accounts.zinc_miner.to_account_info(),
                ctx.accounts.zinc_player_profile.to_account_info(),
                ctx.accounts.zinc_board.to_account_info(),
                ctx.accounts.zinc_treasury.to_account_info(),
                ctx.accounts.zinc_stockpile_sol_vault.to_account_info(),
                ctx.accounts.zinc_bonanza_sol_vault.to_account_info(),
                ctx.accounts.zinc_buyback_sol_vault.to_account_info(),
                ctx.accounts.zinc_stockpile.to_account_info(),
                ctx.accounts.zinc_affiliate.to_account_info(),
                ctx.accounts.zinc_affiliate_profile.to_account_info(),
                ctx.accounts.system_program.to_account_info(),
                ctx.accounts.zinc_program.to_account_info(),
            ],
            &[&[b"vault", &[vault_bump]]],
        )?;

        rr.status = STATUS_DEPLOYED;
        Ok(())
    }

    /// CPI to Zinc's claimPlayerSolRewards (vault PDA signs).
    /// Must be called AFTER creditRoundRewards + claimRoundSol are sent directly by crank.
    pub fn claim_vault_sol(ctx: Context<ClaimVaultSol>, _round_id: u64) -> Result<()> {
        let rr = &mut ctx.accounts.round_record;
        require!(rr.status == STATUS_DEPLOYED, PoolError::InvalidRoundStatus);

        let vault_bump = ctx.accounts.pool_config.vault_bump;
        let before = ctx.accounts.vault.lamports();

        invoke_signed(
            &Instruction {
                program_id: ZINC_PROGRAM,
                accounts: vec![
                    AccountMeta::new(ctx.accounts.vault.key(), true),
                    AccountMeta::new(ctx.accounts.zinc_player_profile.key(), false),
                ],
                data: CLAIM_SOL_DISC.to_vec(),
            },
            &[
                ctx.accounts.vault.to_account_info(),
                ctx.accounts.zinc_player_profile.to_account_info(),
                ctx.accounts.zinc_program.to_account_info(),
            ],
            &[&[b"vault", &[vault_bump]]],
        )?;

        let after = ctx.accounts.vault.lamports();
        rr.sol_received = after.saturating_sub(before);
        rr.status = STATUS_SOL_CLAIMED;
        Ok(())
    }

    /// CPI to Zinc's claimPlayerZincRewards (vault PDA signs).
    /// Records the ATA balance delta as zinc_received on the RoundRecord.
    pub fn claim_vault_zinc(ctx: Context<ClaimVaultZinc>, _round_id: u64) -> Result<()> {
        let rr = &mut ctx.accounts.round_record;
        require!(rr.status == STATUS_SOL_CLAIMED, PoolError::InvalidRoundStatus);

        let vault_bump = ctx.accounts.pool_config.vault_bump;
        let before = ctx.accounts.vault_zinc_ata.amount;

        invoke_signed(
            &Instruction {
                program_id: ZINC_PROGRAM,
                accounts: vec![
                    AccountMeta::new(ctx.accounts.vault.key(), true),
                    AccountMeta::new_readonly(ctx.accounts.zinc_config.key(), false),
                    AccountMeta::new(ctx.accounts.zinc_treasury.key(), false),
                    AccountMeta::new_readonly(ctx.accounts.zinc_mint.key(), false),
                    AccountMeta::new(ctx.accounts.zinc_player_profile.key(), false),
                    AccountMeta::new(ctx.accounts.zinc_round_zinc_reward_token_account.key(), false),
                    AccountMeta::new(ctx.accounts.vault_zinc_ata.key(), false),
                    AccountMeta::new_readonly(ctx.accounts.associated_token_program.key(), false),
                    AccountMeta::new_readonly(ctx.accounts.token_program.key(), false),
                    AccountMeta::new_readonly(ctx.accounts.system_program.key(), false),
                ],
                data: CLAIM_ZINC_DISC.to_vec(),
            },
            &[
                ctx.accounts.vault.to_account_info(),
                ctx.accounts.zinc_config.to_account_info(),
                ctx.accounts.zinc_treasury.to_account_info(),
                ctx.accounts.zinc_mint.to_account_info(),
                ctx.accounts.zinc_player_profile.to_account_info(),
                ctx.accounts.zinc_round_zinc_reward_token_account.to_account_info(),
                ctx.accounts.vault_zinc_ata.to_account_info(),
                ctx.accounts.associated_token_program.to_account_info(),
                ctx.accounts.token_program.to_account_info(),
                ctx.accounts.system_program.to_account_info(),
                ctx.accounts.zinc_program.to_account_info(),
            ],
            &[&[b"vault", &[vault_bump]]],
        )?;

        ctx.accounts.vault_zinc_ata.reload()?;
        let after = ctx.accounts.vault_zinc_ata.amount;
        rr.zinc_received = after.saturating_sub(before);
        rr.status = STATUS_ZINC_CLAIMED;
        Ok(())
    }

    /// Pay one user's pro-rata SOL share from the vault to their wallet.
    /// Call once per participant. Idempotent via sol_paid flag.
    pub fn payout_sol(ctx: Context<PayoutSol>, _round_id: u64) -> Result<()> {
        let rr = &ctx.accounts.round_record;
        require!(rr.status >= STATUS_SOL_CLAIMED, PoolError::InvalidRoundStatus);

        let p = &mut ctx.accounts.participation;
        require!(!p.sol_paid, PoolError::AlreadyPaid);

        let amount = if rr.total_deployed == 0 {
            0u64
        } else {
            ((p.zinc_lamports as u128)
                .checked_mul(rr.sol_received as u128)
                .unwrap()
                / rr.total_deployed as u128) as u64
        };

        if amount > 0 {
            let vault_bump = ctx.accounts.pool_config.vault_bump;
            invoke_signed(
                &system_instruction::transfer(
                    ctx.accounts.vault.key,
                    ctx.accounts.user_wallet.key,
                    amount,
                ),
                &[
                    ctx.accounts.vault.to_account_info(),
                    ctx.accounts.user_wallet.to_account_info(),
                    ctx.accounts.system_program.to_account_info(),
                ],
                &[&[b"vault", &[vault_bump]]],
            )?;
        }

        p.sol_paid = true;
        Ok(())
    }

    /// Pay one user's pro-rata ZINC share from the vault ATA to their ZINC ATA.
    /// The user's ZINC ATA must already exist (crank pre-creates via createAssociatedTokenAccountIdempotent).
    pub fn payout_zinc(ctx: Context<PayoutZinc>, _round_id: u64) -> Result<()> {
        let rr = &ctx.accounts.round_record;
        require!(rr.status >= STATUS_ZINC_CLAIMED, PoolError::InvalidRoundStatus);

        let p = &mut ctx.accounts.participation;
        require!(!p.zinc_paid, PoolError::AlreadyPaid);

        let amount = if rr.total_deployed == 0 {
            0u64
        } else {
            ((p.zinc_lamports as u128)
                .checked_mul(rr.zinc_received as u128)
                .unwrap()
                / rr.total_deployed as u128) as u64
        };

        if amount > 0 {
            let vault_bump = ctx.accounts.pool_config.vault_bump;
            let vault_bump_bytes = [vault_bump];
            let seeds: &[&[u8]] = &[b"vault", &vault_bump_bytes];
            let signer_seeds = &[seeds];
            let cpi_ctx = CpiContext::new_with_signer(
                ctx.accounts.token_program.to_account_info(),
                SplTransfer {
                    from: ctx.accounts.vault_zinc_ata.to_account_info(),
                    to: ctx.accounts.user_zinc_ata.to_account_info(),
                    authority: ctx.accounts.vault.to_account_info(),
                },
                signer_seeds,
            );
            token::transfer(cpi_ctx, amount)?;
        }

        p.zinc_paid = true;
        Ok(())
    }
}

// â”€â”€ Account contexts â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

#[derive(Accounts)]
pub struct Initialize<'info> {
    #[account(mut)]
    pub authority: Signer<'info>,

    #[account(
        init,
        payer = authority,
        space = 8 + PoolConfig::INIT_SPACE,
        seeds = [b"pool-config"],
        bump,
    )]
    pub pool_config: Account<'info, PoolConfig>,

    /// CHECK: Vault PDA â€” SOL holding account (no data)
    #[account(seeds = [b"vault"], bump)]
    pub vault: UncheckedAccount<'info>,

    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct Deposit<'info> {
    #[account(mut)]
    pub user: Signer<'info>,

    #[account(
        init_if_needed,
        payer = user,
        space = 8 + UserAccount::INIT_SPACE,
        seeds = [b"user", user.key().as_ref()],
        bump,
    )]
    pub user_account: Account<'info, UserAccount>,

    /// CHECK: Vault PDA
    #[account(mut, seeds = [b"vault"], bump = pool_config.vault_bump)]
    pub vault: UncheckedAccount<'info>,

    pub pool_config: Account<'info, PoolConfig>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct Withdraw<'info> {
    #[account(mut)]
    pub user: Signer<'info>,

    #[account(
        mut,
        seeds = [b"user", user.key().as_ref()],
        bump = user_account.bump,
    )]
    pub user_account: Account<'info, UserAccount>,

    /// CHECK: Vault PDA
    #[account(mut, seeds = [b"vault"], bump = pool_config.vault_bump)]
    pub vault: UncheckedAccount<'info>,

    pub pool_config: Account<'info, PoolConfig>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct UpdateSettings<'info> {
    pub user: Signer<'info>,

    #[account(
        mut,
        seeds = [b"user", user.key().as_ref()],
        bump = user_account.bump,
    )]
    pub user_account: Account<'info, UserAccount>,
}

#[derive(Accounts)]
#[instruction(round_id: u64)]
pub struct InitRound<'info> {
    #[account(mut)]
    pub authority: Signer<'info>,

    #[account(has_one = authority)]
    pub pool_config: Account<'info, PoolConfig>,

    #[account(
        init,
        payer = authority,
        space = 8 + RoundRecord::INIT_SPACE,
        seeds = [b"round", round_id.to_le_bytes().as_ref()],
        bump,
    )]
    pub round_record: Account<'info, RoundRecord>,

    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
#[instruction(round_id: u64)]
pub struct LockParticipation<'info> {
    #[account(mut)]
    pub authority: Signer<'info>,

    #[account(has_one = authority)]
    pub pool_config: Account<'info, PoolConfig>,

    /// CHECK: user whose balance is being locked â€” for PDA seeds
    pub user_wallet: UncheckedAccount<'info>,

    #[account(
        mut,
        seeds = [b"user", user_wallet.key().as_ref()],
        bump = user_account.bump,
    )]
    pub user_account: Account<'info, UserAccount>,

    #[account(
        mut,
        seeds = [b"round", round_id.to_le_bytes().as_ref()],
        bump = round_record.bump,
    )]
    pub round_record: Account<'info, RoundRecord>,

    #[account(
        init,
        payer = authority,
        space = 8 + Participation::INIT_SPACE,
        seeds = [b"participation", round_id.to_le_bytes().as_ref(), user_wallet.key().as_ref()],
        bump,
    )]
    pub participation: Account<'info, Participation>,

    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
#[instruction(round_id: u64)]
pub struct CancelParticipation<'info> {
    #[account(mut)]
    pub authority: Signer<'info>,

    #[account(has_one = authority)]
    pub pool_config: Account<'info, PoolConfig>,

    /// CHECK: user wallet
    pub user_wallet: UncheckedAccount<'info>,

    #[account(
        mut,
        seeds = [b"user", user_wallet.key().as_ref()],
        bump = user_account.bump,
    )]
    pub user_account: Account<'info, UserAccount>,

    #[account(
        mut,
        seeds = [b"round", round_id.to_le_bytes().as_ref()],
        bump = round_record.bump,
    )]
    pub round_record: Account<'info, RoundRecord>,

    #[account(
        mut,
        close = authority,
        seeds = [b"participation", round_id.to_le_bytes().as_ref(), user_wallet.key().as_ref()],
        bump = participation.bump,
    )]
    pub participation: Account<'info, Participation>,
}

#[derive(Accounts)]
#[instruction(round_id: u64)]
pub struct DeployRound<'info> {
    #[account(mut)]
    pub authority: Signer<'info>,

    #[account(has_one = authority)]
    pub pool_config: Account<'info, PoolConfig>,

    #[account(
        mut,
        seeds = [b"round", round_id.to_le_bytes().as_ref()],
        bump = round_record.bump,
    )]
    pub round_record: Account<'info, RoundRecord>,

    /// CHECK: Vault PDA â€” signs the Zinc CPI
    #[account(mut, seeds = [b"vault"], bump = pool_config.vault_bump)]
    pub vault: UncheckedAccount<'info>,

    /// CHECK: team wallet â€” receives pool fee
    #[account(mut, address = pool_config.team_wallet)]
    pub team_wallet: UncheckedAccount<'info>,

    // Zinc accounts â€” all validated by the Zinc program itself
    /// CHECK: Zinc round PDA
    #[account(mut)] pub zinc_round: UncheckedAccount<'info>,
    /// CHECK: Zinc config
    pub zinc_config: UncheckedAccount<'info>,
    /// CHECK: Zinc miner PDA
    #[account(mut)] pub zinc_miner: UncheckedAccount<'info>,
    /// CHECK: Zinc playerProfile for vault
    #[account(mut)] pub zinc_player_profile: UncheckedAccount<'info>,
    /// CHECK: Zinc board
    #[account(mut)] pub zinc_board: UncheckedAccount<'info>,
    /// CHECK: Zinc treasury
    #[account(mut)] pub zinc_treasury: UncheckedAccount<'info>,
    /// CHECK: Zinc stockpile SOL vault
    #[account(mut)] pub zinc_stockpile_sol_vault: UncheckedAccount<'info>,
    /// CHECK: Zinc bonanza SOL vault (all 4 bonanza pools use this same path)
    #[account(mut)] pub zinc_bonanza_sol_vault: UncheckedAccount<'info>,
    /// CHECK: Zinc buyback SOL vault
    #[account(mut)] pub zinc_buyback_sol_vault: UncheckedAccount<'info>,
    /// CHECK: Active stockpile PDA or Zinc program as sentinel
    pub zinc_stockpile: UncheckedAccount<'info>,
    /// CHECK: Affiliate (team wallet) or Zinc program as sentinel
    pub zinc_affiliate: UncheckedAccount<'info>,
    /// CHECK: Affiliate playerProfile or Zinc program as sentinel
    #[account(mut)] pub zinc_affiliate_profile: UncheckedAccount<'info>,

    pub system_program: Program<'info, System>,
    /// CHECK: Zinc program
    pub zinc_program: UncheckedAccount<'info>,
}

#[derive(Accounts)]
#[instruction(round_id: u64)]
pub struct ClaimVaultSol<'info> {
    #[account(mut)]
    pub authority: Signer<'info>,

    #[account(has_one = authority)]
    pub pool_config: Account<'info, PoolConfig>,

    #[account(
        mut,
        seeds = [b"round", round_id.to_le_bytes().as_ref()],
        bump = round_record.bump,
    )]
    pub round_record: Account<'info, RoundRecord>,

    /// CHECK: Vault PDA
    #[account(mut, seeds = [b"vault"], bump = pool_config.vault_bump)]
    pub vault: UncheckedAccount<'info>,

    /// CHECK: Zinc playerProfile for vault
    #[account(mut)] pub zinc_player_profile: UncheckedAccount<'info>,

    /// CHECK: Zinc program
    pub zinc_program: UncheckedAccount<'info>,
}

#[derive(Accounts)]
#[instruction(round_id: u64)]
pub struct ClaimVaultZinc<'info> {
    #[account(mut)]
    pub authority: Signer<'info>,

    #[account(has_one = authority)]
    pub pool_config: Account<'info, PoolConfig>,

    #[account(
        mut,
        seeds = [b"round", round_id.to_le_bytes().as_ref()],
        bump = round_record.bump,
    )]
    pub round_record: Account<'info, RoundRecord>,

    /// CHECK: Vault PDA
    #[account(mut, seeds = [b"vault"], bump = pool_config.vault_bump)]
    pub vault: UncheckedAccount<'info>,

    /// Vault's ZINC ATA â€” receives claimed ZINC
    #[account(mut)]
    pub vault_zinc_ata: Account<'info, TokenAccount>,

    // Zinc accounts for claimPlayerZincRewards (10 accounts, in Zinc SDK order)
    /// CHECK: Zinc config
    pub zinc_config: UncheckedAccount<'info>,
    /// CHECK: Zinc treasury
    #[account(mut)] pub zinc_treasury: UncheckedAccount<'info>,
    /// CHECK: ZINC mint
    pub zinc_mint: UncheckedAccount<'info>,
    /// CHECK: Zinc playerProfile for vault
    #[account(mut)] pub zinc_player_profile: UncheckedAccount<'info>,
    /// CHECK: Zinc round ZINC reward token account
    #[account(mut)] pub zinc_round_zinc_reward_token_account: UncheckedAccount<'info>,

    /// CHECK: Associated token program (passed through to Zinc CPI)
    pub associated_token_program: UncheckedAccount<'info>,
    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
    /// CHECK: Zinc program
    pub zinc_program: UncheckedAccount<'info>,
}

#[derive(Accounts)]
#[instruction(round_id: u64)]
pub struct PayoutSol<'info> {
    #[account(mut)]
    pub authority: Signer<'info>,

    #[account(has_one = authority)]
    pub pool_config: Account<'info, PoolConfig>,

    #[account(
        seeds = [b"round", round_id.to_le_bytes().as_ref()],
        bump = round_record.bump,
    )]
    pub round_record: Account<'info, RoundRecord>,

    #[account(
        mut,
        seeds = [b"participation", round_id.to_le_bytes().as_ref(), user_wallet.key().as_ref()],
        bump = participation.bump,
    )]
    pub participation: Account<'info, Participation>,

    /// CHECK: Vault PDA
    #[account(mut, seeds = [b"vault"], bump = pool_config.vault_bump)]
    pub vault: UncheckedAccount<'info>,

    /// CHECK: user wallet â€” receives SOL; must match participation.user
    #[account(mut, address = participation.user)]
    pub user_wallet: UncheckedAccount<'info>,

    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
#[instruction(round_id: u64)]
pub struct PayoutZinc<'info> {
    #[account(mut)]
    pub authority: Signer<'info>,

    #[account(has_one = authority)]
    pub pool_config: Account<'info, PoolConfig>,

    #[account(
        seeds = [b"round", round_id.to_le_bytes().as_ref()],
        bump = round_record.bump,
    )]
    pub round_record: Account<'info, RoundRecord>,

    #[account(
        mut,
        seeds = [b"participation", round_id.to_le_bytes().as_ref(), user_wallet.key().as_ref()],
        bump = participation.bump,
    )]
    pub participation: Account<'info, Participation>,

    /// CHECK: Vault PDA â€” authority for vault_zinc_ata
    #[account(seeds = [b"vault"], bump = pool_config.vault_bump)]
    pub vault: UncheckedAccount<'info>,

    /// Vault's ZINC ATA â€” source of tokens
    #[account(mut)]
    pub vault_zinc_ata: Account<'info, TokenAccount>,

    /// User's ZINC ATA â€” destination (crank creates via createAssociatedTokenAccountIdempotent before calling)
    #[account(mut)]
    pub user_zinc_ata: Account<'info, TokenAccount>,

    /// CHECK: user wallet; must match participation.user
    #[account(address = participation.user)]
    pub user_wallet: UncheckedAccount<'info>,

    pub token_program: Program<'info, Token>,
}

