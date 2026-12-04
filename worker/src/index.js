// sendtoai license service + refund hook — Cloudflare Worker
//
// 1. License service (src/licenses.js): answers the extension's activate /
//    validate / deactivate calls from a KV store holding every key ever sold,
//    so licenses keep working after Lemon Squeezy shuts down on 2027-03-31.
// 2. Refund hook: Lemon Squeezy does NOT disable a license key when its order is refunded or
// charged back (chargebacks are processed as refunds on the seller's behalf).
// This Worker receives the `order_refunded` webhook, looks up the license keys
// that belong to that order, and disables them through the main API.
//
// Required secrets (set with `npx wrangler secret put <NAME>`):
//   LS_WEBHOOK_SECRET  the "Signing secret" you typed when creating the webhook
//   LS_API_KEY         a Lemon Squeezy API key (Settings » API) — live mode
//   ADMIN_TOKEN        optional; enables POST /admin/import
// Binding: LICENSES (KV namespace). Var: LS_FALLBACK ("on" until the shutdown).
//
// Endpoints:
//   GET  /                                             health check
//   POST /v1/licenses/{activate,validate,deactivate}   license service (public)
//   POST /webhook                                      Lemon Squeezy webhook receiver
//   POST /admin/import                                 copy keys from Lemon Squeezy now
//   POST /stripe/webhook                               Stripe sales, refunds, disputes (src/stripe.js)
//   GET  /thanks?session_id=…                          buyer's key after a Stripe checkout
// Cron: the same import runs once a day while Lemon Squeezy is alive.

import { handleLicense, importFromLemonSqueezy, markDisabled, getRecord, updateRecord } from './licenses.js';
import { handleStripeWebhook, handleThanks } from './stripe.js';
import { withStore } from './store.js';

export { LicenseStore } from './store.js';

const LS_API = 'https://api.lemonsqueezy.com/v1';

const encoder = new TextEncoder();

function toHex(buf) {
  return [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
}

function timingSafeEqualHex(a, b) {
  if (a.length !== b.length) { return false; }
  let diff = 0;
  for (let i = 0; i < a.length; i++) { diff |= a.charCodeAt(i) ^ b.charCodeAt(i); }
  return diff === 0;
}

/** HMAC-SHA256 hex over the RAW request body, compared in constant time. */
export async function verifySignature(secret, rawBody, signatureHex) {
  if (!secret || !signatureHex) { return false; }
  const key = await crypto.subtle.importKey(
    'raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'],
  );
  const mac = await crypto.subtle.sign('HMAC', key, encoder.encode(rawBody));
  return timingSafeEqualHex(toHex(mac), signatureHex.trim().toLowerCase());
}

/** Disable every license key attached to an order. Returns one result per key. */
export async function disableKeysForOrder(orderId, apiKey, fetchImpl = fetch, store = undefined) {
  if (!orderId) { throw new Error('missing order id'); }
  if (!apiKey) { throw new Error('LS_API_KEY secret is not set'); }
  const headers = {
    'Authorization': `Bearer ${apiKey}`,
    'Accept': 'application/vnd.api+json',
    'Content-Type': 'application/vnd.api+json',
  };

  const list = await fetchImpl(`${LS_API}/license-keys?filter[order_id]=${encodeURIComponent(orderId)}`, { headers });
  if (!list.ok) { throw new Error(`list license keys: HTTP ${list.status}`); }
  const { data = [] } = await list.json();

  const results = [];
  for (const key of data) {
    // The extension asks this Worker's own store first, so revoke there too.
    await markDisabled(store, key);
    if (key.attributes?.disabled) { results.push({ id: key.id, status: 'already-disabled' }); continue; }
    const res = await fetchImpl(`${LS_API}/license-keys/${key.id}`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({ data: { type: 'license-keys', id: String(key.id), attributes: { disabled: true } } }),
    });
    // A key that is still enabled is a failure of the whole webhook, so the
    // caller returns 500 and Lemon Squeezy retries instead of moving on.
    if (!res.ok) { throw new Error(`disable license key ${key.id}: HTTP ${res.status}`); }
    results.push({ id: key.id, status: 'disabled' });
  }
  return results;
}

export async function adminRecord(body, env) {
  const key = typeof body?.key === 'string' ? body.key.trim() : '';
  if (!key) { throw new Error('key is required'); }
  let record = await getRecord(env.LICENSES, key);
  if (!record) { return { ok: false, error: 'no such key in the store' }; }
  const fields = {};
  if (typeof body.disabled === 'boolean') {
    fields.disabled = body.disabled;
    fields.disabled_reason = body.disabled ? 'admin' : null;
  }
  if (body.activation_limit === null || (Number.isInteger(body.activation_limit) && body.activation_limit > 0)) {
    fields.activation_limit = body.activation_limit;
  } else if (body.activation_limit !== undefined) { throw new Error('activation_limit must be a positive whole number or null'); }
  if (Object.keys(fields).length) {
    // activation_limit: null means unlimited, which a patch would read as "delete".
    if (fields.activation_limit === null) { throw new Error('unlimited seats are not supported here; give a number'); }
    record = (await updateRecord(env.LICENSES, key, { type: 'patch', fields })).record;
  }
  if (typeof body.remove_instance === 'string' && body.remove_instance) {
    record = (await updateRecord(env.LICENSES, key, { type: 'deactivate', instanceId: body.remove_instance })).record;
  }
  return { ok: true, record };
}

/** Only a FULL refund revokes the key; a partial refund is a goodwill gesture. */
export function isFullRefund(payload) {
  return payload?.data?.attributes?.status === 'refunded';
}

function json(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

export default {
  async fetch(request, rawEnv) {
    const env = withStore(rawEnv);
    const url = new URL(request.url);

    if (request.method === 'GET' && url.pathname === '/') {
      return new Response('sendtoai license service is up.', { status: 200 });
    }
    if (request.method === 'GET' && url.pathname === '/thanks') { return handleThanks(url, env); }
    if (request.method === 'POST' && url.pathname === '/stripe/webhook') { return handleStripeWebhook(request, env); }
    const license = url.pathname.match(/^\/v1\/licenses\/(activate|validate|deactivate)$/);
    if (request.method === 'POST' && license) {
      try { return await handleLicense(license[1], request, env); }
      catch (e) {
        // 503 = "no verdict": the extension keeps what it last verified.
        console.error(JSON.stringify({ op: license[1], error: String(e) }));
        return json({ error: 'License service temporarily unavailable.' }, 503);
      }
    }
    if (request.method === 'POST' && url.pathname === '/admin/import') {
      const given = (request.headers.get('Authorization') ?? '').replace(/^Bearer\s+/i, '');
      if (!env.ADMIN_TOKEN || !timingSafeEqualHex(given, env.ADMIN_TOKEN)) { return new Response('Not found', { status: 404 }); }
      try { return json({ ok: true, ...(await importFromLemonSqueezy(env)) }); }
      catch (e) { return json({ ok: false, error: String(e) }, 500); }
    }
    // Support: look at or repair one customer's record.
    //   {"key":"…"}                               show it
    //   {"key":"…","disabled":false}              re-enable (or true to disable)
    //   {"key":"…","activation_limit":10}         change the seat count
    //   {"key":"…","remove_instance":"<id>"}      free one activation slot
    if (request.method === 'POST' && url.pathname === '/admin/record') {
      const given = (request.headers.get('Authorization') ?? '').replace(/^Bearer\s+/i, '');
      if (!env.ADMIN_TOKEN || !timingSafeEqualHex(given, env.ADMIN_TOKEN)) { return new Response('Not found', { status: 404 }); }
      try { return json(await adminRecord(await request.json(), env)); }
      catch (e) { return json({ ok: false, error: String(e) }, 400); }
    }
    if (request.method !== 'POST' || url.pathname !== '/webhook') {
      return new Response('Not found', { status: 404 });
    }

    const raw = await request.text();
    const ok = await verifySignature(env.LS_WEBHOOK_SECRET, raw, request.headers.get('X-Signature'));
    if (!ok) { return new Response('Invalid signature', { status: 401 }); }

    let payload;
    try { payload = JSON.parse(raw); } catch { return json({ ok: false, error: 'bad json' }, 400); }

    const event = payload?.meta?.event_name ?? request.headers.get('X-Event-Name') ?? '';
    const orderId = payload?.data?.id;
    const testMode = payload?.meta?.test_mode ?? payload?.data?.attributes?.test_mode ?? null;

    // dispute_created: a chargeback was opened. Lemon Squeezy will refund on
    // your behalf and charge the $15 fee either way, so revoke immediately.
    if (event === 'dispute_created') {
      const disputedOrder = payload?.data?.attributes?.order_id;
      if (!disputedOrder) {
        // Never fall back to the dispute's own id: that is not an order id.
        console.error(JSON.stringify({ event, testMode, error: 'dispute payload has no order_id' }));
        return json({ ok: false, error: 'dispute payload has no order_id' }, 400);
      }
      try {
        const results = await disableKeysForOrder(disputedOrder, env.LS_API_KEY, fetch, env.LICENSES);
        console.log(JSON.stringify({ event, orderId: disputedOrder, testMode, results }));
        return json({ ok: true, event, orderId: disputedOrder, results });
      } catch (e) {
        console.error(JSON.stringify({ event, orderId: disputedOrder, testMode, error: String(e) }));
        return json({ ok: false, error: String(e) }, 500);
      }
    }

    if (event !== 'order_refunded') {
      return json({ ok: true, ignored: event });
    }
    if (!isFullRefund(payload)) {
      console.log(JSON.stringify({ event, orderId, testMode, action: 'partial-refund-ignored' }));
      return json({ ok: true, ignored: 'partial refund' });
    }

    try {
      const results = await disableKeysForOrder(orderId, env.LS_API_KEY, fetch, env.LICENSES);
      console.log(JSON.stringify({ event, orderId, testMode, results }));
      return json({ ok: true, event, orderId, results });
    } catch (e) {
      // Non-200 makes Lemon Squeezy retry (3 times, exponential backoff).
      console.error(JSON.stringify({ event, orderId, testMode, error: String(e) }));
      return json({ ok: false, error: String(e) }, 500);
    }
  },

  // Daily: pick up keys and activations created at Lemon Squeezy since the
  // last run. Fails harmlessly once Lemon Squeezy is gone; nothing is deleted.
  async scheduled(_controller, rawEnv, ctx) {
    const env = withStore(rawEnv);
    ctx.waitUntil(importFromLemonSqueezy(env).then(
      (counts) => console.log(JSON.stringify({ event: 'import', ...counts })),
      (e) => console.error(JSON.stringify({ event: 'import', error: String(e) })),
    ));
  },
};
