// Regression tests for the December 2026 audit of the license service.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import worker, { adminRecord } from '../src/index.js';
import { LicenseStore, licenseStore } from '../src/store.js';
import { handleLicense, importFromLemonSqueezy, getRecord, PRODUCT_ID } from '../src/licenses.js';
import { issueFromSession, isTeamPurchase, emailKey, keyForSession, revokeForPaymentIntent, PRO_ACTIVATIONS } from '../src/stripe.js';

const KEY = '38B1460A-5104-4067-A91D-77B872934D51';
const WHSEC = 'whsec_test';
const SID = 'cs_live_a1B2c3';
const tick = () => new Promise(r => setTimeout(r, 1));

/** KV that yields on every call, so interleavings can happen. */
function slowKv(init = {}) {
  const map = new Map(Object.entries(init));
  return { map, get: async (k) => { await tick(); return map.get(k) ?? null; }, put: async (k, v) => { await tick(); map.set(k, v); } };
}
/** env whose LICENSES is the Durable Object store (what production runs). */
function doEnv(kv = slowKv(), over = {}) {
  const storage = new Map();
  const ctx = { storage: { get: async (k) => { await tick(); return storage.get(k); }, put: async (k, v) => { await tick(); storage.set(k, v); } } };
  const obj = new LicenseStore(ctx, { LICENSES: kv });
  const raw = { LICENSES: kv, LICENSE_STORE: { idFromName: () => 'id', get: () => obj } };
  return { kv, storage, env: { ...raw, LICENSES: licenseStore(raw), KEYGEN_SECRET: 'keygen', STRIPE_WEBHOOK_SECRET: WHSEC, LS_FALLBACK: 'off', ...over } };
}
const record = (over = {}) => ({
  key: KEY, id: 11, disabled: false, activation_limit: 5, product_id: PRODUCT_ID, variant_id: null, order_id: 1,
  email: 'buyer@example.com', source: 'ls', created_at: '2026-10-31T00:00:00Z', instances: [], removed: [], ...over,
});
const seed = (env, over) => env.LICENSES.put(`k:${KEY.toLowerCase()}`, JSON.stringify(record(over)));
const post = (op, body) => new Request(`https://x/v1/licenses/${op}`, { method: 'POST', body: JSON.stringify(body) });
const call = async (op, body, env, fetchImpl = async () => { throw new Error('offline'); }) => {
  const res = await handleLicense(op, post(op, body), env, fetchImpl);
  return { status: res.status, body: await res.json() };
};
const paidSession = (over = {}) => ({
  id: SID, object: 'checkout.session', status: 'complete', payment_status: 'paid', livemode: true, created: 1796000000,
  currency: 'usd', amount_subtotal: 1499, payment_intent: 'pi_1', customer_details: { email: 'buyer@example.com' }, ...over,
});
async function webhook(env, event) {
  const body = JSON.stringify(event);
  const t = Math.floor(Date.now() / 1000);
  const sig = `t=${t},v1=${createHmac('sha256', WHSEC).update(`${t}.${body}`).digest('hex')}`;
  const res = await worker.fetch(new Request('https://x/stripe/webhook', { method: 'POST', body, headers: { 'Stripe-Signature': sig } }), env);
  return { status: res.status, body: await res.json() };
}

test('a failing KV backup does not fail the activation or burn slots', async () => {
  const kv = slowKv();
  const { env } = doEnv(kv);
  await seed(env);
  kv.put = async () => { throw new Error('KV 429'); };
  const a = await call('activate', { license_key: KEY, instance_name: 'laptop' }, env);
  assert.equal(a.status, 200);
  assert.equal(a.body.activated, true);
  const v = await call('validate', { license_key: KEY, instance_id: a.body.instance.id }, env);
  assert.equal(v.body.valid, true);
  assert.equal((await getRecord(env.LICENSES, KEY)).instances.length, 1);
});

test('machines activating at the same moment each keep their slot, and the limit holds', async () => {
  const { env } = doEnv();
  await seed(env, { activation_limit: 3 });
  const results = await Promise.all(['a', 'b', 'c', 'd', 'e'].map(n => call('activate', { license_key: KEY, instance_name: n }, env)));
  const ok = results.filter(r => r.body.activated === true);
  assert.equal(ok.length, 3);
  assert.equal(results.filter(r => /activation limit/.test(r.body.error ?? '')).length, 2);
  const stored = (await getRecord(env.LICENSES, KEY)).instances.map(i => i.id).sort();
  assert.deepEqual(stored, ok.map(r => r.body.instance.id).sort(), 'every machine told "activated" is stored');
});

test('the key e-mail finishing late does not wipe an activation made meanwhile', async () => {
  const { env } = doEnv(undefined, { RESEND_API_KEY: 're_x' });
  const { record: issued, key } = await issueFromSession(paidSession(), env);
  let activated;
  const resend = async () => {
    activated = await call('activate', { license_key: key, instance_name: 'laptop' }, env);   // buyer clicks Activate now
    return Response.json({ id: 'e1' });
  };
  assert.equal(await emailKey(issued, env, resend), 'sent');
  const after = await getRecord(env.LICENSES, key);
  assert.equal(after.instances.length, 1);
  assert.equal(after.instances[0].id, activated.body.instance.id);
  assert.ok(after.emailed_at);
});

test('a 100%-off checkout still gets a key', async () => {
  const { env } = doEnv();
  const r = await issueFromSession(paidSession({ payment_status: 'no_payment_required', amount_subtotal: 1499, payment_intent: null }), env);
  assert.equal(r.pending, undefined);
  assert.equal(r.record.activation_limit, PRO_ACTIVATIONS);
});

test('the plan comes from the payment link metadata, whatever the currency or amount', () => {
  assert.equal(isTeamPurchase({ metadata: { sendtoai_plan: 'team' }, currency: 'eur', amount_subtotal: 100 }), true);
  assert.equal(isTeamPurchase({ metadata: { sendtoai_plan: 'pro' }, currency: 'usd', amount_subtotal: 9999 }), false);
  assert.equal(isTeamPurchase({ currency: 'usd', amount_subtotal: 3900 }), true, 'amount is the fallback');
  assert.equal(isTeamPurchase({ currency: 'usd', amount_subtotal: 1499 }), false);
});

test('with REQUIRE_LIVEMODE on, a sandbox checkout mints nothing', async () => {
  const { env } = doEnv(undefined, { REQUIRE_LIVEMODE: 'on' });
  const r = await issueFromSession(paidSession({ id: 'cs_test_zz', livemode: false }), env);
  assert.equal(r.pending, true);
  assert.equal(await getRecord(env.LICENSES, await keyForSession('keygen', 'cs_test_zz')), null);
  assert.ok((await issueFromSession(paidSession(), env)).key, 'a live one does');
});

test('a refund that arrives before the sale event still ends with a disabled key', async () => {
  const { env } = doEnv();
  assert.equal(await revokeForPaymentIntent('pi_1', env), 'not-found');
  const r = await issueFromSession(paidSession(), env);
  assert.equal(r.record.disabled, true);
  assert.equal(r.record.disabled_reason, 'refund');
});

test('a retried sale event restores the refund lookup lost on the first try', async () => {
  const { env, storage } = doEnv();
  const { key } = await issueFromSession(paidSession(), env);
  storage.delete('pi:pi_1');                       // as if that write had failed
  await issueFromSession(paidSession(), env);     // Stripe retries
  assert.equal(await revokeForPaymentIntent('pi_1', env), 'disabled');
  assert.equal((await getRecord(env.LICENSES, key)).disabled, true);
});

test('dispute: disabled when opened, enabled again when won, but a refund stays disabled', async () => {
  const { env } = doEnv();
  const { key } = await issueFromSession(paidSession(), env);
  await webhook(env, { type: 'charge.dispute.created', data: { object: { payment_intent: 'pi_1' } } });
  assert.equal((await getRecord(env.LICENSES, key)).disabled, true);
  const lost = await webhook(env, { type: 'charge.dispute.closed', data: { object: { payment_intent: 'pi_1', status: 'lost' } } });
  assert.match(lost.body.ignored, /lost/);
  assert.equal((await getRecord(env.LICENSES, key)).disabled, true);
  const won = await webhook(env, { type: 'charge.dispute.closed', data: { object: { payment_intent: 'pi_1', status: 'won' } } });
  assert.equal(won.body.status, 'enabled');
  assert.equal((await getRecord(env.LICENSES, key)).disabled, false);

  await webhook(env, { type: 'charge.refunded', data: { object: { payment_intent: 'pi_1', refunded: true } } });
  const again = await webhook(env, { type: 'charge.dispute.closed', data: { object: { payment_intent: 'pi_1', status: 'won' } } });
  assert.equal(again.body.status, 'unchanged');
  assert.equal((await getRecord(env.LICENSES, key)).disabled, true, 'refunded keys stay off');
});

test('a disputed purchase that is then refunded stays off when the dispute closes in our favour', async () => {
  // Stripe's own advice for an inquiry is a full refund; it then closes as
  // warning_closed. Managed Payments can also refund a disputed sale itself.
  for (const status of ['warning_closed', 'won']) {
    const { env } = doEnv();
    const { key } = await issueFromSession(paidSession(), env);
    await webhook(env, { type: 'charge.dispute.created', data: { object: { payment_intent: 'pi_1' } } });
    const refund = await webhook(env, { type: 'charge.refunded', data: { object: { payment_intent: 'pi_1', refunded: true } } });
    assert.equal(refund.body.status, 'disabled');
    assert.equal((await getRecord(env.LICENSES, key)).disabled_reason, 'refund');
    const closed = await webhook(env, { type: 'charge.dispute.closed', data: { object: { payment_intent: 'pi_1', status } } });
    assert.equal(closed.body.status, 'unchanged');
    assert.equal((await getRecord(env.LICENSES, key)).disabled, true, `refunded, so off after ${status}`);
  }
});

test('refund, dispute and dispute-won all arriving before the sale event still end with a disabled key', async () => {
  const { env } = doEnv();
  await webhook(env, { type: 'charge.refunded', data: { object: { payment_intent: 'pi_1', refunded: true } } });
  await webhook(env, { type: 'charge.dispute.created', data: { object: { payment_intent: 'pi_1' } } });
  await webhook(env, { type: 'charge.dispute.closed', data: { object: { payment_intent: 'pi_1', status: 'won' } } });
  const r = await issueFromSession(paidSession(), env);
  assert.equal(r.record.disabled, true);
  assert.equal(r.record.disabled_reason, 'refund');
});

test('a dispute alone, known only from its marker, is still undone when it is won', async () => {
  const { env } = doEnv();
  await webhook(env, { type: 'charge.dispute.created', data: { object: { payment_intent: 'pi_1' } } });
  await webhook(env, { type: 'charge.dispute.closed', data: { object: { payment_intent: 'pi_1', status: 'won' } } });
  assert.equal((await issueFromSession(paidSession(), env)).record.disabled, false);
});

test('key e-mail: a wrong API key is retried later, a refused address is permanent', async () => {
  const { env } = doEnv(undefined, { RESEND_API_KEY: 're_x' });
  const { record: issued, key } = await issueFromSession(paidSession(), env);
  assert.equal(await emailKey(issued, env, async () => Response.json({ message: 'bad key' }, { status: 401 })), 'failed');
  let rec = await getRecord(env.LICENSES, key);
  assert.equal(rec.email_error, undefined);
  assert.match(rec.email_last_error, /401/);
  // The buyer opens the key page after the configuration is fixed: it goes out.
  const realFetch = globalThis.fetch;
  let sent = 0;
  globalThis.fetch = async () => { sent++; return Response.json({ id: 'e1' }); };
  try {
    const page = await worker.fetch(new Request(`https://x/thanks?session_id=${SID}`), env);
    assert.equal(page.status, 200);
  } finally { globalThis.fetch = realFetch; }
  assert.equal(sent, 1);
  rec = await getRecord(env.LICENSES, key);
  assert.ok(rec.emailed_at);
  assert.equal(rec.email_last_error, undefined);

  const env2 = doEnv(undefined, { RESEND_API_KEY: 're_x' }).env;
  const second = await issueFromSession(paidSession(), env2);
  assert.equal(await emailKey(second.record, env2, async () => Response.json({ message: 'invalid to' }, { status: 422 })), 'failed');
  assert.match((await getRecord(env2.LICENSES, second.key)).email_error, /422/);
});

test('the key page of a refunded purchase shows no key', async () => {
  const { env } = doEnv();
  const { key } = await issueFromSession(paidSession(), env);
  await revokeForPaymentIntent('pi_1', env);
  const html = await (await worker.fetch(new Request(`https://x/thanks?session_id=${SID}`), env)).text();
  assert.match(html, /refunded/);
  assert.equal(html.includes(key), false);
});

const lsList = (keys, instances) => async (url) => Response.json({
  data: String(url).includes('license-key-instances') ? instances : keys, links: {},
});
const lsKey = (over = {}) => ({ id: '11', attributes: { key: KEY, product_id: PRODUCT_ID, activation_limit: 5, disabled: false, status: 'active', order_id: 1, user_email: 'buyer@example.com', created_at: '2026-10-31T00:00:00Z', ...over } });
const lsInst = (id) => ({ id: `r-${id}`, attributes: { license_key_id: 11, identifier: id, name: id, created_at: '2026-11-01T00:00:00Z' } });

test('import never disables a working key and never empties its activations on a blank answer', async () => {
  const { env } = doEnv(undefined, { LS_API_KEY: 'k' });
  await importFromLemonSqueezy(env, lsList([lsKey()], [lsInst('m1'), lsInst('m2')]));
  await call('activate', { license_key: KEY, instance_name: 'own-machine' }, env);

  // Lemon Squeezy, winding down, reports the key disabled and lists no activations.
  const counts = await importFromLemonSqueezy(env, lsList([lsKey({ disabled: true, status: 'disabled' })], []));
  const rec = await getRecord(env.LICENSES, KEY);
  assert.equal(rec.disabled, false);
  assert.equal(rec.instances.length, 3);
  assert.equal(counts.kept_stored_activations, true);

  // A normal run still follows a deactivation made at Lemon Squeezy.
  await importFromLemonSqueezy(env, lsList([lsKey()], [lsInst('m1')]));
  assert.deepEqual((await getRecord(env.LICENSES, KEY)).instances.map(i => i.name).sort(), ['m1', 'own-machine']);
});

test('deactivate is "try again" when Lemon Squeezy cannot be asked about an unknown instance', async () => {
  const { env } = doEnv(undefined, { LS_FALLBACK: 'on' });
  await seed(env);
  const r = await call('deactivate', { license_key: KEY, instance_id: 'unknown-inst' }, env);
  assert.equal(r.status, 503);
  assert.equal('deactivated' in r.body, false);
});

test('admin: show, re-enable, change seats, free a slot; closed without the token', async () => {
  const { env } = doEnv(undefined, { ADMIN_TOKEN: 'secret-token' });
  await seed(env, { disabled: true, disabled_reason: 'dispute', instances: [{ id: 'i1', name: 'a', src: 'own' }, { id: 'i2', name: 'b', src: 'own' }] });
  const send = (body, token = 'secret-token') => worker.fetch(new Request('https://x/admin/record', { method: 'POST', body: JSON.stringify(body), headers: { Authorization: `Bearer ${token}` } }), env);
  assert.equal((await send({ key: KEY }, 'wrong')).status, 404);
  assert.equal((await (await send({ key: KEY })).json()).record.instances.length, 2);
  const out = await (await send({ key: KEY, disabled: false, activation_limit: 10, remove_instance: 'i1' })).json();
  assert.equal(out.record.disabled, false);
  assert.equal(out.record.disabled_reason, undefined);
  assert.equal(out.record.activation_limit, 10);
  assert.deepEqual(out.record.instances.map(i => i.id), ['i2']);
  assert.equal((await adminRecord({ key: 'AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE' }, env)).ok, false);
});
