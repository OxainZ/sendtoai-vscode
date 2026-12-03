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

/** Mark a key disabled in the store, creating the record if it is not there yet. */
export async function markDisabled(kv, lsKey) {
  const attrs = lsKey?.attributes;
  if (!kv || !attrs?.key) { return; }
  const existing = await getRecord(kv, attrs.key);
  if (existing?.disabled) { return; }
  await putRecord(kv, { ...(existing ?? recordFromLs(lsKey, [])), disabled: true });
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
  const record = (await getRecord(kv, key)) ?? {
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
    instances: [],
    removed: [],
  };
  const inst = data.instance;
  if (inst?.id && !record.instances.some(i => i.id === inst.id)) {
    record.instances.push({ id: inst.id, name: inst.name ?? '', created_at: inst.created_at ?? null, src: 'ls' });
    record.removed = record.removed.filter(id => id !== inst.id);
  }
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
    if (!fallbackOn(env)) { return json(body(flag, false, null, null, MSG.notFound), 404); }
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
    if (record.activation_limit !== null && record.instances.length >= record.activation_limit) {
      return json(body(flag, false, record, null, MSG.limit), 400);
    }
    const instance = { id: crypto.randomUUID(), name: instanceName, created_at: new Date().toISOString(), src: 'own' };
    record.instances.push(instance);
    await putRecord(kv, record);
    return json(body(flag, true, record, instance));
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
      if (data?.deactivated === true) {
        if (!record.removed.includes(instanceId)) { record.removed.push(instanceId); await putRecord(kv, record); }
        return json(body(flag, true, record, null));
      }
    }
    return json(body(flag, false, record, null, MSG.instance), 400);
  }
  record.instances = record.instances.filter(i => i.id !== instanceId);
  if (!record.removed.includes(instanceId)) { record.removed.push(instanceId); }
  await putRecord(kv, record);
  return json(body(flag, true, record, null));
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
  return out;
}

/**
 * Copy every key and activation of our product from Lemon Squeezy into the
 * store. Safe to run repeatedly: it never deletes a key, never revives an
 * instance deactivated here, never touches instances created here, and only
 * writes records that changed. While it runs, the Lemon Squeezy dashboard
 * stays the place to disable or re-enable a key; the store follows it.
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

  const counts = { total: keys.length, added: 0, updated: 0, unchanged: 0, disabled: 0, instances: 0 };
  for (const lsKey of keys) {
    const remote = byKeyId.get(String(lsKey.id)) ?? [];
    const existing = await getRecord(env.LICENSES, lsKey.attributes.key);
    const next = recordFromLs(lsKey, remote);
    if (existing) {
      next.removed = existing.removed ?? [];
      const own = (existing.instances ?? []).filter(i => i.src === 'own');
      next.instances = [...remote.filter(i => !next.removed.includes(i.id)), ...own];
    }
    if (next.disabled) { counts.disabled++; }
    counts.instances += next.instances.length;
    if (existing && JSON.stringify(existing) === JSON.stringify(next)) { counts.unchanged++; continue; }
    await putRecord(env.LICENSES, next);
    if (existing) { counts.updated++; } else { counts.added++; }
  }
  return counts;
}
