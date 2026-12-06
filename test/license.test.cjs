// Licensing state machine, driven the way real machines drive it: several VS
// Code windows (each its own copy of the compiled extension, as each window is
// its own extension-host process) that share one SecretStorage, one
// globalState and one settings file, against an in-process license server
// that follows the worker's contract (worker/src/licenses.js): every activate
// call creates a NEW instance and takes a slot.
//
// Nothing here touches the network (https.request is replaced; an unknown host
// throws) and nothing waits in real time: setTimeout and Date.now run on a
// virtual clock, and Math.random is seeded, so every run is reproducible.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const https = require('node:https');
const path = require('node:path');

const OUT = path.resolve(__dirname, '..', 'out') + path.sep;
process.env.SENDTOAI_TEST_HOOKS = '1';

const KEY = 'ABCD1234-AAAA-BBBB-CCCC-123456789ABC';
const KEY2 = 'ZZZZ9999-AAAA-BBBB-CCCC-0THERKEY0001';
const ACTIVATION = 'sendtoai.activation';
const SETTING = 'sendtoai.licenseKey';
const CACHE = 'sendtoai.licenseCache';
const T0 = Date.UTC(2026, 0, 1);

const real = {
  setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout,
  setImmediate: globalThis.setImmediate, now: Date.now, random: Math.random, request: https.request,
};

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ── virtual clock ────────────────────────────────────────────────────────────
class Clock {
  constructor() { this.t = 0; this.seq = 0; this.timers = new Map(); }
  setTimeout(fn, ms = 0, ...args) {
    const id = ++this.seq;
    this.timers.set(id, { id, at: this.t + Math.max(0, Number(ms) || 0), fn, args });
    return id;
  }
  clearTimeout(id) { this.timers.delete(id); }
  /** Let every pending promise continuation run. */
  drain() { return new Promise(resolve => real.setImmediate(resolve)); }
  /** Fire timers in time order until `done()` holds, time `until` is reached, or nothing is left. */
  async run({ until = Infinity, done = () => false } = {}) {
    for (;;) {
      await this.drain();
      if (done()) { return; }
      let next;
      for (const tm of this.timers.values()) {
        if (!next || tm.at < next.at || (tm.at === next.at && tm.id < next.id)) { next = tm; }
      }
      if (!next || next.at > until) {
        if (until !== Infinity) { this.t = Math.max(this.t, until); }
        return;
      }
      this.timers.delete(next.id);
      this.t = Math.max(this.t, next.at);
      next.fn(...next.args);
    }
  }
}

// ── SecretStorage / globalState as VS Code implements them ───────────────────
// Each window reads and writes its own in-memory copy. A write reaches the
// main process after a flush delay (100 ms in VS Code); the main process then
// sends the value IT holds at that moment to every window after a debounce
// (another 100 ms), where it replaces whatever that window holds. So two
// windows can briefly disagree, and both end up with the value flushed last.
// (Checked against VS Code 1.149: Storage.acceptExternal and
// StorageDatabaseChannel.serializeStorageChangeEvents.) With both delays 0
// this is one shared map.
class SharedStore {
  constructor(world) { this.world = world; this.main = new Map(); this.views = new Set(); }
  view() {
    const store = this;
    const { clock } = this.world;
    const put = (m, k, val) => { if (val === undefined) { m.delete(k); } else { m.set(k, val); } };
    const v = {
      cache: new Map(this.main), flushAt: 0,
      get: k => v.cache.get(k),
      set(k, val) {
        put(v.cache, k, val);
        const broadcast = () => { for (const o of store.views) { put(o.cache, k, store.main.get(k)); } };
        const flush = () => {
          put(store.main, k, val);
          const d = store.world.delays.broadcast();
          if (d <= 0) { broadcast(); } else { clock.setTimeout(broadcast, d); }
        };
        const d = store.world.delays.flush();
        if (d <= 0 && v.flushAt <= clock.t) { flush(); return; }
        v.flushAt = Math.max(v.flushAt, clock.t + d);   // one window's writes reach the main process in order
        clock.setTimeout(flush, v.flushAt - clock.t);
      },
    };
    this.views.add(v);
    return v;
  }
}

// ── fake license service ─────────────────────────────────────────────────────
function makeServer(world) {
  const server = {
    keys: new Map(), calls: [], seq: 0,
    mode: 'up',            // up | down | hang | lost-response (one request) | http503 | garbage | no-boolean
    legacy: 'down',        // down | no | yes   (the Lemon Squeezy host)
    idempotent: false,     // true: activate returns the existing instance of the same instance_name
    addKey(key, limit = 5) { server.keys.set(key, { limit, instances: [], names: new Map(), disabled: false, peak: 0 }); },
    slots: key => server.keys.get(key).instances.length,
    count: (what) => server.calls.filter(c => `${c.host}:${c.op}` === what).length,
  };
  const meta = { product_id: 926714 };
  function handle(op, body) {
    const rec = server.keys.get(String(body.license_key || '').toUpperCase());
    if (op === 'activate') {
      if (!rec) { return [404, { activated: false, error: 'license_key not found.' }]; }
      if (rec.disabled) { return [400, { activated: false, error: 'This license key has been disabled.', meta }]; }
      if (server.idempotent && rec.names.has(body.instance_name) && rec.instances.includes(rec.names.get(body.instance_name))) {
        return [200, { activated: true, error: null, instance: { id: rec.names.get(body.instance_name) }, meta }];
      }
      if (rec.instances.length >= rec.limit) { return [400, { activated: false, error: 'This license key has reached the activation limit.', meta }]; }
      const id = `inst-${++server.seq}`;
      rec.instances.push(id);
      rec.names.set(body.instance_name, id);
      rec.peak = Math.max(rec.peak, rec.instances.length);
      return [200, { activated: true, error: null, instance: { id }, meta }];
    }
    if (op === 'validate') {
      if (!rec) { return [404, { valid: false, error: 'license_key not found.' }]; }
      if (rec.disabled) { return [400, { valid: false, error: 'This license key has been disabled.', meta }]; }
      if (!rec.instances.includes(body.instance_id)) { return [400, { valid: false, error: 'The instance_id was not found for this license key.', meta }]; }
      return [200, { valid: true, error: null, meta }];
    }
    if (!rec || !rec.instances.includes(body.instance_id)) { return [400, { deactivated: false, error: 'The instance_id was not found for this license key.' }]; }
    rec.instances = rec.instances.filter(i => i !== body.instance_id);
    return [200, { deactivated: true, error: null, meta }];
  }
  server.request = function (opts, cb) {
    const h = {};
    let buf = '';
    let timeoutMs = 0;
    let onTimeout;
    const fail = (code) => { if (h.error) { h.error(Object.assign(new Error(code), { code })); } };
    const reply = (status, text) => {
      const rh = {};
      const res = { statusCode: status, on(ev, f) { rh[ev] = f; return res; } };
      cb(res);
      if (rh.data) { rh.data(Buffer.from(text)); }
      if (rh.end) { rh.end(); }
    };
    const req = {
      on(ev, f) { h[ev] = f; return req; },
      setTimeout(ms, f) { timeoutMs = ms; onTimeout = f; },
      write(s) { buf += s; },
      destroy() {},
      end() {
        const op = opts.path.split('/').pop();
        const body = JSON.parse(buf);
        const { clock } = world;
        if (opts.hostname === 'api.lemonsqueezy.com') {
          server.calls.push({ host: 'LS', op, body, t: clock.t });
          clock.setTimeout(() => {
            if (server.legacy === 'down') { fail('ENOTFOUND'); return; }
            const flag = { activate: 'activated', validate: 'valid', deactivate: 'deactivated' }[op];
            const yes = server.legacy === 'yes';
            reply(yes ? 200 : 404, JSON.stringify({ [flag]: yes, error: yes ? null : 'license_key not found.', instance: yes ? { id: 'ls-inst' } : null, meta: yes ? meta : null }));
          }, 5);
          return;
        }
        assert.equal(opts.hostname, 'sendtoai-refund-hook.oxainz.workers.dev', 'no request may leave for another host');
        server.calls.push({ host: 'own', op, body, t: clock.t });
        const mode = server.mode;
        if (mode === 'lost-response') { server.mode = 'up'; }
        clock.setTimeout(() => {
          if (mode === 'down') { fail('ECONNREFUSED'); return; }
          if (mode === 'hang') { clock.setTimeout(() => onTimeout && onTimeout(), timeoutMs); return; }
          if (mode === 'lost-response') { handle(op, body); clock.setTimeout(() => onTimeout && onTimeout(), timeoutMs); return; }
          if (mode === 'http503') { reply(503, JSON.stringify({ error: 'License service temporarily unavailable.' })); return; }
          if (mode === 'garbage') { reply(200, '<html>gateway</html>'); return; }
          if (mode === 'no-boolean') { reply(404, JSON.stringify({ message: 'Not Found' })); return; }
          const [status, json] = handle(op, body);
          reply(status, JSON.stringify(json));
        }, world.delays.latency());
      },
    };
    return req;
  };
  return server;
}

// ── one machine: settings + storage + windows ────────────────────────────────
function makeWorld(seed, delays = {}) {
  const world = { clock: new Clock(), rng: mulberry32(seed), settings: {}, windows: [] };
  world.delays = { flush: () => 0, broadcast: () => 0, latency: () => 5, settings: () => 0, ...delays };
  world.secrets = new SharedStore(world);
  world.globalState = new SharedStore(world);
  world.server = makeServer(world);

  world.open = (name = `w${world.windows.length + 1}`) => {
    const cmds = new Map();
    const win = { name, cfgListeners: [], msgs: [], accept: new Set(), input: undefined, cmds };
    const say = kind => (text, ...rest) => {
      win.msgs.push(`[${kind}] ${text}`);
      const pick = rest.filter(x => typeof x === 'string').find(o => win.accept.has(o));
      return Promise.resolve(pick);
    };
    class Uri {
      constructor(p) { this.fsPath = p; this.path = p; this.scheme = 'file'; this.query = ''; }
      static parse(p) { return new Uri(p); }
      static file(p) { return new Uri(p); }
      static joinPath(b, ...x) { return new Uri([b.fsPath, ...x].join('/')); }
      toString() { return this.fsPath; }
    }
    class EventEmitter { constructor() { this.event = () => ({ dispose() {} }); } fire() {} dispose() {} }
    const disp = { dispose() {} };
    const vscode = {
      Uri, EventEmitter, FileType: { File: 1, Directory: 2, SymbolicLink: 64 }, ConfigurationTarget: { Global: 1 },
      ProgressLocation: { Notification: 15 }, DiagnosticSeverity: { Error: 0, Warning: 1 }, EndOfLine: { LF: 1, CRLF: 2 },
      Position: class {}, Range: class {}, WorkspaceEdit: class {}, TabInputText: class {},
      window: {
        registerWebviewViewProvider: () => disp,
        registerUriHandler: (handler) => { win.uriHandler = handler; return disp; },
        showInformationMessage: say('info'), showWarningMessage: say('warn'), showErrorMessage: say('error'),
        setStatusBarMessage: () => disp, onDidChangeActiveTextEditor: () => disp, tabGroups: { all: [] },
        showInputBox: async () => win.input,
      },
      workspace: {
        workspaceFolders: undefined, textDocuments: [], isTrusted: true,
        getConfiguration: () => ({
          get: k => world.settings['sendtoai.' + k],
          update: async (k, v) => world.setSetting('sendtoai.' + k, v),
        }),
        onDidChangeConfiguration: (l) => { win.cfgListeners.push(l); return disp; },
        onDidChangeWorkspaceFolders: () => disp, registerTextDocumentContentProvider: () => disp,
      },
      commands: {
        registerCommand: (id, f) => { cmds.set(id, f); return disp; },
        executeCommand: (id, ...a) => Promise.resolve(cmds.has(id) ? cmds.get(id)(...a) : undefined),
      },
      env: { openExternal: async () => true, clipboard: { readText: async () => '', writeText: async () => {} } },
      languages: { getDiagnostics: () => [] }, extensions: { getExtension: () => undefined },
    };
    const secrets = world.secrets.view();
    const globalState = world.globalState.view();
    win.secrets = secrets;
    win.context = {
      extensionUri: new Uri('/ext'), subscriptions: [], extension: { packageJSON: { version: '0.0.0-test' } },
      secrets: {
        get: async k => secrets.get(k),
        store: async (k, v) => { if (world.keychainBroken) { throw new Error('keychain unavailable'); } secrets.set(k, v); },
        delete: async k => { secrets.set(k, undefined); },
      },
      globalState: { get: k => globalState.get(k), update: async (k, v) => { globalState.set(k, v); } },
    };
    // A fresh copy of the extension per window: module-level state (the Pro
    // flag, the in-flight activation) belongs to one extension host.
    for (const k of Object.keys(require.cache)) { if (k.startsWith(OUT)) { delete require.cache[k]; } }
    const origLoad = Module._load;
    Module._load = function (request, ...rest) { return request === 'vscode' ? vscode : origLoad.call(this, request, ...rest); };
    try { win.api = require(OUT + 'extension.js').activate(win.context); } finally { Module._load = origLoad; }
    win.isPro = () => win.api._test.isPro();
    win.views = [secrets, globalState];
    world.windows.push(win);
    return win;
  };

  /** settings.json is one file per machine: every open window hears a change. */
  world.setSetting = (name, value) => {
    if (value === undefined) { delete world.settings[name]; } else { world.settings[name] = value; }
    for (const w of world.windows) {
      const fire = () => { for (const l of w.cfgListeners) { void l({ affectsConfiguration: s => s === name }); } };
      const d = world.delays.settings();
      if (d <= 0) { fire(); } else { world.clock.setTimeout(fire, d); }
    }
  };

  /** Close every window (VS Code quits). Call only when nothing is in flight. */
  world.closeAll = () => {
    for (const w of world.windows) {
      for (const d of w.context.subscriptions) { d.dispose(); }
      world.secrets.views.delete(w.views[0]);
      world.globalState.views.delete(w.views[1]);
    }
    world.windows = [];
  };

  /** Advance virtual time until the promise settles; returns its value. */
  world.wait = async (promise) => {
    let settled = false;
    const p = Promise.resolve(promise).finally(() => { settled = true; });
    p.catch(() => {});
    await world.clock.run({ done: () => settled });
    assert.ok(settled, 'the operation never finished (nothing left on the clock)');
    return p;
  };
  world.cmd = (win, id, ...args) => world.wait(win.cmds.get(id)(...args));
  world.advance = (ms) => world.clock.run({ until: world.clock.t + ms });
  world.idle = () => world.clock.run();

  world.remembered = () => {
    const raw = world.secrets.main.get(ACTIVATION);
    return raw ? JSON.parse(raw) : undefined;
  };
  return world;
}

/** Run one scenario in its own world, on the virtual clock, with seeded randomness. */
async function inWorld(seed, delays, fn) {
  if (typeof delays === 'function') { fn = delays; delays = {}; }
  const world = makeWorld(seed, delays);
  globalThis.setTimeout = (fn2, ms, ...a) => world.clock.setTimeout(fn2, ms, ...a);
  globalThis.clearTimeout = (id) => world.clock.clearTimeout(id);
  Date.now = () => T0 + world.clock.t;
  Math.random = world.rng;
  https.request = world.server.request;
  try {
    return await fn(world);
  } finally {
    world.closeAll();
    globalThis.setTimeout = real.setTimeout;
    globalThis.clearTimeout = real.clearTimeout;
    Date.now = real.now;
    Math.random = real.random;
    https.request = real.request;
  }
}

/** A machine with KEY entered and activated in one window, then VS Code closed. */
async function activatedMachine(world) {
  world.server.addKey(KEY);
  const w = world.open();
  await world.idle();
  await world.cmd(w, 'sendtoai.enterLicenseKey', KEY);
  await world.idle();
  assert.equal(world.server.slots(KEY), 1);
  assert.equal(w.isPro(), true);
  world.closeAll();
  world.server.calls.length = 0;
}

/** What 3.18.0 and older stored: no record of which key the instance belongs to. */
function makeLegacy(world) {
  const { instanceId, activatedAt } = world.remembered();
  world.secrets.main.set(ACTIVATION, JSON.stringify({ instanceId, activatedAt }));
}

function assertOneSlotNoOrphan(world, key, why) {
  const rec = world.server.keys.get(key);
  const kept = world.remembered();
  assert.equal(rec.instances.length, 1, `${why}: slots in use ${JSON.stringify(rec.instances)}`);
  assert.equal(kept && kept.instanceId, rec.instances[0], `${why}: the one slot must be the instance this machine remembers`);
  for (const w of world.windows) {
    const seen = JSON.parse(w.secrets.get(ACTIVATION) || 'null');
    assert.equal(seen && seen.instanceId, rec.instances[0], `${why}: window ${w.name} must see the same activation`);
  }
}

// ── baseline ─────────────────────────────────────────────────────────────────

test('baseline: one window, online, Enter License Key takes one slot with one activate call', async () => {
  await inWorld(1, async (world) => {
    world.server.addKey(KEY);
    const w = world.open();
    await world.idle();
    await world.cmd(w, 'sendtoai.enterLicenseKey', ` ${KEY.toLowerCase()}\n`);
    await world.idle();
    assert.deepEqual(w.msgs, ['[info] 🎉 License activated! Pro features are on.']);
    assert.equal(w.isPro(), true);
    assert.equal(world.settings[SETTING], KEY);
    assert.equal(world.server.count('own:activate'), 1);
    assert.equal(world.server.count('LS:activate'), 0);
    assertOneSlotNoOrphan(world, KEY, 'baseline');
  });
});

// ── S1 ───────────────────────────────────────────────────────────────────────

for (const legacy of [false, true]) {
  test(`S1: setting blank + activation stored${legacy ? ' (3.18.0 format)' : ''}: re-entering the key saves it, Pro survives a restart`, async () => {
    await inWorld(2, async (world) => {
      await activatedMachine(world);
      if (legacy) { makeLegacy(world); }
      delete world.settings[SETTING];   // key deleted from settings.json / other profile / remote window

      const w = world.open();
      await world.idle();
      assert.equal(w.isPro(), false);
      await world.cmd(w, 'sendtoai.enterLicenseKey', KEY);
      await world.idle();
      assert.deepEqual(w.msgs, ['[info] 🎉 License verified! PRO features enabled.']);
      assert.equal(w.isPro(), true);
      assert.equal(world.settings[SETTING], KEY, 'the verified key must be written to the setting');
      assert.equal(world.server.count('own:activate'), 0, 'the stored activation is validated, no new slot');
      assert.equal(world.remembered().key, KEY);
      assertOneSlotNoOrphan(world, KEY, 'S1');

      world.closeAll();
      world.server.mode = 'down';       // even offline: the verdict is cached
      const again = world.open('after-restart');
      await world.idle();
      assert.equal(again.isPro(), true, 'Pro must still be on after a restart');
    });
  });
}

// ── S2 ───────────────────────────────────────────────────────────────────────

test('S2: key entered offline, then three windows start online: one activate call, one slot, no orphan', async () => {
  await inWorld(3, async (world) => {
    world.server.addKey(KEY);
    world.server.mode = 'down';
    const first = world.open();
    await world.idle();
    await world.cmd(first, 'sendtoai.enterLicenseKey', KEY);
    await world.idle();
    assert.deepEqual(first.msgs, ['[warn] SendToAI: Could not reach the activation server. Your key is saved; Pro switches on the next time VS Code starts with a connection (or run this command again once you are online).']);
    assert.equal(world.settings[SETTING], KEY);
    assert.equal(world.server.slots(KEY), 0);
    assert.equal(world.server.count('own:activate'), 1, 'one user action, one attempt');

    world.closeAll();
    world.server.mode = 'up';
    world.server.calls.length = 0;
    const ws = [world.open('A'), world.open('B'), world.open('C')];
    await world.idle();
    assert.equal(world.server.count('own:activate'), 1, 'three windows, one activate call');
    assert.equal(world.server.keys.get(KEY).peak, 1, 'never more than one slot');
    assertOneSlotNoOrphan(world, KEY, 'S2');
    assert.deepEqual(ws.map(w => w.isPro()), [true, true, true]);
    assert.deepEqual(ws.flatMap(w => w.msgs), [], 'automatic activation is silent');
  });
});

// ── S3 ───────────────────────────────────────────────────────────────────────

test('S3: three windows open, key pasted into the Settings UI: one activate call, one slot, no orphan', async () => {
  await inWorld(4, async (world) => {
    world.server.addKey(KEY);
    const ws = [world.open('A'), world.open('B'), world.open('C')];
    await world.idle();
    world.setSetting(SETTING, KEY);
    await world.idle();
    assert.equal(world.server.count('own:activate'), 1, 'three windows, one activate call');
    assert.equal(world.server.keys.get(KEY).peak, 1, 'never more than one slot');
    assertOneSlotNoOrphan(world, KEY, 'S3');
    assert.deepEqual(ws.map(w => w.isPro()), [true, true, true]);
  });
});

test('S3 with the command: Enter License Key in one of three windows activates once; the other windows validate', async () => {
  await inWorld(5, async (world) => {
    world.server.addKey(KEY);
    const ws = [world.open('A'), world.open('B'), world.open('C')];
    await world.idle();
    await world.cmd(ws[0], 'sendtoai.enterLicenseKey', KEY);
    await world.idle();
    assert.equal(world.server.count('own:activate'), 1);
    assert.equal(world.server.count('own:validate'), 2, 'windows B and C check the activation A stored; A asks nothing twice');
    assert.equal(world.remembered().key, KEY, 'the activation records which key it belongs to');
    assertOneSlotNoOrphan(world, KEY, 'S3 command');
    assert.deepEqual(ws.map(w => w.isPro()), [true, true, true]);
  });
});

// ── S4 ───────────────────────────────────────────────────────────────────────

test('S4: the activation reply is lost: one activate call per user action, in one window and in three', async () => {
  for (const windows of [1, 3]) {
    await inWorld(6, async (world) => {
      world.server.addKey(KEY);
      world.server.mode = 'lost-response';
      const ws = Array.from({ length: windows }, () => world.open());
      await world.idle();
      await world.cmd(ws[0], 'sendtoai.enterLicenseKey', KEY);
      await world.advance(45_000);      // the settings change reaches every window; nothing may retry
      assert.equal(world.server.count('own:activate'), 1, `${windows} window(s): the timed-out activation must not be repeated`);
      assert.equal(world.server.count('LS:activate'), 1, 'the legacy host is asked once, as before');
      assert.equal(world.server.slots(KEY), 1, 'the server took one slot (its id never reached us), not three');
      assert.deepEqual(ws[0].msgs, ['[warn] SendToAI: Could not reach the activation server. Your key is saved; Pro switches on the next time VS Code starts with a connection (or run this command again once you are online).']);
      assert.equal(world.settings[SETTING], KEY);
      assert.deepEqual(ws.map(w => w.isPro()), ws.map(() => false), 'no verdict, no Pro');
    });
  }
});

test('S4: every attempt sends the same instance_name, so a server that de-duplicates by name returns the lost instance', async () => {
  await inWorld(7, async (world) => {
    world.server.addKey(KEY);
    world.server.idempotent = true;
    world.server.mode = 'lost-response';
    const w = world.open();
    const other = world.open();
    await world.idle();
    await world.cmd(w, 'sendtoai.enterLicenseKey', KEY);
    await world.advance(5_000);
    assert.equal(world.server.slots(KEY), 1);
    assert.equal(world.remembered(), undefined, 'the instance id was lost with the reply');

    await world.cmd(other, 'sendtoai.enterLicenseKey', KEY);   // the user tries again, in another window
    await world.idle();
    const names = world.server.calls.filter(c => c.host === 'own' && c.op === 'activate').map(c => c.body.instance_name);
    assert.equal(names.length, 2, 'two user actions, two calls');
    assert.equal(names[0], names[1], 'same machine, same instance_name');
    assert.match(names[0], /^[A-Za-z0-9-]+-[0-9a-f]{8}$/);
    assertOneSlotNoOrphan(world, KEY, 'S4 retry against an idempotent server');
    assert.equal(other.isPro(), true);
  });
});

test('S4: after a timed-out attempt, open windows stay quiet for a minute; a restart tries once more', async () => {
  await inWorld(8, async (world) => {
    world.server.addKey(KEY);
    world.settings[SETTING] = KEY;       // key saved earlier, never activated
    world.server.mode = 'hang';
    const ws = [world.open('A'), world.open('B'), world.open('C')];
    await world.idle();
    assert.equal(world.server.count('own:activate'), 1, 'three windows start against a hanging server: one attempt');
    assert.deepEqual(ws.map(w => w.isPro()), [false, false, false]);

    // Touching the setting inside the minute does not start another attempt.
    world.setSetting(SETTING, KEY);
    await world.advance(20_000);
    assert.equal(world.server.count('own:activate'), 1);

    // VS Code is restarted (the message promised: Pro switches on at the next start).
    world.closeAll();
    world.server.mode = 'up';
    const again = [world.open('A2'), world.open('B2')];
    await world.idle();
    assert.equal(world.server.count('own:activate'), 2, 'the restart makes exactly one new attempt');
    assertOneSlotNoOrphan(world, KEY, 'restart after a timeout');
    assert.deepEqual(again.map(w => w.isPro()), [true, true]);
  });
});

// ── L12 ──────────────────────────────────────────────────────────────────────

for (const legacy of [false, true]) {
  test(`L12: Deactivate works with a blank setting and a stored activation${legacy ? ' (3.18.0 format: key recovered from the signed cache)' : ''}`, async () => {
    await inWorld(9, async (world) => {
      await activatedMachine(world);
      if (legacy) { makeLegacy(world); }
      delete world.settings[SETTING];
      const w = world.open();
      w.accept.add('Deactivate');
      await world.idle();
      await world.cmd(w, 'sendtoai.deactivateLicense');
      await world.idle();
      assert.deepEqual(w.msgs, [
        '[warn] Deactivate SendToAI Pro on this machine? This frees up one of your activation slots.',
        '[info] SendToAI: License deactivated on this machine. You can now activate it elsewhere. To use Pro here again, enter the key from your purchase e-mail.',
      ]);
      assert.equal(world.server.slots(KEY), 0, 'the slot is free again');
      assert.equal(world.remembered(), undefined);
      assert.equal(world.globalState.main.get(CACHE), undefined);
    });
  });
}

test('L12: blank setting, stored activation, key not recoverable: says so, removes it locally only on request', async () => {
  await inWorld(10, async (world) => {
    await activatedMachine(world);
    makeLegacy(world);
    const { instanceId } = world.remembered();
    delete world.settings[SETTING];
    world.globalState.main.delete(CACHE);     // e.g. another VS Code profile: no cached verdict there

    const w = world.open();
    await world.idle();
    await world.cmd(w, 'sendtoai.deactivateLicense');     // modal dismissed
    assert.equal(w.msgs.length, 1);
    assert.match(w.msgs[0], /^\[warn\] SendToAI: This machine holds a Pro activation, but its license key is no longer in the settings, so the activation slot cannot be released from here\./);
    assert.equal(world.remembered().instanceId, instanceId, 'dismissing the dialog changes nothing');

    w.msgs.length = 0;
    w.accept.add('Remove From This Machine Only');
    await world.cmd(w, 'sendtoai.deactivateLicense');
    await world.idle();
    assert.equal(w.msgs[1], `[warn] SendToAI: The activation was removed from this machine only. The license server was not contacted, so the activation slot is still in use. To have it freed, e-mail support@sendtoai.dev and quote instance ${instanceId}.`);
    assert.equal(world.remembered(), undefined);
    assert.equal(world.server.calls.length, 0, 'no request can be made without the key');
    assert.equal(world.server.slots(KEY), 1, 'and the test agrees with the message: the slot is still taken');
  });
});

test('L12: the server no longer knows the instance: Deactivate clears the stale activation instead of failing forever', async () => {
  await inWorld(11, async (world) => {
    await activatedMachine(world);
    world.server.keys.get(KEY).instances = [];     // released elsewhere (support, another tool)
    const w = world.open();
    w.accept.add('Deactivate');
    await world.idle();
    assert.equal(w.isPro(), true, 'still Pro from the cached verdict');
    await world.cmd(w, 'sendtoai.deactivateLicense');
    await world.idle();
    assert.equal(w.msgs[1], '[info] SendToAI: License deactivated on this machine. The license server had no activation on record for it any more, so there was no slot left to free. To use Pro here again, enter the key from your purchase e-mail.');
    assert.equal(world.remembered(), undefined);
    assert.equal(world.settings[SETTING], undefined);
    assert.equal(w.isPro(), false);
    assert.equal(world.server.count('own:activate'), 0, 'clearing the key must not re-activate');
  });
});

test('Deactivate: offline keeps everything (the slot can still be freed later); nothing configured says so', async () => {
  await inWorld(12, async (world) => {
    await activatedMachine(world);
    const before = world.remembered();
    world.server.mode = 'down';
    const w = world.open();
    w.accept.add('Deactivate');
    await world.idle();
    await world.cmd(w, 'sendtoai.deactivateLicense');
    assert.equal(w.msgs[1], '[error] SendToAI: Could not reach server. Try again when online.');
    assert.deepEqual(world.remembered(), before);
    assert.equal(world.settings[SETTING], KEY);
    assert.equal(w.isPro(), true);
  });
  await inWorld(13, async (world) => {
    const w = world.open();
    await world.idle();
    await world.cmd(w, 'sendtoai.deactivateLicense');
    assert.deepEqual(w.msgs, ['[info] SendToAI: No Pro license configured on this machine.']);
  });
});

// ── activation link (L5) ─────────────────────────────────────────────────────

test('activation link: the dialog says when it will REPLACE a different key; nothing happens without OK', async () => {
  await inWorld(14, async (world) => {
    await activatedMachine(world);
    world.server.addKey(KEY2);
    const w = world.open();
    await world.idle();
    const link = (key) => world.wait(w.uriHandler.handleUri({ path: '/activate', query: 'key=' + key }));

    await link(KEY2.toLowerCase());      // dismissed
    await world.idle();
    assert.deepEqual(w.msgs, [
      '[info] Activate Send to AI Pro on this machine with key ZZZZ9999…? This REPLACES the license key currently set up on this machine (ABCD1234…): that key is removed here and its activation is released.',
    ]);
    assert.equal(world.server.calls.length, 0, 'a link alone must not contact the license server');
    assert.equal(world.settings[SETTING], KEY);
    assert.equal(world.server.slots(KEY2), 0);

    w.msgs.length = 0;
    await link(KEY);                     // the key already in use: nothing to warn about
    assert.deepEqual(w.msgs, ['[info] Activate Send to AI Pro on this machine with key ABCD1234…?']);

    w.msgs.length = 0;
    w.accept.add('Activate');
    await link(KEY2);
    await world.idle();
    assert.match(w.msgs[0], /REPLACES the license key currently set up on this machine \(ABCD1234…\)/);
    assert.equal(w.msgs[1], '[info] 🎉 License activated! Pro features are on.');
    assert.equal(world.settings[SETTING], KEY2);
    assert.equal(world.server.slots(KEY), 0, 'the replaced key gets its slot back');
    assertOneSlotNoOrphan(world, KEY2, 'link');
  });
  await inWorld(15, async (world) => {
    world.server.addKey(KEY);
    const w = world.open();
    await world.idle();
    await world.wait(w.uriHandler.handleUri({ path: '/activate', query: 'key=' + KEY }));
    assert.deepEqual(w.msgs, ['[info] Activate Send to AI Pro on this machine with key ABCD1234…?'], 'no key on the machine: plain question');
    assert.equal(world.server.calls.length, 0);
  });
});

// ── guarantees that must survive ─────────────────────────────────────────────

test('a different key releases the old instance only AFTER the new activation succeeded', async () => {
  await inWorld(16, async (world) => {
    await activatedMachine(world);
    world.server.addKey(KEY2, 0);        // no slot left on the new key
    const w = world.open();
    await world.idle();
    await world.cmd(w, 'sendtoai.enterLicenseKey', KEY2);
    await world.idle();
    assert.match(w.msgs[0], /^\[error\] SendToAI: This license has reached its activation limit\./);
    assert.equal(world.server.count('own:deactivate'), 0, 'the working key must not be released');
    assertOneSlotNoOrphan(world, KEY, 'refused replacement');
    assert.equal(world.settings[SETTING], KEY);
    assert.equal(w.isPro(), true, 'the old key keeps working');

    // Once the new key has room, it replaces the old one and frees its slot.
    world.server.keys.get(KEY2).limit = 5;
    w.msgs.length = 0;
    world.server.calls.length = 0;
    await world.cmd(w, 'sendtoai.enterLicenseKey', KEY2);
    await world.idle();
    assert.deepEqual(w.msgs, ['[info] 🎉 License activated! Pro features are on.']);
    const order = world.server.calls.filter(c => c.host === 'own' && c.op !== 'validate').map(c => `${c.op}:${c.body.license_key}`);
    assert.deepEqual(order, [`activate:${KEY2}`, `deactivate:${KEY}`]);
    assert.equal(world.server.slots(KEY), 0);
    assertOneSlotNoOrphan(world, KEY2, 'replacement');
    assert.equal(w.isPro(), true);
  });
});

test('no verdict (offline, timeout, 5xx, non-JSON, JSON without the boolean) never switches Pro off', async () => {
  for (const mode of ['down', 'hang', 'http503', 'garbage', 'no-boolean']) {
    await inWorld(17, async (world) => {
      await activatedMachine(world);
      await world.advance(25 * 3600_000);        // the cached verdict is older than a day
      world.server.mode = mode;
      const w = world.open();
      await world.idle();
      assert.equal(w.isPro(), true, `${mode}: a key this machine verified keeps Pro`);
      world.setSetting(SETTING, KEY);                  // a forced re-check
      await world.idle();
      assert.equal(w.isPro(), true, `${mode}: also on a forced re-check`);
      assert.equal(world.server.count('own:activate'), 0);
      assertOneSlotNoOrphan(world, KEY, mode);
    });
  }
});

test('the legacy host is trusted for a yes only; a refunded key is switched off by our own host', async () => {
  await inWorld(18, async (world) => {
    await activatedMachine(world);
    await world.advance(25 * 3600_000);
    world.server.mode = 'down';
    world.server.legacy = 'no';            // Lemon Squeezy: "license_key not found."
    const w = world.open();
    await world.idle();
    assert.equal(w.isPro(), true, 'a legacy "no" is not a verdict');

    world.closeAll();
    world.server.legacy = 'yes';
    const w2 = world.open();
    await world.idle();
    assert.equal(w2.isPro(), true);

    world.closeAll();
    await world.advance(25 * 3600_000);
    world.server.mode = 'up';
    world.server.keys.get(KEY).disabled = true;
    const w3 = world.open();
    await world.idle();
    assert.equal(w3.isPro(), false, 'our own host says disabled: Pro goes off');
  });
});

test('Pro needs a server verdict: a key in the settings, a tampered cache or a future-dated cache do not unlock it', async () => {
  await inWorld(19, async (world) => {
    world.server.addKey(KEY);
    world.server.mode = 'down';
    world.settings[SETTING] = KEY;
    world.globalState.main.set(CACHE, { key: KEY, valid: true, checkedAt: T0, lastValidAt: T0, sig: 'f'.repeat(64) });
    const w = world.open();
    await world.idle();
    assert.equal(w.isPro(), false, 'unsigned / mis-signed cache is ignored');
    assert.equal(world.server.slots(KEY), 0);
  });
  await inWorld(20, async (world) => {
    await activatedMachine(world);
    const cache = world.globalState.main.get(CACHE);
    assert.equal(cache.valid, true);
    world.server.mode = 'down';
    // The clock is rolled back by a day: the cache is now stamped in the future.
    const now = Date.now;
    Date.now = () => now() - 24 * 3600_000;
    try {
      const w = world.open();
      await world.idle();
      assert.equal(w.isPro(), false, 'a cache dated more than 60 s in the future is not trusted');
    } finally { Date.now = now; }
  });
});

test('secret storage not writable: the slot just taken is released again and the user is told', async () => {
  await inWorld(21, async (world) => {
    world.server.addKey(KEY);
    world.keychainBroken = true;
    const w = world.open();
    await world.idle();
    await world.cmd(w, 'sendtoai.enterLicenseKey', KEY);
    await world.idle();
    assert.equal(w.msgs[0], '[error] SendToAI: VS Code could not store the activation (secret storage unavailable). Pro stays off on this machine until it works.');
    assert.equal(world.server.count('own:activate'), 1);
    assert.equal(world.server.slots(KEY), 0, 'no slot may stay behind without an activation to show for it');
    assert.equal(w.isPro(), false);
  });
});

test('a window that crashed while activating blocks the others for 30 s at most', async () => {
  await inWorld(22, async (world) => {
    world.server.addKey(KEY);
    world.settings[SETTING] = KEY;
    world.secrets.main.set('sendtoai.activationClaim', JSON.stringify({ owner: 'window-that-crashed', at: T0, phase: 'active', k: 'x' }));
    const ws = [world.open('A'), world.open('B')];
    await world.advance(29_000);
    assert.equal(world.server.count('own:activate'), 0, 'the claim of the other window is respected while it can be alive');
    await world.advance(6_000);
    assert.equal(world.server.count('own:activate'), 1, 'and dropped once it cannot be');
    await world.idle();
    assertOneSlotNoOrphan(world, KEY, 'after a crashed window');
    assert.deepEqual(ws.map(w => w.isPro()), [true, true]);
  });
});

test('the stored instance is gone on the server: three windows re-activate once, not three times', async () => {
  await inWorld(23, async (world) => {
    await activatedMachine(world);
    world.server.keys.get(KEY).instances = [];
    await world.advance(25 * 3600_000);      // the daily check is due
    const ws = [world.open('A'), world.open('B'), world.open('C')];
    await world.idle();
    assert.equal(world.server.count('own:activate'), 1);
    assertOneSlotNoOrphan(world, KEY, 'instance gone');
    assert.deepEqual(ws.map(w => w.isPro()), [true, true, true]);
  });
});

test('a refused activation (limit reached) takes no slot and does not pause later attempts', async () => {
  await inWorld(24, async (world) => {
    world.server.addKey(KEY, 0);
    const ws = [world.open('A'), world.open('B')];
    await world.idle();
    await world.cmd(ws[0], 'sendtoai.enterLicenseKey', KEY);
    await world.idle();
    assert.match(ws[0].msgs[0], /^\[error\] SendToAI: This license has reached its activation limit\./);
    assert.equal(world.settings[SETTING], undefined, 'a refused key is not saved');
    assert.equal(world.server.slots(KEY), 0);

    world.server.keys.get(KEY).limit = 5;    // a slot was freed on another machine
    world.setSetting(SETTING, KEY);          // and the key is pasted into Settings right away
    await world.idle();
    assertOneSlotNoOrphan(world, KEY, 'after the limit was lifted');
    assert.deepEqual(ws.map(w => w.isPro()), [true, true]);
  });
});

// ── randomized interleavings ─────────────────────────────────────────────────
// S2: 2-4 windows start with the key saved and no activation.
// S3: 2-4 windows are open and the key is pasted into Settings.
// gone: 2-4 windows start and the stored instance no longer exists on the server.
// command: as S2, and the user runs Enter License Key in one window meanwhile.

const RUNS = Number(process.env.LICENSE_TEST_RUNS) || 250;   // LICENSE_TEST_RUNS=5000 for a longer soak

/** S2 (windows start with the key saved) or S3 (key pasted into Settings) under random timing. */
async function interleaving(scenario, seed, slow) {
  const pick = mulberry32(seed * 7919 + (slow ? 1 : 0));
  const between = (lo, hi) => lo + Math.floor(pick() * (hi - lo + 1));
  // In-bounds: what VS Code does (a write is flushed after 100 ms and
  // broadcast after another 100 ms), with headroom. Slow: far beyond it, so
  // the claim is regularly not seen in time and only the self-healing is left.
  const flushMax = slow ? between(200, 2500) : between(0, 150);
  const broadcastMax = slow ? between(200, 4000) : between(0, 300);
  const latencyMax = between(10, 900);
  const windows = between(2, 4);
  const delays = {
    flush: () => between(0, flushMax),
    broadcast: () => between(0, broadcastMax),
    latency: () => between(5, latencyMax),
    settings: () => between(0, 250),
  };
  return inWorld(seed, delays, async (world) => {
    const ws = [];
    if (scenario === 'gone') {
      // The machine was activated, the server has lost the instance, the daily check is due.
      await activatedMachine(world);
      world.server.keys.get(KEY).instances = [];
      world.server.keys.get(KEY).peak = 0;
      await world.advance(25 * 3600_000);
    } else {
      world.server.addKey(KEY);
    }
    if (scenario !== 'S3') {
      world.settings[SETTING] = KEY;
      for (let i = 0; i < windows; i++) {
        world.clock.setTimeout(() => ws.push(world.open(String.fromCharCode(65 + i))), between(0, 400));
      }
      if (scenario === 'command') {
        // While the windows activate on their own, the user also runs Enter License Key in one.
        world.clock.setTimeout(() => { void ws[between(0, ws.length - 1)].cmds.get('sendtoai.enterLicenseKey')(KEY); }, between(450, 4000));
      }
    } else {
      for (let i = 0; i < windows; i++) { ws.push(world.open(String.fromCharCode(65 + i))); }
      world.clock.setTimeout(() => world.setSetting(SETTING, KEY), between(0, 400));
    }
    // Watch how long more than one slot is held.
    const rec = world.server.keys.get(KEY);
    let doubleSince = -1;
    let doubleMs = 0;
    const sample = () => {
      if (rec.instances.length > 1) { if (doubleSince < 0) { doubleSince = world.clock.t; } }
      else if (doubleSince >= 0) { doubleMs = Math.max(doubleMs, world.clock.t - doubleSince); doubleSince = -1; }
    };
    const origRequest = https.request;
    https.request = (...a) => { const r = origRequest(...a); world.clock.setTimeout(sample, 0); return r; };
    const ticker = () => { sample(); if (world.clock.timers.size > 0) { world.clock.setTimeout(ticker, 50); } };
    world.clock.setTimeout(ticker, 50);

    await world.idle();
    sample();
    const kept = world.remembered();
    if (process.env.LICENSE_TEST_TRACE) {   // LICENSE_TEST_TRACE=1: what happened, in order
      for (const c of world.server.calls) { console.log(`${String(c.t).padStart(7)} ms  ${c.host}:${c.op} ${c.body.instance_id || c.body.instance_name}`); }
      for (const e of world.globalState.main.get('sendtoai.licenseLog') || []) { console.log(`${String(e.t - T0).padStart(7)} ms  ${e.event}  ${e.detail || ''}`); }
    }
    return {
      seed, windows,
      activateCalls: world.server.count('own:activate'),
      peak: rec.peak,
      slots: rec.instances.length,
      orphans: rec.instances.filter(i => !kept || i !== kept.instanceId).length,
      agree: ws.every(w => (JSON.parse(w.secrets.get(ACTIVATION) || 'null') || {}).instanceId === (kept && kept.instanceId)),
      pro: ws.every(w => w.isPro()),
      doubleMs: doubleSince >= 0 ? Infinity : doubleMs,
    };
  });
}

for (const scenario of ['S2', 'S3', 'gone', 'command']) {
  test(`${scenario} x${RUNS} random interleavings, storage as fast as VS Code's: exactly one activate call, one slot, no orphan`, async () => {
    const bad = [];
    for (let seed = 1; seed <= RUNS; seed++) {
      const r = await interleaving(scenario, seed, false);
      if (r.activateCalls !== 1 || r.peak !== 1 || r.slots !== 1 || r.orphans !== 0 || !r.agree || !r.pro) { bad.push(r); }
    }
    assert.deepEqual(bad, []);
  });

  test(`${scenario} x${RUNS} random interleavings, storage far slower than the claim allows: duplicates are released, one slot, no orphan`, async (t) => {
    const bad = [];
    let peak = 0;
    let duplicated = 0;
    let longest = 0;
    for (let seed = 1; seed <= RUNS; seed++) {
      const r = await interleaving(scenario, seed, true);
      peak = Math.max(peak, r.peak);
      if (r.peak > 1) { duplicated++; }
      longest = Math.max(longest, r.doubleMs);
      if (r.slots !== 1 || r.orphans !== 0 || !r.agree || !r.pro) { bad.push(r); }
    }
    t.diagnostic(`${scenario}, slow storage: ${duplicated}/${RUNS} runs held more than one slot for a while (at most ${peak} at once, for at most ${Math.round(longest)} ms); ${RUNS - bad.length}/${RUNS} ended with exactly 1 slot, no orphan, Pro in every window`);
    assert.deepEqual(bad, []);
  });
}
