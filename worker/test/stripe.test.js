import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import worker from '../src/index.js';
import { verifyStripeSignature, keyForSession, issueForSession } from '../src/stripe.js';
import { handleLicense, getRecord } from '../src/licenses.js';

const WHSEC = 'whsec_test';
const SID = 'cs_test_a1B2c3';
const LICENSE_RE = /^[A-Z0-9]{8}-[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{12}$/i; // same as the extension

function memoryKv() {
  const map = new Map();
  return { map, get: async (k) => map.get(k) ?? null, put: async (k, v) => { map.set(k, v); } };
}
const env = (over = {}) => ({
  LICENSES: memoryKv(), KEYGEN_SECRET: 'keygen', STRIPE_SECRET_KEY: 'rk_test', STRIPE_WEBHOOK_SECRET: WHSEC,
  STRIPE_TEAM_PRICE_IDS: 'price_team', LS_FALLBACK: 'off', ...over,
});
const stripeHeader = (body, t = Math.floor(Date.now() / 1000)) =>
  `t=${t},v1=${createHmac('sha256', WHSEC).update(`${t}.${body}`).digest('hex')}`;

function stripeApi(session) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push(url);
    assert.equal(init.headers.Authorization, 'Bearer rk_test');
    return Response.json(session);
  };
  return { calls, fetchImpl };
}
const paidSession = (over = {}) => ({
  id: SID, status: 'complete', payment_status: 'paid', livemode: false, created: 1796000000,
  payment_intent: 'pi_1', customer_details: { email: 'buyer@example.com' },
  line_items: { data: [{ price: { id: 'price_pro' }, quantity: 1 }] }, ...over,
});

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

test('a paid session issues one key; the extension can activate it with no Lemon Squeezy at all', async () => {
  const e = env();
  const api = stripeApi(paidSession());
  const r = await issueForSession(SID, e, api.fetchImpl);
  assert.equal(r.record.activation_limit, 5);
  assert.equal(r.record.product_id, 926714);
  const again = await issueForSession(SID, e, api.fetchImpl);
  assert.equal(again.key, r.key);
  assert.equal(api.calls.length, 1, 'second call is served from the store');

  const res = await handleLicense('activate', new Request('https://x/v1/licenses/activate', {
    method: 'POST', body: JSON.stringify({ license_key: r.key, instance_name: 'laptop-1' }),
  }), e, async () => { throw new Error('must not call Lemon Squeezy'); });
  const body = await res.json();
  assert.equal(body.activated, true);
  assert.equal(body.meta.product_id, 926714);
});

test('Team price gives 25 activations; unpaid session issues nothing', async () => {
  const e = env();
  const team = await issueForSession(SID, e, stripeApi(paidSession({ line_items: { data: [{ price: { id: 'price_team' } }] } })).fetchImpl);
  assert.equal(team.record.activation_limit, 25);

  const e2 = env();
  const r = await issueForSession(SID, e2, stripeApi(paidSession({ payment_status: 'unpaid' })).fetchImpl);
  assert.equal(r.pending, true);
  assert.equal(e2.LICENSES.map.size, 0);
  await assert.rejects(() => issueForSession('cs_evil/../x', e2, stripeApi(paidSession()).fetchImpl), /bad session id/);
});

async function webhook(e, event, fetchImpl) {
  const body = JSON.stringify(event);
  const realFetch = globalThis.fetch;
  globalThis.fetch = fetchImpl ?? (async () => { throw new Error('no network in tests'); });
  try {
    const res = await worker.fetch(new Request('https://x/stripe/webhook', { method: 'POST', body, headers: { 'Stripe-Signature': stripeHeader(body) } }), e);
    return { status: res.status, body: await res.json() };
  } finally { globalThis.fetch = realFetch; }
}

test('webhook: checkout completes → key; full refund and dispute disable it; partial refund does not', async () => {
  const e = env();
  const api = stripeApi(paidSession());
  const done = await webhook(e, { type: 'checkout.session.completed', livemode: false, data: { object: { id: SID } } }, api.fetchImpl);
  assert.deepEqual(done, { status: 200, body: { ok: true, issued: true } });
  const key = await keyForSession('keygen', SID);

  const partial = await webhook(e, { type: 'charge.refunded', data: { object: { payment_intent: 'pi_1', amount: 1499, amount_refunded: 500, refunded: false } } });
  assert.equal(partial.body.ignored, 'partial refund');
  assert.equal((await getRecord(e.LICENSES, key)).disabled, false);

  const full = await webhook(e, { type: 'charge.refunded', data: { object: { payment_intent: 'pi_1', amount: 1499, amount_refunded: 1499, refunded: true } } });
  assert.equal(full.body.status, 'disabled');
  assert.equal((await getRecord(e.LICENSES, key)).disabled, true);

  const e2 = env();
  await webhook(e2, { type: 'checkout.session.completed', data: { object: { id: SID } } }, api.fetchImpl);
  const dispute = await webhook(e2, { type: 'charge.dispute.created', data: { object: { payment_intent: 'pi_1' } } });
  assert.equal(dispute.body.status, 'disabled');
});

test('webhook: bad signature 401; Stripe API failure 500 so Stripe retries; unknown events ignored', async () => {
  const e = env();
  const bad = await worker.fetch(new Request('https://x/stripe/webhook', { method: 'POST', body: '{}', headers: { 'Stripe-Signature': 't=1,v1=00' } }), e);
  assert.equal(bad.status, 401);
  const fail = await webhook(e, { type: 'checkout.session.completed', data: { object: { id: SID } } }, async () => new Response('x', { status: 500 }));
  assert.equal(fail.status, 500);
  const other = await webhook(e, { type: 'customer.created', data: { object: {} } });
  assert.deepEqual(other.body, { ok: true, ignored: 'customer.created' });
});

test('thank-you page shows the key, escapes nothing unsafe, and handles pending and bad links', async () => {
  const e = env();
  const realFetch = globalThis.fetch;
  try {
    globalThis.fetch = stripeApi(paidSession()).fetchImpl;
    const res = await worker.fetch(new Request(`https://x/thanks?session_id=${SID}`), e);
    const html = await res.text();
    assert.equal(res.status, 200);
    assert.ok(html.includes(await keyForSession('keygen', SID)));
    assert.equal(res.headers.get('Cache-Control'), 'no-store');

    globalThis.fetch = stripeApi(paidSession({ id: 'cs_test_zz', payment_status: 'unpaid' })).fetchImpl;
    const pending = await worker.fetch(new Request('https://x/thanks?session_id=cs_test_zz'), e);
    assert.equal(pending.status, 202);

    const bad = await worker.fetch(new Request('https://x/thanks?session_id=<script>'), e);
    assert.equal(bad.status, 404);
    assert.equal((await bad.text()).includes('<script>'), false);
  } finally { globalThis.fetch = realFetch; }
});
