# Stellar Payment Gateway Template

A payment processing gateway built on the Stellar blockchain.

## Features

- Accept Stellar payments
- Multi-currency support
- Payment tracking
- Invoice generation
- Customizable branding

## Getting Started

```bash
npm install
npm run dev
```

## Environment Variables

Copy `.env.example` to `.env.local` and fill in the placeholders:

| Variable | Description |
| --- | --- |
| `NEXT_PUBLIC_APP_NAME` | Display name for the gateway |
| `NEXT_PUBLIC_APP_DESCRIPTION` | Short description of the gateway |
| `NEXT_PUBLIC_APP_URL` | Public URL of the deployed gateway |
| `NEXT_PUBLIC_STELLAR_NETWORK` | Stellar network (`testnet` or `mainnet`) |
| `NEXT_PUBLIC_STELLAR_HORIZON_URL` | Horizon endpoint for the selected network |
| `NEXT_PUBLIC_STELLAR_NETWORK_PASSPHRASE` | Network passphrase used for signing |
| `NEXT_PUBLIC_PAYMENT_ASSET_CODE` | Asset code accepted for payments |
| `NEXT_PUBLIC_PAYMENT_ASSET_ISSUER` | Issuer account of the payment asset |
| `NEXT_PUBLIC_MERCHANT_PUBLIC_KEY` | Public key of the merchant receiving payments |

## Payment Memos

The generated `src/lib/payment.ts` helper accepts an optional `memo` on `PaymentRequest`.

- `memo` is attached to the transaction as a Stellar text memo (`Memo.text`).
- Omitting `memo` or passing an empty string sends the payment without a memo.
- Memos must be strings of at most 28 UTF-8 bytes; other values are rejected before any Horizon request is made.
- The helper does not retry failed submissions automatically; callers should inspect the error and retry with a fresh `PaymentRequest` when appropriate.

## Payment Amounts

`PaymentRequest.amount` must be a positive decimal string with at most 7 fractional digits, matching Stellar's stroop precision. The maximum supported amount is `922337203685.4775807`. Invalid, zero, over-precision, and out-of-range amounts are rejected before any Horizon request is made. Amounts are validated as decimal strings and passed through without floating-point conversion.
