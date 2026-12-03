import { test } from 'node:test';
import assert from 'node:assert/strict';
import { LicenseStore, licenseStore, withStore } from '../src/store.js';

function memoryKv(init = {}) {
  const map = new Map(Object.entries(init));
  return { map, get: async (k) => map.get(k) ?? null, put: async (k, v) => { map.set(k, v); } };
}
function doEnv(kv) {
  const storage = new Map();
  const obj = new LicenseStore({ storage: { get: async (k) => storage.get(k), put: async (k, v) => { storage.set(k, v); } } }, { LICENSES: kv });
  return { storage, env: { LICENSES: kv, LICENSE_STORE: { idFromName: () => 'id', get: () => obj } } };
}

test('a write is read back at once, and KV keeps a backup copy', async () => {
  const kv = memoryKv();
  const { env, storage } = doEnv(kv);
  const store = licenseStore(env);
  await store.put('k:a', '{"v":1}');
  assert.equal(await store.get('k:a'), '{"v":1}');
  assert.equal(storage.get('k:a'), '{"v":1}');
  assert.equal(kv.map.get('k:a'), '{"v":1}');
});

test('records already in KV are adopted on first read; misses stay null', async () => {
  const kv = memoryKv({ 'k:old': '{"imported":true}' });
  const { env, storage } = doEnv(kv);
  const store = licenseStore(env);
  assert.equal(await store.get('k:old'), '{"imported":true}');
  assert.equal(storage.get('k:old'), '{"imported":true}', 'copied into the Durable Object');
  kv.map.set('k:old', '{"stale":true}');
  assert.equal(await store.get('k:old'), '{"imported":true}', 'the Durable Object is the source of truth');
  assert.equal(await store.get('k:none'), null);
});

test('without the binding, the plain KV namespace is used unchanged', () => {
  const kv = memoryKv();
  assert.equal(licenseStore({ LICENSES: kv }), kv);
  const env = { LICENSES: kv };
  assert.equal(withStore(env), env);
});
