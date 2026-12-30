#![no_std]

use soroban_sdk::{
    contract, contracterror, contractevent, contractimpl, contracttype, token, Address, Env, String,
};

/// Minimum remaining ledgers before persistent escrow entries are bumped (~1 day at 5s/ledger).
pub const ESCROW_TTL_THRESHOLD: u32 = 17_280;

/// Target persistent TTL extension applied on every escrow mutation (~30 days at 5s/ledger).
pub const ESCROW_TTL_BUMP: u32 = 518_400;

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum EscrowError {
    EscrowAlreadyExists = 1,
    EscrowNotFound = 2,
    InvalidInvoiceId = 3,
    InvalidAmount = 4,
    InvalidExpiry = 5,
    InvalidMilestones = 6,
    InvalidState = 7,
    NotExpired = 8,
    NothingToRefund = 9,
    Overflow = 10,
    SameParty = 11,
}

#[contracttype]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum EscrowStatus {
    Created = 0,
    Funded = 1,
    PartiallyReleased = 2,
    Released = 3,
    Refunded = 4,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct EscrowRecord {
    pub invoice_id: String,
    pub customer: Address,
    pub merchant: Address,
    pub token: Address,
    pub amount: i128,
    pub released_amount: i128,
    pub total_milestones: u32,
    pub released_milestones: u32,
    pub expires_at: u64,
    pub created_at: u64,
    pub funded_at: u64,
    pub status: EscrowStatus,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum DataKey {
    Escrow(String),
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct EscrowCreated {
    #[topic]
    pub invoice_id: String,
    pub customer: Address,
    pub merchant: Address,
    pub token: Address,
    pub amount: i128,
    pub total_milestones: u32,
    pub expires_at: u64,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct EscrowFunded {
    #[topic]
    pub invoice_id: String,
    pub customer: Address,
    pub amount: i128,
    pub funded_at: u64,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct EscrowReleased {
    #[topic]
    pub invoice_id: String,
    pub merchant: Address,
    pub release_amount: i128,
    pub total_released: i128,
    pub released_milestones: u32,
    pub fully_released: bool,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct EscrowRefunded {
    #[topic]
    pub invoice_id: String,
    pub customer: Address,
    pub refunded_amount: i128,
    pub refunded_at: u64,
}

fn extend_escrow_ttl(env: &Env, key: &DataKey) {
    env.storage()
        .persistent()
        .extend_ttl(key, ESCROW_TTL_THRESHOLD, ESCROW_TTL_BUMP);
    env.storage()
        .instance()
        .extend_ttl(ESCROW_TTL_THRESHOLD, ESCROW_TTL_BUMP);
}

#[contract]
pub struct InvoiceEscrowContract;

#[contractimpl]
impl InvoiceEscrowContract {
    /// Creates a new escrow record for an invoice.
    ///
    /// Authorized by the `merchant` defining the invoice terms.
    /// `total_milestones` must be at least 1 (use 1 for single-release escrow, >1 for milestone releases).
    #[allow(clippy::too_many_arguments)]
    pub fn create_escrow(
        env: Env,
        invoice_id: String,
        customer: Address,
        merchant: Address,
        token: Address,
        amount: i128,
        total_milestones: u32,
        expires_at: u64,
    ) -> Result<EscrowRecord, EscrowError> {
        merchant.require_auth();

        if invoice_id.is_empty() {
            return Err(EscrowError::InvalidInvoiceId);
        }
        if customer == merchant {
            return Err(EscrowError::SameParty);
        }
        if amount <= 0 {
            return Err(EscrowError::InvalidAmount);
        }
        if total_milestones == 0 {
            return Err(EscrowError::InvalidMilestones);
        }

        let now = env.ledger().timestamp();
        if expires_at <= now {
            return Err(EscrowError::InvalidExpiry);
        }

        let key = DataKey::Escrow(invoice_id.clone());
        if env.storage().persistent().has(&key) {
            return Err(EscrowError::EscrowAlreadyExists);
        }

        let record = EscrowRecord {
            invoice_id: invoice_id.clone(),
            customer: customer.clone(),
            merchant: merchant.clone(),
            token: token.clone(),
            amount,
            released_amount: 0,
            total_milestones,
            released_milestones: 0,
            expires_at,
            created_at: now,
            funded_at: 0,
            status: EscrowStatus::Created,
        };

        env.storage().persistent().set(&key, &record);
        extend_escrow_ttl(&env, &key);

        EscrowCreated {
            invoice_id,
            customer,
            merchant,
            token,
            amount,
            total_milestones,
            expires_at,
        }
        .publish(&env);

        Ok(record)
    }

    /// Deposits the full invoice `amount` from `customer` into escrow custody.
    ///
    /// Authorized by the `customer`. Transfers SAC/SEP-41 tokens into the contract address.
    pub fn fund_escrow(env: Env, invoice_id: String) -> Result<EscrowRecord, EscrowError> {
        let key = DataKey::Escrow(invoice_id.clone());
        let mut record: EscrowRecord = env
            .storage()
            .persistent()
            .get(&key)
            .ok_or(EscrowError::EscrowNotFound)?;

        if record.status != EscrowStatus::Created {
            return Err(EscrowError::InvalidState);
        }

        let now = env.ledger().timestamp();
        if now >= record.expires_at {
            return Err(EscrowError::InvalidExpiry);
        }

        record.customer.require_auth();

        let token_client = token::Client::new(&env, &record.token);
        token_client.transfer(
            &record.customer,
            &env.current_contract_address(),
            &record.amount,
        );

        record.status = EscrowStatus::Funded;
        record.funded_at = now;

        env.storage().persistent().set(&key, &record);
        extend_escrow_ttl(&env, &key);

        EscrowFunded {
            invoice_id,
            customer: record.customer.clone(),
            amount: record.amount,
            funded_at: now,
        }
        .publish(&env);

        Ok(record)
    }

    /// Releases a milestone or full remaining balance from escrow to `merchant`.
    ///
    /// Authorized by the `customer` upon approving delivery/milestone completion.
    /// For single-milestone escrows (`total_milestones == 1`), `release_amount` must equal the full balance.
    /// On the final milestone, `release_amount` must equal the exact remaining unreleased balance.
    pub fn release_to_merchant(
        env: Env,
        invoice_id: String,
        release_amount: i128,
    ) -> Result<EscrowRecord, EscrowError> {
        let key = DataKey::Escrow(invoice_id.clone());
        let mut record: EscrowRecord = env
            .storage()
            .persistent()
            .get(&key)
            .ok_or(EscrowError::EscrowNotFound)?;

        if record.status != EscrowStatus::Funded
            && record.status != EscrowStatus::PartiallyReleased
        {
            return Err(EscrowError::InvalidState);
        }

        record.customer.require_auth();

        if release_amount <= 0 {
            return Err(EscrowError::InvalidAmount);
        }

        let remaining = record
            .amount
            .checked_sub(record.released_amount)
            .ok_or(EscrowError::Overflow)?;

        if release_amount > remaining {
            return Err(EscrowError::InvalidAmount);
        }

        let next_milestone = record
            .released_milestones
            .checked_add(1)
            .ok_or(EscrowError::Overflow)?;

        if next_milestone == record.total_milestones && release_amount != remaining {
            return Err(EscrowError::InvalidAmount);
        }

        let new_released = record
            .released_amount
            .checked_add(release_amount)
            .ok_or(EscrowError::Overflow)?;

        let fully_released = new_released == record.amount;
        record.released_amount = new_released;
        record.released_milestones = if fully_released {
            record.total_milestones
        } else {
            next_milestone
        };
        record.status = if fully_released {
            EscrowStatus::Released
        } else {
            EscrowStatus::PartiallyReleased
        };

        // Persist updated state before external token transfer.
        env.storage().persistent().set(&key, &record);
        extend_escrow_ttl(&env, &key);

        let token_client = token::Client::new(&env, &record.token);
        token_client.transfer(
            &env.current_contract_address(),
            &record.merchant,
            &release_amount,
        );

        EscrowReleased {
            invoice_id,
            merchant: record.merchant.clone(),
            release_amount,
            total_released: record.released_amount,
            released_milestones: record.released_milestones,
            fully_released,
        }
        .publish(&env);

        Ok(record)
    }

    /// Refunds all remaining unreleased escrow funds back to `customer` after `expires_at`.
    ///
    /// Authorized by the `customer`. Can refund either the full deposit (if `Funded`)
    /// or the remaining unreleased milestone balance (if `PartiallyReleased`).
    pub fn refund_expired(env: Env, invoice_id: String) -> Result<EscrowRecord, EscrowError> {
        let key = DataKey::Escrow(invoice_id.clone());
        let mut record: EscrowRecord = env
            .storage()
            .persistent()
            .get(&key)
            .ok_or(EscrowError::EscrowNotFound)?;

        if record.status != EscrowStatus::Funded
            && record.status != EscrowStatus::PartiallyReleased
        {
            return Err(EscrowError::InvalidState);
        }

        let now = env.ledger().timestamp();
        if now < record.expires_at {
            return Err(EscrowError::NotExpired);
        }

        record.customer.require_auth();

        let refundable = record
            .amount
            .checked_sub(record.released_amount)
            .ok_or(EscrowError::Overflow)?;

        if refundable <= 0 {
            return Err(EscrowError::NothingToRefund);
        }

        record.status = EscrowStatus::Refunded;

        // Persist updated state before external token transfer.
        env.storage().persistent().set(&key, &record);
        extend_escrow_ttl(&env, &key);

        let token_client = token::Client::new(&env, &record.token);
        token_client.transfer(
            &env.current_contract_address(),
            &record.customer,
            &refundable,
        );

        EscrowRefunded {
            invoice_id,
            customer: record.customer.clone(),
            refunded_amount: refundable,
            refunded_at: now,
        }
        .publish(&env);

        Ok(record)
    }

    /// Reads the current `EscrowRecord` for an invoice ID.
    pub fn get_escrow(env: Env, invoice_id: String) -> Result<EscrowRecord, EscrowError> {
        let key = DataKey::Escrow(invoice_id);
        env.storage()
            .persistent()
            .get(&key)
            .ok_or(EscrowError::EscrowNotFound)
    }
}

#[cfg(test)]
mod test;
