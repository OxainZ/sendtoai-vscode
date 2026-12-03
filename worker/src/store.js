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

import { DurableObject } from 'cloudflare:workers';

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
    // Backup copy; the Durable Object is the source of truth.
    await this.env.LICENSES?.put(name, value);
  }
}

/** A {get, put} store over the Durable Object; falls back to plain KV if it is not bound. */
export function licenseStore(env) {
  if (!env.LICENSE_STORE) { return env.LICENSES; }
  const stub = env.LICENSE_STORE.get(env.LICENSE_STORE.idFromName('licenses'));
  return {
    get: (name) => stub.read(name),
    put: (name, value) => stub.write(name, value),
  };
}

/** env with LICENSES swapped for the consistent store. */
export const withStore = (env) => (env.LICENSE_STORE ? { ...env, LICENSES: licenseStore(env) } : env);
