# Invoice Escrow Soroban Contract (`contracts/invoice_escrow`)

Trustless on-chain milestone escrow smart contract for Stellar Invoice Generator built with `soroban-sdk`.

## Entrypoints

| Function | Authorization | Description |
| --- | --- | --- |
| `create_escrow(invoice_id, customer, merchant, token, amount, total_milestones, expires_at)` | `merchant` | Registers escrow invoice terms in persistent storage and extends TTL. |
| `fund_escrow(invoice_id)` | `customer` | Transfers `amount` of SAC/SEP-41 token (e.g., USDC/XLM) into contract custody. |
| `release_to_merchant(invoice_id, release_amount)` | `customer` | Releases a milestone or full balance to `merchant` and emits `EscrowReleased`. |
| `refund_expired(invoice_id)` | `customer` | Refunds remaining unreleased funds to `customer` once `ledger.timestamp >= expires_at`. |
| `get_escrow(invoice_id)` | none | Returns the persisted `EscrowRecord`. |

## Testing & Building

```bash
cd contracts/invoice_escrow
cargo test
```
