import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import worker from '../src/index.js';
import { verifyStripeSignature, keyForSession, issueFromSession, isTeamPurchase } from '../src/stripe.js';
import { handleLicense, getRecord } from '../src/licenses.js';

const WHSEC = 'whsec_test';
const SID = 'cs_test_a1B2c3';
const LICENSE_RE = /^[A-Z0-9]{8}-[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{12}$/i; // same as the extension

function memoryKv() {
  const map = new Map();
  return { map, get: async (k) => map.get(k) ?? null, put: async (k, v) => { map.set(k, v); } };
}
const env = (over = {}) => ({ LICENSES: memoryKv(), KEYGEN_SECRET: 'keygen', STRIPE_WEBHOOK_SECRET: WHSEC, LS_FALLBACK: 'off', ...over });
const stripeHeader = (body, t = Math.floor(Date.now() / 1000)) =>
  `t=${t},v1=${createHmac('sha256', WHSEC).update(`${t}.${body}`).digest('hex')}`;
const paidSession = (over = {}) => ({
  id: SID, object: 'checkout.session', status: 'complete', payment_status: 'paid', livemode: false, created: 1796000000,
  currency: 'usd', amount_subtotal: 1499, payment_intent: 'pi_1', customer_details: { email: 'buyer@example.com' }, ...over,
});

async function webhook(e, event) {
  const body = JSON.stringify(event);
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error('the Stripe path must never call out'); };
  try {
    const res = await worker.fetch(new Request('https://x/stripe/webhook', { method: 'POST', body, headers: { 'Stripe-Signature': stripeHeader(body) } }), e);
    return { status: res.status, body: await res.json() };
  } finally { globalThis.fetch = realFetch; }
}

test('Stripe signature: valid, tampered, wrong secret, too old, extra v1 values', async () => {
  const body = '{"type":"x"}';
  const now = 1_800_000_000;
  const h = stripeHeader(body, now);
  assert.equal(await verifyStripeSignature(WHSEC, body, h, now), true);
  assert.equal(await verifyStripeSignature(WHSEC, body + ' ', h, now), false);
  assert.equal(await verifyStripeSignature('other', body, h, now), false);
  assert.equal(await verifyStripeSignature(WHSEC, body, h, now + 301), false, 'replay window is 5 minutes');
  assert.equal(await verifyStripeSignature(WHSEC, body, `${h},v1=deadbeef`, now), true, 'rolled secrets send two v1');
  assert.equal(await verifyStripeSignature(WHSEC, body, '', now), false);
});

test('derived key has the extension\'s format and is stable per session', async () => {
  const a = await keyForSession('keygen', SID);
  assert.match(a, LICENSE_RE);
  assert.equal(a, await keyForSession('keygen', SID));
  assert.notEqual(a, await keyForSession('keygen', 'cs_test_other'));
});

test('Team is decided from the original USD price, whatever currency the buyer paid in', () => {
  assert.equal(isTeamPurchase({ currency: 'usd', amount_subtotal: 1499 }), false);
  assert.equal(isTeamPurchase({ currency: 'usd', amount_subtotal: 3900 }), true);
  assert.equal(isTeamPurchase({ currency: 'eur', amount_subtotal: 3600, currency_conversion: { source_currency: 'usd', amount_subtotal: 3900 } }), true);
  assert.equal(isTeamPurchase({ currency: 'jpy', amount_subtotal: 230000, currency_conversion: { source_currency: 'usd', amount_subtotal: 1499 } }), false, 'a big yen number is still Pro');
  assert.equal(isTeamPurchase({ currency: 'eur', amount_subtotal: 9999 }), false, 'unknown currency never upgrades');
});

test('a paid session issues one key; the extension can activate it with no Lemon Squeezy at all', async () => {
  const e = env();
  const r = await issueFromSession(paidSession(), e);
  assert.equal(r.record.activation_limit, 5);
  assert.equal(r.record.product_id, 926714);
  assert.equal((await issueFromSession(paidSession(), e)).key, r.key, 're-delivery returns the same key');

  const res = await handleLicense('activate', new Request('https://x/v1/licenses/activate', {
    method: 'POST', body: JSON.stringify({ license_key: r.key, instance_name: 'laptop-1' }),
  }), e, async () => { throw new Error('must not call Lemon Squeezy'); });
  const body = await res.json();
  assert.equal(body.activated, true);
  assert.equal(body.meta.product_id, 926714);
});

test('Team purchase gives 25 activations; unpaid session issues nothing; bad ids are refused', async () => {
  const e = env();
  assert.equal((await issueFromSession(paidSession({ amount_subtotal: 3900 }), e)).record.activation_limit, 25);
  const e2 = env();
  assert.equal((await issueFromSession(paidSession({ payment_status: 'unpaid' }), e2)).pending, true);
  assert.equal(e2.LICENSES.map.size, 0);
  await assert.rejects(() => issueFromSession(paidSession({ id: 'cs_evil/../x' }), e2), /bad session id/);
});

test('webhook: checkout completes → key; full refund and dispute disable it; partial refund does not', async () => {
  const e = env();
  const done = await webhook(e, { type: 'checkout.session.completed', livemode: false, data: { object: paidSession() } });
  assert.deepEqual(done, { status: 200, body: { ok: true, issued: true } });
  const key = await keyForSession('keygen', SID);

  const partial = await webhook(e, { type: 'charge.refunded', data: { object: { payment_intent: 'pi_1', amount: 1499, amount_refunded: 500, refunded: false } } });
  assert.equal(partial.body.ignored, 'partial refund');
  assert.equal((await getRecord(e.LICENSES, key)).disabled, false);

  const full = await webhook(e, { type: 'charge.refunded', data: { object: { payment_intent: 'pi_1', amount: 1499, amount_refunded: 1499, refunded: true } } });
  assert.equal(full.body.status, 'disabled');
  assert.equal((await getRecord(e.LICENSES, key)).disabled, true);

  const e2 = env();
  await webhook(e2, { type: 'checkout.session.completed', data: { object: paidSession() } });
  const dispute = await webhook(e2, { type: 'charge.dispute.created', data: { object: { payment_intent: 'pi_1' } } });
  assert.equal(dispute.body.status, 'disabled');

  const delayed = env();
  const first = await webhook(delayed, { type: 'checkout.session.completed', data: { object: paidSession({ payment_status: 'unpaid' }) } });
  assert.equal(first.body.issued, false, 'bank transfer etc.: wait for async_payment_succeeded');
  const later = await webhook(delayed, { type: 'checkout.session.async_payment_succeeded', data: { object: paidSession() } });
  assert.equal(later.body.issued, true);
});

test('webhook: bad signature 401; missing secret 500 so Stripe retries; unknown events ignored', async () => {
  const e = env();
  const bad = await worker.fetch(new Request('https://x/stripe/webhook', { method: 'POST', body: '{}', headers: { 'Stripe-Signature': 't=1,v1=00' } }), e);
  assert.equal(bad.status, 401);
  const noKeygen = await webhook(env({ KEYGEN_SECRET: undefined }), { type: 'checkout.session.completed', data: { object: paidSession() } });
  assert.equal(noKeygen.status, 500);
  const other = await webhook(e, { type: 'customer.created', data: { object: {} } });
  assert.deepEqual(other.body, { ok: true, ignored: 'customer.created' });
});

test('thank-you page: shows the key once issued, waits politely before, rejects bad links', async () => {
  const e = env();
  const before = await worker.fetch(new Request(`https://x/thanks?session_id=${SID}`), e);
  assert.equal(before.status, 202);
  assert.match(await before.text(), /http-equiv="refresh"/);

  await issueFromSession(paidSession(), e);
  const res = await worker.fetch(new Request(`https://x/thanks?session_id=${SID}`), e);
  const html = await res.text();
  assert.equal(res.status, 200);
  assert.ok(html.includes(await keyForSession('keygen', SID)));
  assert.equal(res.headers.get('Cache-Control'), 'no-store');
  const key = await keyForSession('keygen', SID);
  for (const scheme of ['vscode', 'cursor', 'windsurf']) {
    assert.ok(html.includes(`href="${scheme}://oxainz.sendtoai/activate?key=${key}"`), `${scheme} activation link`);
  }

  const bad = await worker.fetch(new Request('https://x/thanks?session_id=<script>'), e);
  assert.equal(bad.status, 404);
  assert.equal((await bad.text()).includes('<script>'), false);
});

import { emailKey, keyEmail, handleStripeWebhook } from '../src/stripe.js';

function resend(status = 200, body = { id: 'em_1' }) {
  const calls = [];
  const fetchImpl = async (url, init) => { calls.push({ url, init, body: JSON.parse(init.body) }); return new Response(JSON.stringify(body), { status }); };
  return { calls, fetchImpl };
}
async function signedWebhook(e, event, fetchImpl) {
  const body = JSON.stringify(event);
  const res = await handleStripeWebhook(new Request('https://x/stripe/webhook', { method: 'POST', body, headers: { 'Stripe-Signature': stripeHeader(body) } }), e, fetchImpl);
  return { status: res.status, body: await res.json() };
}

test('key e-mail: sent once with the key, to the buyer, idempotent per order', async () => {
  const e = env({ RESEND_API_KEY: 're_test' });
  const api = resend();
  const first = await signedWebhook(e, { type: 'checkout.session.completed', data: { object: paidSession() } }, api.fetchImpl);
  assert.deepEqual(first.body, { ok: true, issued: true, email: 'sent' });
  const [call] = api.calls;
  assert.equal(call.url, 'https://api.resend.com/emails');
  assert.equal(call.init.headers.Authorization, 'Bearer re_test');
  assert.equal(call.init.headers['Idempotency-Key'], `sendtoai-key-${SID}`);
  assert.deepEqual(call.body.to, ['buyer@example.com']);
  const key = await keyForSession('keygen', SID);
  assert.ok(call.body.text.includes(key) && call.body.html.includes(key));
  assert.match(call.body.subject, /Pro license key/);

  const again = await signedWebhook(e, { type: 'checkout.session.completed', data: { object: paidSession() } }, api.fetchImpl);
  assert.equal(again.body.issued, true);
  assert.equal(api.calls.length, 1, 'a re-delivered webhook never sends a second email');
});

test('key e-mail: temporary failure → 500 and retried; permanent failure recorded, not retried; off without a key', async () => {
  const e = env({ RESEND_API_KEY: 're_test' });
  const down = await signedWebhook(e, { type: 'checkout.session.completed', data: { object: paidSession() } }, resend(503).fetchImpl);
  assert.equal(down.status, 500, 'Stripe will re-deliver');
  const key = await keyForSession('keygen', SID);
  assert.equal((await getRecord(e.LICENSES, key)).emailed_at, undefined);
  const retry = await signedWebhook(e, { type: 'checkout.session.completed', data: { object: paidSession() } }, resend().fetchImpl);
  assert.equal(retry.body.email, 'sent');

  const e2 = env({ RESEND_API_KEY: 're_test' });
  const bad = await signedWebhook(e2, { type: 'checkout.session.completed', data: { object: paidSession() } }, resend(422, { message: 'Invalid `to` field' }).fetchImpl);
  assert.equal(bad.status, 200);
  assert.equal(bad.body.email, 'failed');
  assert.match((await getRecord(e2.LICENSES, key)).email_error, /422 Invalid/);
  const api = resend();
  await signedWebhook(e2, { type: 'checkout.session.completed', data: { object: paidSession() } }, api.fetchImpl);
  assert.equal(api.calls.length, 0, 'a permanent failure is not retried forever');

  const off = await signedWebhook(env(), { type: 'checkout.session.completed', data: { object: paidSession() } }, async () => { throw new Error('must not call'); });
  assert.deepEqual(off.body, { ok: true, issued: true });
});

test('key e-mail wording: Team says Team and 25 machines; HTML escapes the link', () => {
  const m = keyEmail({ key: 'K', activation_limit: 25, order_id: 'cs_test_x' }, 'https://x/thanks?session_id=cs_test_x&a=<b>');
  assert.match(m.subject, /Team pack/);
  assert.match(m.text, /up to 25 machines/);
  assert.ok(m.html.includes('&lt;b&gt;') && !m.html.includes('<b>&'));
});

test('emailKey skips records without an email address', async () => {
  assert.equal(await emailKey({ key: 'K', order_id: 'cs_test_x', activation_limit: 5 }, env({ RESEND_API_KEY: 'r' }), async () => { throw new Error('no'); }), 'skipped');
});
