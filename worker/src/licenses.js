// sendtoai license service — the part that outlives Lemon Squeezy.
//
// Lemon Squeezy stops on 2027-03-31 and its license keys go with it. This
// module answers the same three calls the extension already makes
// (activate / validate / deactivate) in the same JSON shape, from a KV store
// that holds every key ever sold: same key strings, same activation limits,
// same instance ids. A buyer never has to do anything.
//
// While Lemon Squeezy is still up (LS_FALLBACK != "off") anything this store
// does not know yet is asked there and remembered, so a key bought five
// minutes ago works before the next import has run.

import { applyOp, sameInstall } from './ops.js';

const LS_API = 'https://api.lemonsqueezy.com/v1';
const LS_TIMEOUT_MS = 5000;

// Product ids this service vouches for. 926714 is the Lemon Squeezy product
// (Pro and Team are variants of it); the extension checks meta.product_id
// against the same number, so keys issued here in future reuse it.
export const PRODUCT_ID = 926714;
const PRODUCT_IDS = new Set([PRODUCT_ID]);

const KEY_RE = /^[A-Z0-9]{8}-[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{12}$/i;
const kvName = (key) => `k:${String(key).toLowerCase()}`;

const MSG = {
  notFound: 'license_key not found.',
  disabled: 'This license key has been disabled.',
  limit: 'This license key has reached the activation limit.',
  instance: 'The instance_id was not found for this license key.',
  unavailable: 'License service temporarily unavailable.',
};

function json(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

// ── Store ─────────────────────────────────────────────────────────────────────
// One KV value per key:
//   { key, id, disabled, activation_limit, product_id, variant_id, order_id,
//     email, source: 'ls' | 'own', created_at,
//     instances: [{ id, name, created_at, src: 'ls' | 'own' }],
//     removed:   [instance ids deactivated here, so an import never revives them] }

export async function getRecord(kv, key) {
  const raw = await kv.get(kvName(key));
  return raw ? JSON.parse(raw) : null;
}

export async function putRecord(kv, record) {
  await kv.put(kvName(record.key), JSON.stringify(record));
}

/**
 * Apply one change (src/ops.js) to a stored record. Through the Durable Object
 * this is atomic; on a plain KV namespace (tests, or no binding) it is a
 * read-modify-write. Returns { record, changed, error? }; record is null when
 * the key is not stored.
 */
export async function updateRecord(kv, key, op) {
  const name = kvName(key);
  if (typeof kv.update === 'function') { return kv.update(name, op); }
  const raw = await kv.get(name);
  if (raw === null || raw === undefined) { return { record: null, changed: false, error: 'missing' }; }
  const record = JSON.parse(raw);
  const out = applyOp(record, op);
  if (out.changed) { await kv.put(name, JSON.stringify(record)); }
  return { record, changed: out.changed, ...(out.error ? { error: out.error } : {}) };
}

/** Mark a key disabled in the store, creating the record if it is not there yet. */
export async function markDisabled(kv, lsKey, reason = 'refund') {
  const attrs = lsKey?.attributes;
  if (!kv || !attrs?.key) { return; }
  const r = await updateRecord(kv, attrs.key, { type: 'disable', reason });
  if (r.record) { return; }
  await putRecord(kv, { ...recordFromLs(lsKey, []), disabled: true, disabled_reason: reason });
}

function recordFromLs(lsKey, instances) {
  const a = lsKey.attributes;
  return {
    key: a.key,
    id: Number(lsKey.id) || null,
    disabled: !!a.disabled || a.status === 'disabled',   // the API sends true/false or 1/0
    activation_limit: a.activation_limit || null,       // null or 0 = unlimited
    product_id: a.product_id ?? null,
    variant_id: a.variant_id ?? null,
    order_id: a.order_id ?? null,
    email: a.user_email ?? null,
    source: 'ls',
    created_at: a.created_at ?? null,
    instances,
    removed: [],
  };
}

// ── Response shape (mirrors the Lemon Squeezy License API) ────────────────────
// No customer name or e-mail: these endpoints are public.

function body(flag, value, record, instance, error = null) {
  return {
    [flag]: value,
    error,
    license_key: record ? {
      id: record.id,
      status: record.disabled ? 'disabled' : (record.instances.length ? 'active' : 'inactive'),
      key: record.key,
      activation_limit: record.activation_limit,
      activation_usage: record.instances.length,
      created_at: record.created_at,
      expires_at: null,
    } : null,
    instance: instance ? { id: instance.id, name: instance.name, created_at: instance.created_at } : null,
    meta: record ? { product_id: record.product_id, variant_id: record.variant_id, order_id: record.order_id } : null,
  };
}

// ── Lemon Squeezy fallback ────────────────────────────────────────────────────

const fallbackOn = (env) => String(env.LS_FALLBACK ?? 'on').toLowerCase() !== 'off';

/** Ask the Lemon Squeezy License API. Returns its JSON only if it is a real verdict. */
async function askLs(op, params, flag, fetchImpl) {
  try {
    const res = await fetchImpl(`${LS_API}/licenses/${op}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
      body: JSON.stringify(params),
      signal: AbortSignal.timeout(LS_TIMEOUT_MS),
    });
    if (res.status >= 500 || res.status === 429) { return null; }
    const data = await res.json();
    return data && typeof data === 'object' && typeof data[flag] === 'boolean' ? data : null;
  } catch { return null; }
}

/** Remember a key Lemon Squeezy has just vouched for. */
async function learnFromLs(kv, key, data) {
  if (!PRODUCT_IDS.has(data.meta?.product_id)) { return null; }
  const inst = data.instance?.id
    ? { id: data.instance.id, name: data.instance.name ?? '', created_at: data.instance.created_at ?? null, src: 'ls' }
    : null;
  if (await getRecord(kv, key)) {
    if (!inst) { return getRecord(kv, key); }
    return (await updateRecord(kv, key, { type: 'learn-instance', instance: inst })).record;
  }
  const record = {
    key: data.license_key?.key ?? key,
    id: data.license_key?.id ?? null,
    disabled: false,
    activation_limit: data.license_key?.activation_limit || null,
    product_id: data.meta.product_id,
    variant_id: data.meta.variant_id ?? null,
    order_id: data.meta.order_id ?? null,
    email: data.meta.customer_email ?? null,
    source: 'ls',
    created_at: data.license_key?.created_at ?? null,
    instances: inst ? [inst] : [],
    removed: [],
  };
  await putRecord(kv, record);
  return record;
}

// ── The three public calls ────────────────────────────────────────────────────

async function readParams(request) {
  const text = await request.text();
  if (text.length > 4096) { return {}; }
  try {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return Object.fromEntries(new URLSearchParams(text));
  }
}

/**
 * Handle POST /v1/licenses/{activate,validate,deactivate}.
 * A 503 means "no verdict": the extension keeps whatever it last verified.
 */
export async function handleLicense(op, request, env, fetchImpl = fetch) {
  const flag = { activate: 'activated', validate: 'valid', deactivate: 'deactivated' }[op];
  if (!flag) { return new Response('Not found', { status: 404 }); }
  const kv = env.LICENSES;
  if (!kv) { return json({ error: MSG.unavailable }, 503); }

  const p = await readParams(request);
  const key = typeof p.license_key === 'string' ? p.license_key.trim() : '';
  const instanceId = typeof p.instance_id === 'string' ? p.instance_id.trim() : '';
  const instanceName = typeof p.instance_name === 'string' ? p.instance_name.trim().slice(0, 80) : '';
  if (!KEY_RE.test(key)) { return json(body(flag, false, null, null, MSG.notFound), 404); }

  const record = await getRecord(kv, key);

  // A key this store has never seen: Lemon Squeezy decides while it still can.
  if (!record) {
    if (!fallbackOn(env)) {
      // Lemon Squeezy is gone. A machine that was working must not lose Pro
      // because its key is missing here (an import that stopped half-way): for
      // validate, "not in the store" is no verdict, and the extension keeps
      // what it last verified. A key nobody ever verified gains nothing from
      // that. A NEW activation of an unknown key is refused outright.
      if (op === 'validate') { return json({ error: MSG.notFound }, 404); }
      return json(body(flag, false, null, null, MSG.notFound), 404);
    }
    const params = { license_key: key };
    if (instanceId) { params.instance_id = instanceId; }
    if (instanceName) { params.instance_name = instanceName; }
    const data = await askLs(op, params, flag, fetchImpl);
    if (!data) { return json({ error: MSG.unavailable }, 503); }
    if (data[flag] === true && op !== 'deactivate') { await learnFromLs(kv, key, data); }
    return json(data, data[flag] === true ? 200 : 400);
  }

  if (!PRODUCT_IDS.has(record.product_id)) { return json(body(flag, false, null, null, MSG.notFound), 404); }
  const known = instanceId ? record.instances.find(i => i.id === instanceId) : undefined;

  if (op === 'activate') {
    if (record.disabled) { return json(body(flag, false, record, null, MSG.disabled), 400); }
    if (!instanceName) { return json(body(flag, false, record, null, 'The instance_name field is required.'), 400); }
    const instance = { id: crypto.randomUUID(), name: instanceName, created_at: new Date().toISOString(), src: 'own' };
    // The limit is checked where the slot is taken, so two machines activating
    // at the same moment each get their own slot or a clear refusal.
    const r = await updateRecord(kv, key, { type: 'activate', instance });
    const now = r.record ?? record;
    if (r.error === 'disabled') { return json(body(flag, false, now, null, MSG.disabled), 400); }
    if (r.error === 'limit') { return json(body(flag, false, now, null, MSG.limit), 400); }
    if (r.error) { throw new Error(`activate: ${r.error}`); }
    // Not changed and no error: this install already held a slot (see ops.js).
    const granted = r.changed ? instance : sameInstall(now, instanceName);
    if (!granted) { throw new Error('activate: no instance'); }
    return json(body(flag, true, now, granted));
  }

  if (op === 'validate') {
    if (record.disabled) { return json(body(flag, false, record, known ?? null, MSG.disabled), 400); }
    if (!instanceId) { return json(body(flag, true, record, null)); }
    if (known) { return json(body(flag, true, record, known)); }
    // An instance created at Lemon Squeezy after the last import.
    if (fallbackOn(env) && !record.removed.includes(instanceId)) {
      const data = await askLs('validate', { license_key: key, instance_id: instanceId }, 'valid', fetchImpl);
      if (!data) { return json({ error: MSG.unavailable }, 503); }
      if (data.valid === true) {
        const updated = await learnFromLs(kv, key, data);
        const inst = updated?.instances.find(i => i.id === instanceId);
        if (updated && inst) { return json(body(flag, true, updated, inst)); }
      }
    }
    return json(body(flag, false, record, null, MSG.instance), 400);
  }

  // deactivate
  if (!known) {
    if (fallbackOn(env) && instanceId) {
      const data = await askLs('deactivate', { license_key: key, instance_id: instanceId }, 'deactivated', fetchImpl);
      // Lemon Squeezy could not be asked: no verdict, try again later.
      if (!data) { return json({ error: MSG.unavailable }, 503); }
      if (data.deactivated === true) {
        const r = await updateRecord(kv, key, { type: 'deactivate', instanceId });
        return json(body(flag, true, r.record ?? record, null));
      }
    }
    return json(body(flag, false, record, null, MSG.instance), 400);
  }
  const r = await updateRecord(kv, key, { type: 'deactivate', instanceId });
  return json(body(flag, true, r.record ?? record, null));
}

// ── Import from Lemon Squeezy ─────────────────────────────────────────────────

async function listAll(path, apiKey, fetchImpl) {
  const headers = { 'Authorization': `Bearer ${apiKey}`, 'Accept': 'application/vnd.api+json' };
  const out = [];
  let url = `${LS_API}/${path}?page[size]=100`;
  for (let page = 0; url && page < 40; page++) {
    const res = await fetchImpl(url, { headers });
    if (!res.ok) { throw new Error(`list ${path}: HTTP ${res.status}`); }
    const data = await res.json();
    out.push(...(data.data ?? []));
    url = data.links?.next ?? null;
  }
  // A silently truncated list would look like "these activations are gone".
  if (url) { throw new Error(`list ${path}: more than 40 pages, refusing a partial import`); }
  return out;
}

/**
 * Copy every key and activation of our product from Lemon Squeezy into the
 * store. Safe to run repeatedly: it never deletes a key, never revives an
 * instance deactivated here, never touches instances created here, and only
 * writes records that changed.
 *
 * It only ever ADDS trust. A key Lemon Squeezy reports as disabled is not
 * disabled here (refunds and disputes arrive through the webhook; anything
 * else is POST /admin/record), and if Lemon Squeezy returns no activations at
 * all while the store has some, the stored ones are kept: a service that is
 * shutting down must not be able to switch off every customer.
 */
export async function importFromLemonSqueezy(env, fetchImpl = fetch) {
  if (!env.LICENSES) { throw new Error('LICENSES KV binding is missing'); }
  if (!env.LS_API_KEY) { throw new Error('LS_API_KEY secret is not set'); }

  const keys = (await listAll('license-keys', env.LS_API_KEY, fetchImpl))
    .filter(k => PRODUCT_IDS.has(k.attributes?.product_id) && typeof k.attributes?.key === 'string');
  const byKeyId = new Map();
  for (const inst of await listAll('license-key-instances', env.LS_API_KEY, fetchImpl)) {
    const a = inst.attributes ?? {};
    if (!a.identifier) { continue; }
    const list = byKeyId.get(String(a.license_key_id)) ?? [];
    list.push({ id: a.identifier, name: a.name ?? '', created_at: a.created_at ?? null, src: 'ls' });
    byKeyId.set(String(a.license_key_id), list);
  }

  const keepLs = byKeyId.size === 0;   // no activations listed at all: do not trust that
  const counts = { total: keys.length, added: 0, updated: 0, unchanged: 0, disabled: 0, instances: 0 };
  if (keepLs) { counts.kept_stored_activations = true; }
  for (const lsKey of keys) {
    const remote = byKeyId.get(String(lsKey.id)) ?? [];
    const fromLs = recordFromLs(lsKey, remote);
    const r = await updateRecord(env.LICENSES, lsKey.attributes.key, { type: 'import', fromLs, keepLs });
    let stored = r.record;
    if (!stored) {
      stored = fromLs;
      await putRecord(env.LICENSES, stored);
      counts.added++;
    } else if (r.changed) { counts.updated++; } else { counts.unchanged++; }
    if (stored.disabled) { counts.disabled++; }
    counts.instances += stored.instances.length;
  }
  return counts;
}
