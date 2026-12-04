# sendtoai license service

A Cloudflare Worker that does two jobs:

1. **License service.** Answers the extension's `activate`, `validate` and
   `deactivate` calls from its own store (Workers KV) of every key ever sold.
   Same key strings, same activation limits, same instance ids as Lemon
   Squeezy, in the same JSON shape, so buyers notice nothing when Lemon
   Squeezy shuts down on **2027-03-31**.
2. **Refund hook.** Lemon Squeezy does not disable a key when its order is
   refunded or charged back. The Worker does, at Lemon Squeezy and in its own
   store.

```
extension ──activate / validate / deactivate──▶ Worker ──KV store
                                                  │  (unknown key or instance, while LS is alive)
                                                  └──▶ Lemon Squeezy License API, then remembered
Lemon Squeezy ──order_refunded / dispute_created──▶ Worker ──disable──▶ Lemon Squeezy + KV store
daily cron ──▶ Worker ──copy keys and activations──▶ KV store
```

## Upgrade an existing deployment (do this before releasing extension 3.16.0)

From this folder:

```
npm test
npx wrangler@4 kv namespace create LICENSES
```

Paste the id it prints into `wrangler.toml` (`REPLACE_WITH_KV_NAMESPACE_ID`),
then:

```
npx wrangler@4 secret put ADMIN_TOKEN        # any long random string; keep it
npx wrangler@4 deploy
```

Copy every existing key into the store and check the numbers against the
Lemon Squeezy dashboard (Store → Licenses):

```
curl -X POST -H "Authorization: Bearer <ADMIN_TOKEN>" https://sendtoai-refund-hook.<you>.workers.dev/admin/import
```

It answers `{"ok":true,"total":…,"added":…,"disabled":…,"instances":…}`.
`total` must equal the number of license keys in the dashboard. The same
import then runs by itself every day at 03:17 UTC.

Check one real key (yours) end to end:

```
curl -X POST -H "Content-Type: application/json" -d '{"license_key":"<KEY>"}' https://sendtoai-refund-hook.<you>.workers.dev/v1/licenses/validate
```

## First-time setup

1. Do the upgrade steps above.
2. **API key**: Lemon Squeezy → Settings → API → *Create API key* (live mode,
   Test mode toggle OFF). Copy it once, then `npx wrangler@4 secret put LS_API_KEY`.
3. **Webhook**: Lemon Squeezy → Settings → Webhooks → *Add endpoint*:
   - Callback URL: `https://sendtoai-refund-hook.<you>.workers.dev/webhook`
   - Signing secret: a long random string (6–40 chars)
   - Events: **order_refunded** and **dispute_created**

   Then `npx wrangler@4 secret put LS_WEBHOOK_SECRET` with the same string.

## Before 2027-03-31

1. Run `/admin/import` one last time and confirm `total` matches the dashboard.
2. Back the store up:
   `npx wrangler@4 kv key list --binding LICENSES --remote` (and export the
   values with `kv bulk get`), and download the order CSV from Lemon Squeezy.
3. Set `LS_FALLBACK = "off"` in `wrangler.toml` and deploy. From then on an
   unknown key gets a firm "not found" instead of "no verdict".

## Behaviour

- **No verdict beats a wrong verdict.** If the store is unreachable, or a key
  is unknown and Lemon Squeezy cannot be asked, the Worker answers `503`. The
  extension treats that like being offline and keeps whatever it last verified.
- The public license endpoints never return a buyer's name or e-mail.
- The import never deletes a key, never revives an activation that was
  deactivated here, and only writes records that changed. While it runs, the
  import only adds: it never disables a key and never drops activations when
  Lemon Squeezy lists none. Use `POST /admin/record` to disable or re-enable.
- Webhooks: `X-Signature` (HMAC-SHA256 hex of the raw body) is verified in
  constant time; anything else gets `401`. Only a **full** refund disables
  keys. Any API failure returns `500` so Lemon Squeezy retries (3 attempts).
- Logs one JSON line per event (`npx wrangler@4 tail`).

## Support tasks

Look at or repair one customer's record with `POST /admin/record` (same
`ADMIN_TOKEN` as the import). The change is made in the Durable Object, which
is what the extension is answered from:

```
curl -X POST https://sendtoai-refund-hook.<you>.workers.dev/admin/record   -H "Authorization: Bearer $ADMIN_TOKEN" -d '{"key":"XXXXXXXX-…"}'
```

| Body (with `"key"`) | Effect |
|---|---|
| nothing else | show the record |
| `"disabled": false` / `true` | re-enable / disable the key |
| `"activation_limit": 10` | change the seat count |
| `"remove_instance": "<instance id>"` | free one activation slot |

`wrangler kv key get --binding LICENSES --remote "k:<key in lower case>"` reads
the backup copy. Editing KV by hand changes nothing: use the endpoint.

## Stripe (Managed Payments)

A sale on a Stripe payment link issues a key; a full refund or a dispute
disables it. No Stripe API key is stored: everything comes from the signed
webhook.

- Webhook endpoint: `https://sendtoai-refund-hook.<you>.workers.dev/stripe/webhook`,
  events `checkout.session.completed`, `checkout.session.async_payment_succeeded`,
  `charge.refunded`, `charge.dispute.created`, `charge.dispute.closed` (a dispute
  you win, or an inquiry that is withdrawn, re-enables the key). Its signing secret goes in
  `npx wrangler@4 secret put STRIPE_WEBHOOK_SECRET`.
- `KEYGEN_SECRET`: keys are derived from the Checkout Session id with it.
  Set once, never change.
- Payment link → After payment → Don't show confirmation page →
  `https://sendtoai-refund-hook.<you>.workers.dev/thanks?session_id={CHECKOUT_SESSION_ID}`.
  Links created by the migration toolkit cannot be edited in the dashboard;
  create new ones there instead (with "Enable Managed Payments" ticked).
- Team pack vs Pro: the payment link's metadata `sendtoai_plan` (`team` or
  `pro`), which Stripe copies to each Checkout Session. Without it, the
  original USD price decides: at least `TEAM_MIN_USD_CENTS` (default 3000) is
  Team, 25 activations; else Pro, 5.
- `REQUIRE_LIVEMODE = "on"` (wrangler.toml): sandbox checkouts get no key.

**Going live:** create the same webhook endpoint in live mode and put ITS
signing secret in `STRIPE_WEBHOOK_SECRET` (that also stops sandbox events from
being accepted), create the live payment links, and refund any sandbox test
purchases first so their keys are disabled.

## Storage

Records live in a Durable Object (`LicenseStore`, strongly consistent), with
a copy of every write in the `LICENSES` KV namespace. KV alone is eventually
consistent and returned stale records for activate-then-validate. A failed KV
write is logged and never fails a request. Changes to a record run inside the
Durable Object one at a time (`src/ops.js`), so concurrent requests for the
same key cannot overwrite each other.
