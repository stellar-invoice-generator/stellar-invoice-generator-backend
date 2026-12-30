#![cfg(test)]

use super::*;
use soroban_sdk::{
    testutils::{storage::Persistent as _, Address as _, Ledger as _, MockAuth, MockAuthInvoke},
    token, Address, Env, IntoVal, String,
};

struct TestFixture {
    env: Env,
    contract_id: Address,
    token_id: Address,
    customer: Address,
    merchant: Address,
}

impl TestFixture {
    fn new() -> Self {
        let env = Env::default();
        env.mock_all_auths();
        env.ledger().set_timestamp(1_700_000_000);
        env.ledger().set_sequence_number(1_000);

        let contract_id = env.register(InvoiceEscrowContract, ());

        let token_admin = Address::generate(&env);
        let sac = env.register_stellar_asset_contract_v2(token_admin);
        let token_id = sac.address();
        let token_admin_client = token::StellarAssetClient::new(&env, &token_id);

        let customer = Address::generate(&env);
        let merchant = Address::generate(&env);
        token_admin_client.mint(&customer, &10_000_0000000); // 10,000 USDC/XLM (7 decimals)

        Self {
            env,
            contract_id,
            token_id,
            customer,
            merchant,
        }
    }

    fn client(&self) -> InvoiceEscrowContractClient<'_> {
        InvoiceEscrowContractClient::new(&self.env, &self.contract_id)
    }

    fn token(&self) -> token::Client<'_> {
        token::Client::new(&self.env, &self.token_id)
    }
}

#[test]
fn test_full_single_milestone_escrow_flow() {
    let f = TestFixture::new();
    let client = f.client();
    let token = f.token();
    let invoice_id = String::from_str(&f.env, "INV-2026-0001");
    let amount: i128 = 500_0000000;
    let expires_at = f.env.ledger().timestamp() + 86_400;

    let created = client.create_escrow(
        &invoice_id,
        &f.customer,
        &f.merchant,
        &f.token_id,
        &amount,
        &1,
        &expires_at,
    );
    assert_eq!(created.status, EscrowStatus::Created);
    assert_eq!(created.amount, amount);
    assert_eq!(created.released_amount, 0);
    assert_eq!(created.total_milestones, 1);

    // Fund escrow
    let funded = client.fund_escrow(&invoice_id);
    assert_eq!(funded.status, EscrowStatus::Funded);
    assert_eq!(funded.funded_at, 1_700_000_000);
    assert_eq!(token.balance(&f.contract_id), amount);
    assert_eq!(token.balance(&f.customer), 9_500_0000000);

    // Release full amount to merchant
    let released = client.release_to_merchant(&invoice_id, &amount);
    assert_eq!(released.status, EscrowStatus::Released);
    assert_eq!(released.released_amount, amount);
    assert_eq!(released.released_milestones, 1);
    assert_eq!(token.balance(&f.contract_id), 0);
    assert_eq!(token.balance(&f.merchant), amount);

    // Persisted record matches
    let fetched = client.get_escrow(&invoice_id);
    assert_eq!(fetched, released);
}

#[test]
fn test_multi_milestone_partial_and_final_release() {
    let f = TestFixture::new();
    let client = f.client();
    let token = f.token();
    let invoice_id = String::from_str(&f.env, "INV-2026-MLST-1");
    let total: i128 = 1_000_0000000;
    let expires_at = f.env.ledger().timestamp() + 86_400;

    client.create_escrow(
        &invoice_id,
        &f.customer,
        &f.merchant,
        &f.token_id,
        &total,
        &3,
        &expires_at,
    );
    client.fund_escrow(&invoice_id);

    // Milestone 1: 300
    let m1 = client.release_to_merchant(&invoice_id, &300_0000000);
    assert_eq!(m1.status, EscrowStatus::PartiallyReleased);
    assert_eq!(m1.released_amount, 300_0000000);
    assert_eq!(m1.released_milestones, 1);

    // Milestone 2: 400
    let m2 = client.release_to_merchant(&invoice_id, &400_0000000);
    assert_eq!(m2.status, EscrowStatus::PartiallyReleased);
    assert_eq!(m2.released_amount, 700_0000000);
    assert_eq!(m2.released_milestones, 2);

    // Milestone 3 (final): rejecting under-release so dust is not stranded
    let under_res = client.try_release_to_merchant(&invoice_id, &200_0000000);
    assert_eq!(under_res, Err(Ok(EscrowError::InvalidAmount)));

    // Over-release rejected
    let over_res = client.try_release_to_merchant(&invoice_id, &301_0000000);
    assert_eq!(over_res, Err(Ok(EscrowError::InvalidAmount)));

    // Milestone 3 (final): releasing exact remaining 300 succeeds
    let m3 = client.release_to_merchant(&invoice_id, &300_0000000);
    assert_eq!(m3.status, EscrowStatus::Released);
    assert_eq!(m3.released_amount, total);
    assert_eq!(m3.released_milestones, 3);
    assert_eq!(token.balance(&f.merchant), total);
    assert_eq!(token.balance(&f.contract_id), 0);
}

#[test]
fn test_refund_expired_full_and_partial_balances() {
    let f = TestFixture::new();
    let client = f.client();
    let token = f.token();
    let invoice_id = String::from_str(&f.env, "INV-2026-EXP-1");
    let total: i128 = 600_0000000;
    let expires_at = f.env.ledger().timestamp() + 3_600;

    client.create_escrow(
        &invoice_id,
        &f.customer,
        &f.merchant,
        &f.token_id,
        &total,
        &2,
        &expires_at,
    );
    client.fund_escrow(&invoice_id);

    // Release first milestone (250)
    client.release_to_merchant(&invoice_id, &250_0000000);

    // Refund before expiry must fail
    let early = client.try_refund_expired(&invoice_id);
    assert_eq!(early, Err(Ok(EscrowError::NotExpired)));

    // Advance ledger timestamp to expiry
    f.env.ledger().set_timestamp(expires_at);

    let refunded = client.refund_expired(&invoice_id);
    assert_eq!(refunded.status, EscrowStatus::Refunded);
    assert_eq!(refunded.released_amount, 250_0000000);
    assert_eq!(token.balance(&f.merchant), 250_0000000);
    // Customer started with 10,000, paid 600, got 350 refunded => 9,750
    assert_eq!(token.balance(&f.customer), 9_750_0000000);
    assert_eq!(token.balance(&f.contract_id), 0);

    // Subsequent release or refund must fail with InvalidState
    assert_eq!(
        client.try_refund_expired(&invoice_id),
        Err(Ok(EscrowError::InvalidState))
    );
    assert_eq!(
        client.try_release_to_merchant(&invoice_id, &100),
        Err(Ok(EscrowError::InvalidState))
    );
}

#[test]
fn test_state_transition_guards() {
    let f = TestFixture::new();
    let client = f.client();
    let invoice_id = String::from_str(&f.env, "INV-STATE-1");
    let now = f.env.ledger().timestamp();

    client.create_escrow(
        &invoice_id,
        &f.customer,
        &f.merchant,
        &f.token_id,
        &400_0000000,
        &1,
        &(now + 3_600),
    );

    // Cannot release or refund before funding
    assert_eq!(
        client.try_release_to_merchant(&invoice_id, &400_0000000),
        Err(Ok(EscrowError::InvalidState))
    );
    assert_eq!(
        client.try_refund_expired(&invoice_id),
        Err(Ok(EscrowError::InvalidState))
    );

    // Fund once succeeds; second fund fails with InvalidState
    client.fund_escrow(&invoice_id);
    assert_eq!(
        client.try_fund_escrow(&invoice_id),
        Err(Ok(EscrowError::InvalidState))
    );
}

#[test]
fn test_persistent_storage_ttl_extended_on_mutations() {
    let f = TestFixture::new();
    let client = f.client();
    let invoice_id = String::from_str(&f.env, "INV-TTL-1");
    let expires_at = f.env.ledger().timestamp() + 86_400;

    client.create_escrow(
        &invoice_id,
        &f.customer,
        &f.merchant,
        &f.token_id,
        &200_0000000,
        &1,
        &expires_at,
    );

    let key = DataKey::Escrow(invoice_id.clone());
    let ttl_after_create = f
        .env
        .as_contract(&f.contract_id, || f.env.storage().persistent().get_ttl(&key));
    assert!(ttl_after_create >= ESCROW_TTL_BUMP);

    // Advance ledger sequence and fund; TTL should be extended back to >= ESCROW_TTL_BUMP
    f.env.ledger().set_sequence_number(505_000);
    client.fund_escrow(&invoice_id);

    let ttl_after_fund = f
        .env
        .as_contract(&f.contract_id, || f.env.storage().persistent().get_ttl(&key));
    assert!(ttl_after_fund >= ESCROW_TTL_BUMP);
}

#[test]
fn test_validation_guards_and_duplicate_rejection() {
    let f = TestFixture::new();
    let client = f.client();
    let now = f.env.ledger().timestamp();
    let invoice_id = String::from_str(&f.env, "INV-VALID-1");

    // Empty invoice ID
    assert_eq!(
        client.try_create_escrow(
            &String::from_str(&f.env, ""),
            &f.customer,
            &f.merchant,
            &f.token_id,
            &100,
            &1,
            &(now + 100),
        ),
        Err(Ok(EscrowError::InvalidInvoiceId))
    );

    // Same customer & merchant
    assert_eq!(
        client.try_create_escrow(
            &invoice_id,
            &f.customer,
            &f.customer,
            &f.token_id,
            &100,
            &1,
            &(now + 100),
        ),
        Err(Ok(EscrowError::SameParty))
    );

    // Zero or negative amount
    assert_eq!(
        client.try_create_escrow(
            &invoice_id,
            &f.customer,
            &f.merchant,
            &f.token_id,
            &0,
            &1,
            &(now + 100),
        ),
        Err(Ok(EscrowError::InvalidAmount))
    );

    // Zero milestones
    assert_eq!(
        client.try_create_escrow(
            &invoice_id,
            &f.customer,
            &f.merchant,
            &f.token_id,
            &100,
            &0,
            &(now + 100),
        ),
        Err(Ok(EscrowError::InvalidMilestones))
    );

    // Expiry in the past or equal to now
    assert_eq!(
        client.try_create_escrow(
            &invoice_id,
            &f.customer,
            &f.merchant,
            &f.token_id,
            &100,
            &1,
            &now,
        ),
        Err(Ok(EscrowError::InvalidExpiry))
    );

    // Valid creation followed by duplicate rejection
    client.create_escrow(
        &invoice_id,
        &f.customer,
        &f.merchant,
        &f.token_id,
        &100,
        &1,
        &(now + 100),
    );
    assert_eq!(
        client.try_create_escrow(
            &invoice_id,
            &f.customer,
            &f.merchant,
            &f.token_id,
            &100,
            &1,
            &(now + 100),
        ),
        Err(Ok(EscrowError::EscrowAlreadyExists))
    );

    // Cannot fund after expiry
    f.env.ledger().set_timestamp(now + 100);
    assert_eq!(
        client.try_fund_escrow(&invoice_id),
        Err(Ok(EscrowError::InvalidExpiry))
    );

    // Lookup unknown invoice returns EscrowNotFound
    assert_eq!(
        client.try_get_escrow(&String::from_str(&f.env, "MISSING")),
        Err(Ok(EscrowError::EscrowNotFound))
    );
}

#[test]
#[should_panic]
fn test_unauthorized_create_escrow_rejected() {
    let env = Env::default();
    env.ledger().set_timestamp(1_700_000_000);

    let contract_id = env.register(InvoiceEscrowContract, ());
    let client = InvoiceEscrowContractClient::new(&env, &contract_id);

    let customer = Address::generate(&env);
    let merchant = Address::generate(&env);
    let attacker = Address::generate(&env);
    let token_id = Address::generate(&env);
    let invoice_id = String::from_str(&env, "INV-UNAUTH-CREATE");

    // Attacker signs instead of merchant -> must panic on require_auth()
    client
        .mock_auths(&[MockAuth {
            address: &attacker,
            invoke: &MockAuthInvoke {
                contract: &contract_id,
                fn_name: "create_escrow",
                args: (
                    invoice_id.clone(),
                    customer.clone(),
                    merchant.clone(),
                    token_id.clone(),
                    100_i128,
                    1_u32,
                    1_700_010_000_u64,
                )
                    .into_val(&env),
                sub_invokes: &[],
            },
        }])
        .create_escrow(
            &invoice_id,
            &customer,
            &merchant,
            &token_id,
            &100,
            &1,
            &1_700_010_000,
        );
}

#[test]
#[should_panic]
fn test_unauthorized_fund_escrow_rejected() {
    let env = Env::default();
    env.ledger().set_timestamp(1_700_000_000);

    let contract_id = env.register(InvoiceEscrowContract, ());
    let client = InvoiceEscrowContractClient::new(&env, &contract_id);

    let token_admin = Address::generate(&env);
    let sac = env.register_stellar_asset_contract_v2(token_admin);
    let token_id = sac.address();
    let token_admin_client = token::StellarAssetClient::new(&env, &token_id);

    let customer = Address::generate(&env);
    let merchant = Address::generate(&env);
    let invoice_id = String::from_str(&env, "INV-UNAUTH-FUND");
    let amount: i128 = 500_0000000;

    env.mock_all_auths();
    token_admin_client.mint(&customer, &amount);
    client.create_escrow(
        &invoice_id,
        &customer,
        &merchant,
        &token_id,
        &amount,
        &1,
        &1_700_010_000,
    );

    // Merchant tries to pull customer funds without customer authorization -> must panic
    client
        .mock_auths(&[MockAuth {
            address: &merchant,
            invoke: &MockAuthInvoke {
                contract: &contract_id,
                fn_name: "fund_escrow",
                args: (invoice_id.clone(),).into_val(&env),
                sub_invokes: &[],
            },
        }])
        .fund_escrow(&invoice_id);
}

#[test]
#[should_panic]
fn test_unauthorized_release_by_merchant_rejected() {
    let env = Env::default();
    env.ledger().set_timestamp(1_700_000_000);

    let contract_id = env.register(InvoiceEscrowContract, ());
    let client = InvoiceEscrowContractClient::new(&env, &contract_id);

    let token_admin = Address::generate(&env);
    let sac = env.register_stellar_asset_contract_v2(token_admin);
    let token_id = sac.address();
    let token_admin_client = token::StellarAssetClient::new(&env, &token_id);

    let customer = Address::generate(&env);
    let merchant = Address::generate(&env);
    let invoice_id = String::from_str(&env, "INV-UNAUTH-REL");
    let amount: i128 = 500_0000000;

    env.mock_all_auths();
    token_admin_client.mint(&customer, &amount);
    client.create_escrow(
        &invoice_id,
        &customer,
        &merchant,
        &token_id,
        &amount,
        &1,
        &1_700_010_000,
    );
    client.fund_escrow(&invoice_id);

    // Merchant tries to self-release without customer authorization -> must panic
    client
        .mock_auths(&[MockAuth {
            address: &merchant,
            invoke: &MockAuthInvoke {
                contract: &contract_id,
                fn_name: "release_to_merchant",
                args: (invoice_id.clone(), amount).into_val(&env),
                sub_invokes: &[],
            },
        }])
        .release_to_merchant(&invoice_id, &amount);
}

#[test]
#[should_panic]
fn test_unauthorized_refund_by_merchant_rejected() {
    let env = Env::default();
    env.ledger().set_timestamp(1_700_000_000);

    let contract_id = env.register(InvoiceEscrowContract, ());
    let client = InvoiceEscrowContractClient::new(&env, &contract_id);

    let token_admin = Address::generate(&env);
    let sac = env.register_stellar_asset_contract_v2(token_admin);
    let token_id = sac.address();
    let token_admin_client = token::StellarAssetClient::new(&env, &token_id);

    let customer = Address::generate(&env);
    let merchant = Address::generate(&env);
    let invoice_id = String::from_str(&env, "INV-UNAUTH-REF");
    let amount: i128 = 500_0000000;

    env.mock_all_auths();
    token_admin_client.mint(&customer, &amount);
    client.create_escrow(
        &invoice_id,
        &customer,
        &merchant,
        &token_id,
        &amount,
        &1,
        &1_700_010_000,
    );
    client.fund_escrow(&invoice_id);

    env.ledger().set_timestamp(1_700_010_000);

    // Merchant tries to trigger refund without customer authorization -> must panic
    client
        .mock_auths(&[MockAuth {
            address: &merchant,
            invoke: &MockAuthInvoke {
                contract: &contract_id,
                fn_name: "refund_expired",
                args: (invoice_id.clone(),).into_val(&env),
                sub_invokes: &[],
            },
        }])
        .refund_expired(&invoice_id);
}
