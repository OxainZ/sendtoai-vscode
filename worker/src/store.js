// Strongly consistent license store.
//
// Workers KV is eventually consistent: a read right after a write can return
// the old value. The extension activates a key and validates it moments
// later, so a stale read would say "instance not found" to a buyer who just
// paid. All reads and writes therefore go through ONE Durable Object, whose
// storage is strongly consistent. KV keeps a copy of every write (backup, and
// easy inspection with `wrangler kv`), and anything the Durable Object does
// not have yet is read from KV once and adopted, so nothing stored in KV
// before this existed is lost.
//
// Changes to a record (activate, deactivate, disable, …) run INSIDE the
// Durable Object, one at a time (`update`), so two requests for the same key
// can never overwrite each other's change.

import { DurableObject } from 'cloudflare:workers';
import { applyOp } from './ops.js';

export class LicenseStore extends DurableObject {
  async read(name) {
    const v = await this.ctx.storage.get(name);
    if (v !== undefined) { return v; }
    const fromKv = await this.env.LICENSES?.get(name);
    if (fromKv !== null && fromKv !== undefined) { await this.ctx.storage.put(name, fromKv); }
    return fromKv ?? null;
  }

  async write(name, value) {
    await this.ctx.storage.put(name, value);
    // Backup copy only. The Durable Object is the source of truth, so a KV
    // failure must never fail a request whose change is already stored.
    const backup = Promise.resolve()
      .then(() => this.env.LICENSES?.put(name, value))
      .catch((e) => console.error(JSON.stringify({ event: 'kv-backup', error: String(e) })));
    if (this.ctx.waitUntil) { this.ctx.waitUntil(backup); } else { await backup; }
  }

  /**
   * Apply one change to the JSON record stored under `name`, atomically.
   * Returns { record, changed, error? }; record is null if nothing is stored.
   */
  update(name, op) {
    const run = async () => {
      const raw = await this.read(name);
      if (raw === null) { return { record: null, changed: false, error: 'missing' }; }
      const record = JSON.parse(raw);
      const out = applyOp(record, op);
      if (out.changed) { await this.write(name, JSON.stringify(record)); }
      return { record, changed: out.changed, ...(out.error ? { error: out.error } : {}) };
    };
    // One update at a time, whatever the previous one did.
    const next = (this.queue ?? Promise.resolve()).then(run, run);
    this.queue = next.catch(() => { /* keep the chain alive */ });
    return next;
  }
}

/** A {get, put, update} store over the Durable Object; falls back to plain KV if it is not bound. */
export function licenseStore(env) {
  if (!env.LICENSE_STORE) { return env.LICENSES; }
  const stub = env.LICENSE_STORE.get(env.LICENSE_STORE.idFromName('licenses'));
  return {
    get: (name) => stub.read(name),
    put: (name, value) => stub.write(name, value),
    update: (name, op) => stub.update(name, op),
  };
}

/** env with LICENSES swapped for the consistent store. */
export const withStore = (env) => (env.LICENSE_STORE ? { ...env, LICENSES: licenseStore(env) } : env);
