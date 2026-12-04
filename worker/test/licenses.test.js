import { test } from 'node:test';
import assert from 'node:assert/strict';
import worker, { disableKeysForOrder } from '../src/index.js';
import { handleLicense, importFromLemonSqueezy, getRecord, PRODUCT_ID } from '../src/licenses.js';

const KEY = '38B1460A-5104-4067-A91D-77B872934D51';
const OTHER = 'AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE';

function memoryKv() {
  const map = new Map();
  return { map, get: async (k) => map.get(k) ?? null, put: async (k, v) => { map.set(k, v); } };
}
const post = (op, body) => new Request(`https://x/v1/licenses/${op}`, { method: 'POST', body: JSON.stringify(body) });
const lsDown = async () => { throw new Error('ECONNREFUSED'); };
const lsGone = async () => new Response('<html>Gone</html>', { status: 410 });
const call = async (op, body, env, fetchImpl = lsDown) => {
  const res = await handleLicense(op, post(op, body), env, fetchImpl);
  return { status: res.status, body: await res.json() };
};
async function seed(kv, over = {}) {
  await kv.put(`k:${KEY.toLowerCase()}`, JSON.stringify({
    key: KEY, id: 11, disabled: false, activation_limit: 2, product_id: PRODUCT_ID, variant_id: null,
    order_id: 3238752, email: 'buyer@example.com', source: 'ls', created_at: '2026-10-31T00:00:00Z',
    instances: [{ id: 'inst-old', name: 'laptop-1234', created_at: '2026-10-31T00:00:00Z', src: 'ls' }],
    removed: [], ...over,
  }));
}

test('an imported key validates with its original instance id, even with Lemon Squeezy gone', async () => {
  const env = { LICENSES: memoryKv(), LS_FALLBACK: 'off' };
  await seed(env.LICENSES);
  const r = await call('validate', { license_key: KEY.toLowerCase(), instance_id: 'inst-old' }, env, lsGone);
  assert.equal(r.status, 200);
  assert.equal(r.body.valid, true);
  assert.equal(r.body.meta.product_id, 926714, 'the extension checks this exact product id');
  assert.equal(r.body.license_key.activation_usage, 1);
  assert.equal(JSON.stringify(r.body).includes('buyer@example.com'), false, 'public endpoint never returns the e-mail');
});

test('activate hands out a new instance until the limit, then says "activation limit"', async () => {
  const env = { LICENSES: memoryKv(), LS_FALLBACK: 'off' };
  await seed(env.LICENSES);
  const a = await call('activate', { license_key: KEY, instance_name: 'desktop-abcd' }, env);
  assert.equal(a.body.activated, true);
  assert.match(a.body.instance.id, /^[0-9a-f-]{36}$/);
  const v = await call('validate', { license_key: KEY, instance_id: a.body.instance.id }, env);
  assert.equal(v.body.valid, true);

  const full = await call('activate', { license_key: KEY, instance_name: 'third' }, env);
  assert.equal(full.body.activated, false);
  assert.match(full.body.error.toLowerCase(), /activation limit/, 'the extension matches on this phrase');

  const d = await call('deactivate', { license_key: KEY, instance_id: 'inst-old' }, env);
  assert.equal(d.body.deactivated, true);
  const again = await call('activate', { license_key: KEY, instance_name: 'third' }, env);
  assert.equal(again.body.activated, true, 'deactivating frees a slot');
});

test('a disabled key is refused; an unknown instance says "instance" so the extension re-activates', async () => {
  const env = { LICENSES: memoryKv(), LS_FALLBACK: 'off' };
  await seed(env.LICENSES);
  const gone = await call('validate', { license_key: KEY, instance_id: 'nope' }, env);
  assert.equal(gone.body.valid, false);
  assert.match(gone.body.error.toLowerCase(), /instance/);

  await seed(env.LICENSES, { disabled: true });
  assert.equal((await call('validate', { license_key: KEY, instance_id: 'inst-old' }, env)).body.valid, false);
  assert.equal((await call('activate', { license_key: KEY, instance_name: 'x' }, env)).body.activated, false);
});

test('unknown key: no verdict while Lemon Squeezy cannot be asked; once fallback is off, validate stays no-verdict and activate is refused', async () => {
  const on = { LICENSES: memoryKv() };
  assert.equal((await call('validate', { license_key: OTHER, instance_id: 'i' }, on, lsDown)).status, 503);
  assert.equal((await call('activate', { license_key: OTHER, instance_name: 'n' }, on, lsGone)).status, 503);

  const off = { LICENSES: memoryKv(), LS_FALLBACK: 'off' };
  const r = await call('validate', { license_key: OTHER, instance_id: 'i' }, off, lsDown);
  assert.equal(r.status, 404);
  assert.equal('valid' in r.body, false, 'no boolean: a machine that was working keeps Pro if its key is missing from the store');
  const act = await call('activate', { license_key: OTHER, instance_name: 'n' }, off, lsDown);
  assert.equal(act.body.activated, false, 'a new activation of an unknown key is a firm no');

  assert.equal((await call('validate', { license_key: 'garbage' }, on)).body.valid, false, 'malformed keys never reach Lemon Squeezy');
  assert.equal((await call('validate', { license_key: KEY }, {})).status, 503, 'missing KV binding is no verdict, not "invalid"');
});

test('a key bought minutes ago is confirmed by Lemon Squeezy once and remembered', async () => {
  const env = { LICENSES: memoryKv() };
  let asked = 0;
  const ls = async (url, init) => {
    asked++;
    assert.equal(url, 'https://api.lemonsqueezy.com/v1/licenses/activate');
    assert.deepEqual(JSON.parse(init.body), { license_key: KEY, instance_name: 'laptop-1' });
    return Response.json({
      activated: true, error: null,
      license_key: { id: 11, status: 'active', key: KEY, activation_limit: 5, activation_usage: 1, created_at: 'c' },
      instance: { id: 'ls-inst', name: 'laptop-1', created_at: 'c' },
      meta: { product_id: 926714, order_id: 9, variant_id: 3, customer_email: 'buyer@example.com' },
    });
  };
  const a = await call('activate', { license_key: KEY, instance_name: 'laptop-1' }, env, ls);
  assert.equal(a.body.activated, true);
  const v = await call('validate', { license_key: KEY, instance_id: 'ls-inst' }, env, lsGone);
  assert.equal(v.body.valid, true, 'second call is answered from the store');
  assert.equal(asked, 1);
  assert.equal((await getRecord(env.LICENSES, KEY)).activation_limit, 5);
});

test('a key for some other Lemon Squeezy product is never stored', async () => {
  const env = { LICENSES: memoryKv() };
  const ls = async () => Response.json({ valid: true, license_key: { key: KEY }, instance: { id: 'i' }, meta: { product_id: 1 } });
  await call('validate', { license_key: KEY, instance_id: 'i' }, env, ls);
  assert.equal(env.LICENSES.map.size, 0);
});

test('an instance created at Lemon Squeezy after the last import is looked up, or left undecided if it cannot be', async () => {
  const env = { LICENSES: memoryKv() };
  await seed(env.LICENSES);
  assert.equal((await call('validate', { license_key: KEY, instance_id: 'new-ls' }, env, lsDown)).status, 503,
    'never "invalid" just because Lemon Squeezy is unreachable');
  const ls = async () => Response.json({ valid: true, license_key: { key: KEY }, instance: { id: 'new-ls', name: 'pc', created_at: 'c' }, meta: { product_id: 926714 } });
  assert.equal((await call('validate', { license_key: KEY, instance_id: 'new-ls' }, env, ls)).body.valid, true);
  assert.equal((await getRecord(env.LICENSES, KEY)).instances.length, 2);
});

function lsApi({ keys, instances }) {
  return async (url, init) => {
    assert.equal(init.headers.Authorization, 'Bearer api-key');
    if (url.includes('/license-key-instances')) { return Response.json({ data: instances, links: {} }); }
    if (url.includes('/license-keys')) { return Response.json({ data: keys, links: {} }); }
    throw new Error('unexpected ' + url);
  };
}
const lsKey = (id, key, over = {}) => ({ id: String(id), attributes: { key, product_id: 926714, activation_limit: 5, disabled: false, status: 'active', order_id: 100 + id, user_email: 'b@example.com', created_at: 'c', ...over } });
const lsInst = (keyId, identifier) => ({ id: '1', attributes: { license_key_id: keyId, identifier, name: 'pc', created_at: 'c' } });

test('import copies keys and activations, keeps local changes, and is idempotent', async () => {
  const env = { LICENSES: memoryKv(), LS_API_KEY: 'api-key', LS_FALLBACK: 'off' };
  const api = lsApi({
    keys: [lsKey(1, KEY, { disabled: 0, activation_limit: 0 }), lsKey(2, OTHER, { disabled: 1 }), lsKey(3, 'FFFFFFFF-0000-0000-0000-000000000000', { product_id: 5 })],
    instances: [lsInst(1, 'ls-a'), lsInst(1, 'ls-b')],
  });
  assert.deepEqual(await importFromLemonSqueezy(env, api), { total: 2, added: 2, updated: 0, unchanged: 0, disabled: 1, instances: 2 });
  assert.equal(env.LICENSES.map.size, 2, 'foreign product is skipped');
  assert.equal((await getRecord(env.LICENSES, KEY)).activation_limit, null, 'a limit of 0 means unlimited');
  assert.equal((await getRecord(env.LICENSES, KEY)).disabled, false);
  assert.equal((await call('validate', { license_key: OTHER }, env)).body.valid, false, 'disabled at Lemon Squeezy stays disabled');

  // Local activity between imports: one LS instance deactivated here, one new activation here.
  await call('deactivate', { license_key: KEY, instance_id: 'ls-a' }, env);
  const own = await call('activate', { license_key: KEY, instance_name: 'new-pc' }, env);
  const second = await importFromLemonSqueezy(env, api);
  assert.equal(second.unchanged, 2, 'nothing rewritten');
  const ids = (await getRecord(env.LICENSES, KEY)).instances.map(i => i.id).sort();
  assert.deepEqual(ids, ['ls-b', own.body.instance.id].sort(), 'deactivated instance is not revived; own instance survives');
});

test('import fails loudly and writes nothing when Lemon Squeezy errors', async () => {
  const env = { LICENSES: memoryKv(), LS_API_KEY: 'api-key' };
  await seed(env.LICENSES);
  const before = env.LICENSES.map.get(`k:${KEY.toLowerCase()}`);
  await assert.rejects(() => importFromLemonSqueezy(env, async () => new Response('gone', { status: 410 })), /HTTP 410/);
  assert.equal(env.LICENSES.map.get(`k:${KEY.toLowerCase()}`), before);
});

test('a refund disables the key in the store as well as at Lemon Squeezy', async () => {
  const kv = memoryKv();
  await seed(kv);
  const fetchImpl = async (url) => url.includes('/license-keys?')
    ? { ok: true, status: 200, json: async () => ({ data: [lsKey(11, KEY)] }) }
    : { ok: true, status: 200 };
  await disableKeysForOrder(3238752, 'k', fetchImpl, kv);
  const r = await call('validate', { license_key: KEY, instance_id: 'inst-old' }, { LICENSES: kv, LS_FALLBACK: 'off' });
  assert.equal(r.body.valid, false);
  assert.match(r.body.error, /disabled/);
});

test('routes: license calls are public, admin import needs the token', async () => {
  const env = { LICENSES: memoryKv(), LS_FALLBACK: 'off', ADMIN_TOKEN: 'tok', LS_API_KEY: 'api-key' };
  await seed(env.LICENSES);
  const ok = await worker.fetch(post('validate', { license_key: KEY, instance_id: 'inst-old' }), env);
  assert.equal((await ok.json()).valid, true);
  const noToken = await worker.fetch(new Request('https://x/admin/import', { method: 'POST' }), env);
  assert.equal(noToken.status, 404);
  const wrong = await worker.fetch(new Request('https://x/admin/import', { method: 'POST', headers: { Authorization: 'Bearer nope' } }), env);
  assert.equal(wrong.status, 404);
  const disabled = await worker.fetch(new Request('https://x/admin/import', { method: 'POST', headers: { Authorization: 'Bearer ' } }), { ...env, ADMIN_TOKEN: undefined });
  assert.equal(disabled.status, 404, 'no token configured means no admin endpoint');
});
