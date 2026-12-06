// The changes that can be made to a license record. Pure and synchronous, so
// the Durable Object can apply one atomically between a read and a write
// (src/store.js), and the tests can apply it to a plain object.
//
// applyOp MUTATES `record` and returns { changed, error? }. Ops are plain
// JSON, because they cross the Durable Object RPC boundary.

/** Fields an admin or a webhook may set directly. */
const PATCHABLE = new Set(['disabled', 'disabled_reason', 'activation_limit', 'emailed_at', 'email_error', 'email_last_error', 'payment_intent']);

/**
 * The activation this install already holds, if any. The extension names an
 * install "<hostname>-<8 hex digits of an id generated once per install>", so
 * an equal name is the same install. A name without that id ("laptop") says
 * nothing about which machine is asking and never matches.
 */
export function sameInstall(record, name) {
  if (typeof name !== 'string' || !/-[0-9a-f]{8}$/.test(name)) { return undefined; }
  return (record.instances ?? []).find(i => i.name === name);
}

export function applyOp(record, op) {
  record.instances ??= [];
  record.removed ??= [];
  switch (op?.type) {
    case 'activate': {
      if (record.disabled) { return { changed: false, error: 'disabled' }; }
      // The same install asking again holds its slot already: its first answer
      // was lost on the way back (timeout, laptop lid), or two windows started
      // together. Without this every such retry took another slot, and the
      // one at the limit was refused although the machine was activated.
      if (sameInstall(record, op.instance?.name)) { return { changed: false }; }
      if (record.activation_limit !== null && record.activation_limit !== undefined
        && record.instances.length >= record.activation_limit) { return { changed: false, error: 'limit' }; }
      record.instances.push(op.instance);
      return { changed: true };
    }
    case 'deactivate': {
      const had = record.instances.some(i => i.id === op.instanceId);
      const marked = record.removed.includes(op.instanceId);
      if (!had && marked) { return { changed: false }; }
      record.instances = record.instances.filter(i => i.id !== op.instanceId);
      if (!marked) { record.removed.push(op.instanceId); }
      return { changed: true };
    }
    case 'learn-instance': {
      // An activation Lemon Squeezy has just vouched for.
      if (record.instances.some(i => i.id === op.instance.id)) { return { changed: false }; }
      record.instances.push(op.instance);
      record.removed = record.removed.filter(id => id !== op.instance.id);
      return { changed: true };
    }
    case 'patch': {
      let changed = false;
      for (const [k, v] of Object.entries(op.fields ?? {})) {
        if (!PATCHABLE.has(k)) { continue; }
        if (v === null) { if (k in record) { delete record[k]; changed = true; } continue; }
        if (JSON.stringify(record[k]) !== JSON.stringify(v)) { record[k] = v; changed = true; }
      }
      return { changed };
    }
    case 'disable': {
      if (record.disabled) {
        // Never overwrite the reason of an earlier disable, with one exception:
        // a refund outranks a dispute. Once the money has gone back, the
        // dispute closing in our favour (or an inquiry simply expiring) must
        // not switch the key on again, and 'enable-if' goes by this reason.
        if (op.reason === 'refund' && record.disabled_reason === 'dispute') {
          record.disabled_reason = 'refund';
          return { changed: true };
        }
        return { changed: false, error: 'already-disabled' };
      }
      record.disabled = true;
      if (op.reason) { record.disabled_reason = op.reason; }
      return { changed: true };
    }
    case 'enable-if': {
      // Undo a disable, but only the one made for this reason (a won dispute
      // must not re-enable a key that was refunded).
      if (!record.disabled || record.disabled_reason !== op.reason) { return { changed: false, error: 'not-applicable' }; }
      record.disabled = false;
      delete record.disabled_reason;
      return { changed: true };
    }
    case 'import': {
      // Merge what Lemon Squeezy lists for this key. Adds and refreshes; it
      // never disables a key (the refund webhook does that) and never drops an
      // activation made here.
      const before = JSON.stringify(record);
      const ls = op.fromLs;
      for (const k of ['id', 'activation_limit', 'product_id', 'variant_id', 'order_id', 'email', 'created_at']) {
        if (ls[k] !== null && ls[k] !== undefined) { record[k] = ls[k]; }
      }
      record.activation_limit ??= null;
      const own = record.instances.filter(i => i.src !== 'ls');
      const remote = (ls.instances ?? []).filter(i => !record.removed.includes(i.id));
      // op.keepLs: the instance list from Lemon Squeezy could not be trusted
      // this run, so keep the LS activations already stored.
      const lsKept = op.keepLs ? record.instances.filter(i => i.src === 'ls' && !remote.some(r => r.id === i.id)) : [];
      record.instances = [...remote, ...lsKept, ...own];
      return { changed: JSON.stringify(record) !== before };
    }
    default:
      throw new Error(`unknown op ${op?.type}`);
  }
}
