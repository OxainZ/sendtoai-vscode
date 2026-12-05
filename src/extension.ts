import * as vscode from 'vscode';
import * as https from 'https';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import * as crypto from 'crypto';
import { SendToAIPanel, PanelRequest } from './panel';
import { buildBundle, scanProjectTree, IgnoreIndex, isSecretName, isSecretPath, isInCredentialDir, holdsCredentials } from './bundler';
import { parseReply, applySearchReplace, groupReplyEdits, looksPartial } from './reply';
import { estimateTokens } from './bundler';
import type { DemoAction } from './panel';
import { estimateCost } from './costEstimator';

const PRO_FILE_LIMIT = 50;
// Accept a SET of product ids, not one hardcoded number (2026-08-19 audit #13):
// creating a new LemonSqueezy product/variant for a price change would otherwise
// make every new buyer's key fail to activate, silently, on the day of the change.
// Add the new id here BEFORE changing pricing; keep the old one so existing
// customers keep validating forever.
const PRODUCT_IDS = new Set<number>([926714]);
const isOurProduct = (id: unknown): boolean =>
  typeof id === 'number' && PRODUCT_IDS.has(id);
const CACHE_TTL_MS        = 24 * 60 * 60 * 1000;
// A refunded or revoked key is caught at the next online check (24h). There is
// deliberately NO offline cut-off: a key this machine has verified keeps Pro
// for as long as the license server gives no answer. The server belongs to a
// payment provider that can be shut down (Lemon Squeezy stops on 2027-03-31),
// and a buyer must never lose a lifetime purchase because of that.
const SECRETS_KEY         = 'sendtoai.activation';
const CACHE_SECRET_KEY    = 'sendtoai.cacheSecret';   // HMAC key for the validity cache (SecretStorage)
const INSTANCE_UUID_KEY   = 'sendtoai.instanceUuid';  // stable per-install id (globalState, not synced)
const LICENSE_LOG_KEY     = 'sendtoai.licenseLog';
const LICENSE_LOG_MAX     = 200;
const MAX_RESPONSE_BYTES  = 256 * 1024;
// Files that execute on install / open / commit. An AI reply can be steered by
// prompt injection hidden in a bundled file, so edits to these are never
// pre-ticked in the Apply AI Reply picker.
const SENSITIVE_WRITE_RE = /(^|\/)(package\.json|\.npmrc|\.yarnrc(?:\.yml)?|Makefile|Dockerfile|pyproject\.toml|setup\.py|\.gitignore|\.sendtoaiignore|\.pre-commit-config\.yaml|\.envrc|\.env(?:\.[^/]*)?|credentials\.json|secrets?\.ya?ml)$|(^|\/)(\.husky|\.github|\.vscode|\.git|\.devcontainer|\.ssh|\.aws)\/|\.(sh|ps1|bat|cmd|csproj|pem|key)$/i;
const MAX_REPLY_CHARS = 4_000_000;   // a chat reply is never this long; a hostile clipboard might be

const LICENSE_RE = /^[A-Z0-9]{8}-[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{12}$/i;

interface LicenseCache {
  key: string;
  valid: boolean;
  checkedAt: number;
  lastValidAt: number;
  sig?: string;
}

// ── Cache signing ─────────────────────────────────────────────────────────────
// globalState is plain JSON in a user-readable SQLite file. Signing the cache
// with a secret that lives in SecretStorage (OS keychain) means a hand-edited
// "valid: true" is ignored and the key is simply re-verified online.
export function cacheSignature(secret: string, c: Omit<LicenseCache, 'sig'>): string {
  return crypto.createHmac('sha256', secret)
    .update(`${c.key}|${c.valid ? 1 : 0}|${c.checkedAt}|${c.lastValidAt}`)
    .digest('hex');
}
export function cacheIsAuthentic(secret: string, c: LicenseCache): boolean {
  if (!c.sig) { return false; }
  const expected = cacheSignature(secret, c);
  return expected.length === c.sig.length &&
    crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(c.sig));
}

async function getCacheSecret(context: vscode.ExtensionContext): Promise<string | null> {
  try {
    let s = await context.secrets.get(CACHE_SECRET_KEY);
    if (!s) {
      s = crypto.randomBytes(32).toString('hex');
      await context.secrets.store(CACHE_SECRET_KEY, s);
    }
    return s;
  } catch { return null; } // keychain unavailable: caller treats cache as absent
}

// ── Activation identity ───────────────────────────────────────────────────────
// vscode.env.machineId is derived from a MAC address: it changes with docking
// stations and VMs and differs in every WSL/SSH/Codespaces host, each change
// silently burning one of the 5 activation slots. A UUID generated once per
// install is stable, and the hostname prefix makes the instance recognisable
// in the license records ("deactivate the old laptop").
function getInstanceName(context: vscode.ExtensionContext): string {
  let uuid = context.globalState.get<string>(INSTANCE_UUID_KEY);
  if (!uuid) {
    uuid = crypto.randomUUID();
    void context.globalState.update(INSTANCE_UUID_KEY, uuid);
  }
  const host = os.hostname().replace(/[^A-Za-z0-9-]/g, '').slice(0, 24) || 'vscode';
  return `${host}-${uuid.slice(0, 8)}`;
}

// ── Activity log ──────────────────────────────────────────────────────────────
// Timestamped activation / validation history. Stripe lists "a system log
// proving the customer used your software" as the evidence that wins digital
// goods disputes; this is that log, exportable via the Show License Activity
// command.
interface LicenseLogEntry { t: number; event: string; detail?: string }
async function logLicense(context: vscode.ExtensionContext, event: string, detail?: string): Promise<void> {
  try {
    const log = context.globalState.get<LicenseLogEntry[]>(LICENSE_LOG_KEY) ?? [];
    log.push({ t: Date.now(), event, detail });
    if (log.length > LICENSE_LOG_MAX) { log.splice(0, log.length - LICENSE_LOG_MAX); }
    await context.globalState.update(LICENSE_LOG_KEY, log);
  } catch { /* never let logging break licensing */ }
}
const keyTail = (key: string) => key ? `…${key.slice(-4)}` : '(none)';

interface StoredActivation {
  instanceId: string;
  activatedAt: number;
}

// ── HTTP helper ───────────────────────────────────────────────────────────────

// Where a license is checked. The first host is our own license service: it
// holds every key ever sold (same keys, same activation ids), so licensing no
// longer depends on any payment provider staying in business. Lemon Squeezy,
// where keys were sold until 2027, is asked only when ours gives no answer.
const LICENSE_HOST = 'sendtoai-refund-hook.oxainz.workers.dev';
const LEGACY_LICENSE_HOST = 'api.lemonsqueezy.com';
// Checkout: Stripe payment link (Managed Payments). After paying, the buyer is
// sent to the license service's thank-you page, which shows the key.
const CHECKOUT_URL = 'https://buy.stripe.com/fZu6oI9CBdUI5Ja0hAbV600';

type LicenseFlag = 'valid' | 'activated' | 'deactivated';

async function lsPost(path: string, body: object, flag: LicenseFlag): Promise<any> {
  try {
    const json = await postJson(LICENSE_HOST, path, body, 6000);
    if (hasVerdict(json, flag)) { return json; }
  } catch { /* no answer from our service: try the legacy host */ }
  // The legacy host may only say YES. It does not know keys issued after the
  // move, so its "not found" must never switch Pro off; anything but a yes is
  // reported as "no verdict", which keeps whatever this machine last verified.
  const legacy = await postJson(LEGACY_LICENSE_HOST, path, body, 8000);
  if (hasVerdict(legacy, flag) && legacy[flag] === true) { return legacy; }
  throw new Error('No verdict from the license service');
}

function postJson(hostname: string, path: string, body: object, timeoutMs: number): Promise<any> {
  return new Promise((resolve, reject) => {
    const bodyStr = JSON.stringify(body);
    const req = https.request({
      hostname,
      path,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Accept': 'application/json',
        'Content-Length': Buffer.byteLength(bodyStr),
      },
    }, (res: import('http').IncomingMessage) => {
      const status = res.statusCode ?? 0;
      let data = '';
      res.on('data', (chunk: Buffer) => {
        data += chunk;
        if (data.length > MAX_RESPONSE_BYTES) { req.destroy(new Error('Response too large')); }
      });
      res.on('error', reject);
      res.on('end', () => {
        // 5xx / 429 are server-side trouble, not a verdict on the key. Surface
        // them as a network error so the caller falls back to the cached state
        // instead of caching valid:false for a day.
        if (status >= 500 || status === 429) { reject(new Error(`HTTP ${status}`)); return; }
        try { resolve(JSON.parse(data)); }
        catch { reject(new Error('Invalid JSON')); }
      });
    });
    req.on('error', reject);
    req.setTimeout(timeoutMs, () => { req.destroy(); reject(new Error('Timeout')); });
    req.write(bodyStr);
    req.end();
  });
}

// ── License API ───────────────────────────────────────────────────────────────

// Only a response that carries the license API's own boolean is a verdict on
// the key. Anything else (a 404/410 page from a retired endpoint, a gateway
// error body, a redirect notice) says nothing about the buyer and is handled
// exactly like being offline, so it can never switch Pro off.
export function hasVerdict(json: unknown, field: 'valid' | 'activated' | 'deactivated'): boolean {
  return typeof json === 'object' && json !== null &&
    typeof (json as Record<string, unknown>)[field] === 'boolean';
}

type ActivateResult =
  | { ok: true;  instanceId: string }
  | { ok: false; limitReached: boolean };

async function activateLicense(key: string, context: vscode.ExtensionContext): Promise<ActivateResult | null> {
  try {
    const instanceName = getInstanceName(context);
    const json = await lsPost('/v1/licenses/activate', { license_key: key, instance_name: instanceName }, 'activated');
    if (!hasVerdict(json, 'activated')) {
      void logLicense(context, 'activate.no-verdict', 'license server answered without a verdict');
      return null; // same as a network error
    }

    if (json.activated !== true || !isOurProduct(json.meta?.product_id)) {
      const limitReached = typeof json.error === 'string' && json.error.toLowerCase().includes('activation limit');
      void logLicense(context, limitReached ? 'activate.limit' : 'activate.rejected',
        `key ${keyTail(key)} as ${instanceName}${typeof json.error === 'string' ? ': ' + json.error : ''}`);
      return { ok: false, limitReached };
    }

    const activation: StoredActivation = { instanceId: json.instance.id, activatedAt: Date.now() };
    try {
      await context.secrets.store(SECRETS_KEY, JSON.stringify(activation));
    } catch {
      // Keychain unavailable: release the slot we just took, or every retry
      // would burn another one without anything to show for it.
      try { await lsPost('/v1/licenses/deactivate', { license_key: key, instance_id: json.instance.id }, 'deactivated'); } catch { /* best effort */ }
      void logLicense(context, 'activate.keychain-unavailable', 'activation released; VS Code secret storage is not working on this machine');
      vscode.window.showErrorMessage('SendToAI: VS Code could not store the activation (secret storage unavailable). Pro stays off on this machine until it works.');
      return { ok: false, limitReached: false };
    }
    void logLicense(context, 'activate.ok', `key ${keyTail(key)} as ${instanceName}, instance ${json.instance.id}`);
    return { ok: true, instanceId: json.instance.id };
  } catch (e) {
    void logLicense(context, 'activate.offline', e instanceof Error ? e.message : String(e));
    return null; // network error
  }
}

// Returns true=valid, false=invalid/limit, null=network error
async function checkLicenseRemote(key: string, context: vscode.ExtensionContext): Promise<boolean | null> {
  let storedStr: string | undefined;
  try { storedStr = await context.secrets.get(SECRETS_KEY); }
  catch { return null; } // keychain unavailable: treat like offline, never as "invalid"

  if (!storedStr) {
    // No stored activation — activate this machine
    const result = await activateLicense(key, context);
    if (result === null) { return null; }
    return result.ok;
  }

  try {
    const stored: StoredActivation = JSON.parse(storedStr);
    const json = await lsPost('/v1/licenses/validate', {
      license_key: key,
      instance_id: stored.instanceId,
    }, 'valid');
    if (!hasVerdict(json, 'valid')) {
      void logLicense(context, 'validate.no-verdict', 'license server answered without a verdict');
      return null; // same as a network error
    }

    if (json.valid !== true || !isOurProduct(json.meta?.product_id)) {
      // Instance no longer exists (secrets from old install, etc.) — re-activate
      if (typeof json.error === 'string' && json.error.toLowerCase().includes('instance')) {
        void logLicense(context, 'validate.instance-gone', `instance ${stored.instanceId}; re-activating`);
        await context.secrets.delete(SECRETS_KEY);
        const result = await activateLicense(key, context);
        if (result === null) { return null; }
        return result.ok;
      }
      void logLicense(context, 'validate.invalid',
        `key ${keyTail(key)}, status ${json.license_key?.status ?? '?'}${typeof json.error === 'string' ? ': ' + json.error : ''}`);
      return false;
    }
    void logLicense(context, 'validate.ok', `key ${keyTail(key)}, instance ${stored.instanceId}`);
    return true;
  } catch (e) {
    void logLicense(context, 'validate.offline', e instanceof Error ? e.message : String(e));
    return null; // network error
  }
}

let cachedProStatus = false;

// ── Workspace root ────────────────────────────────────────────────────────────
// Multi-root workspaces used to be silently reduced to the first folder. Now:
// one folder → that folder; several → the folder that owns the active editor,
// else the folder used last, else the first. Notes and presets follow the root.
let lastRoot: vscode.Uri | undefined;
function resolveRoot(): vscode.Uri | undefined {
  const folders = vscode.workspace.workspaceFolders ?? [];
  if (folders.length === 0) { lastRoot = undefined; return undefined; }
  if (folders.length === 1) { lastRoot = folders[0].uri; return lastRoot; }
  const active = vscode.window.activeTextEditor?.document.uri;
  const owner = active && active.scheme === 'file' ? vscode.workspace.getWorkspaceFolder(active)?.uri : undefined;
  const previous = lastRoot && folders.some(f => f.uri.toString() === lastRoot?.toString()) ? lastRoot : undefined;
  lastRoot = owner ?? previous ?? folders[0].uri;
  return lastRoot;
}

function getLicenseKey(): string {
  return vscode.workspace.getConfiguration('sendtoai').get<string>('licenseKey') ?? '';
}

function workspaceKey(suffix: string): string {
  const root = (resolveRoot()?.fsPath ?? 'global').replace(/\\/g, '/');
  return `sendtoai.${root}.${suffix}`;
}

async function refreshLicense(
  key: string,
  context: vscode.ExtensionContext,
  force = false,
): Promise<boolean> {
  if (!LICENSE_RE.test(key)) {
    cachedProStatus = false;
    return false;
  }

  const secret = await getCacheSecret(context);
  const raw = context.globalState.get<LicenseCache>('sendtoai.licenseCache');
  // An unsigned or mis-signed cache is treated as no cache at all: the key gets
  // re-verified online, and offline the user stays on the free tier until then.
  const cache = raw && secret && cacheIsAuthentic(secret, raw) ? raw : undefined;
  const now = Date.now();
  // A cache stamped in the future means the clock was rolled back (or the cache
  // was hand-edited). Don't trust it: re-verify now, and fail closed if offline.
  const clockRolledBack = !!cache && cache.checkedAt > now + 60_000;

  const cacheUsable = !clockRolledBack && !!cache && cache.key === key;
  if (!force && cacheUsable && (now - cache.checkedAt) < CACHE_TTL_MS) {
    cachedProStatus = cache.valid;
    return cache.valid;
  }
  // The online check can take up to 8 s. Until it answers, act on the last
  // verdict so a paying user who bundles right after startup is not shown the
  // upgrade banner (the verdict is corrected below if the server disagrees).
  if (cacheUsable) { cachedProStatus = cache.valid; }

  const remote = await checkLicenseRemote(key, context);

  if (remote === null) {
    // No verdict (offline, server down or retired): a key this machine has
    // verified keeps Pro, with no time limit and no nagging.
    if (cache && cache.key === key && cache.valid && !clockRolledBack) {
      cachedProStatus = true;
      return true;
    }
    cachedProStatus = false;
    return false;
  }

  const fresh: Omit<LicenseCache, 'sig'> = {
    key,
    valid: remote,
    checkedAt: now,
    lastValidAt: remote ? now : (cache?.lastValidAt ?? 0),
  };
  await context.globalState.update('sendtoai.licenseCache',
    { ...fresh, sig: secret ? cacheSignature(secret, fresh) : undefined } satisfies LicenseCache);

  cachedProStatus = remote;
  return remote;
}

// ── Ignore rules that could not be applied ───────────────────────────────────
// An ignore file that is unreadable, oversized or a symlink means files the
// user meant to exclude may be bundled. Say so (once per message), never skip
// it silently.
const toldIgnoreWarnings = new Set<string>();
function reportIgnoreWarnings(warnings: string[] | undefined): void {
  const fresh = (warnings ?? []).filter(w => !toldIgnoreWarnings.has(w));
  if (fresh.length === 0) { return; }
  fresh.forEach(w => toldIgnoreWarnings.add(w));
  const more = fresh.length > 3 ? ` (and ${fresh.length - 3} more)` : '';
  void vscode.window.showWarningMessage(
    `SendToAI: some ignore rules could not be applied, so files they cover may end up in a bundle. ${fresh.slice(0, 3).join(' ')}${more}`);
}

// ── Single-file copy guard ────────────────────────────────────────────────────
// "Copy File or Selection for AI" reads one file the user pointed at, with no
// directory walk. It still must not hand out a credentials file:
//   'secret'  — built-in secret rule (by name, by credentials folder, or the
//               real file behind a symlink): never copied
//   'ignored' — excluded by the user's own ignore files: copied only after an
//               explicit confirmation
export async function singleFileGuard(target: vscode.Uri): Promise<'secret' | 'ignored' | undefined> {
  if (isSecretName(path.posix.basename(target.path), false)) { return 'secret'; }
  if (target.scheme !== 'file') { return undefined; }
  if (isInCredentialDir(target.fsPath)) { return 'secret'; }
  try {
    // A link named notes.txt may point at ~/.ssh/id_rsa: judge the real file too.
    const real = await fs.promises.realpath(target.fsPath);
    if (isSecretName(path.basename(real), false) || isInCredentialDir(real)) { return 'secret'; }
  } catch { /* not on disk yet (new, unsaved): nothing to resolve */ }
  const folder = vscode.workspace.getWorkspaceFolder(target);
  if (!folder) { return undefined; }
  const rel = path.relative(folder.uri.fsPath, target.fsPath).replace(/\\/g, '/');
  const verdict = await (await IgnoreIndex.load(folder.uri)).classify(rel);
  return verdict === 'secret' || verdict === 'ignored' ? verdict : undefined;
}

/** A key as typed or pasted, in the one form everything else compares: trimmed, upper case. */
export function normalizeKey(raw: string): string {
  return String(raw ?? '').replace(/[\s​﻿]+/g, '').toUpperCase();
}

/** The license key an activation link carries, or undefined if the link is not one. */
export function activationKeyFromUri(uri: { path: string; query: string }): string | undefined {
  if (uri.path !== '/activate') { return undefined; }
  const key = (new URLSearchParams(uri.query).get('key') ?? '').trim().toUpperCase();
  return LICENSE_RE.test(key) ? key : undefined;
}

// Reply parsing lives in src/reply.ts (pure, unit-tested). Re-exported for tests.
export { extractPathToken, parseFileBlocks } from './reply';

// ── Extension entry point ─────────────────────────────────────────────────────

// ── Review nudge — one polite ask, only after the extension has proven its value ──
const REVIEW_URL = 'https://marketplace.visualstudio.com/items?itemName=oxainz.sendtoai&ssr=false#review-details';
async function maybeAskForReview(context: vscode.ExtensionContext): Promise<void> {
  try {
    if (context.globalState.get<boolean>('reviewAskDone')) { return; }
    const n = (context.globalState.get<number>('successCount') ?? 0) + 1;
    await context.globalState.update('successCount', n);
    const askAt = context.globalState.get<number>('reviewAskAt') ?? 5;
    if (n < askAt) { return; }
    const pick = await vscode.window.showInformationMessage(
      `Send to AI has worked ${n} times for you. Would you rate it on the Marketplace? Honest reviews are how a small extension gets found.`,
      'Rate on Marketplace', 'Later', "Don't ask again");
    if (pick === 'Rate on Marketplace') {
      vscode.env.openExternal(vscode.Uri.parse(REVIEW_URL));
      await context.globalState.update('reviewAskDone', true);
    } else if (pick === "Don't ask again") {
      await context.globalState.update('reviewAskDone', true);
    } else {
      // "Later" or dismissed — back off substantially before asking once more
      await context.globalState.update('reviewAskAt', n + 15);
    }
  } catch { /* never let the nudge break a successful bundle */ }
}

export function activate(context: vscode.ExtensionContext) {
  const panel = new SendToAIPanel(context.extensionUri);
  const previewStore = new Map<string, string>();
  const previewEmitter = new vscode.EventEmitter<vscode.Uri>();
  context.subscriptions.push(previewEmitter);

  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider(SendToAIPanel.viewType, panel, {
      webviewOptions: { retainContextWhenHidden: true },
    })
  );

  // One-click activation from the purchase page:
  //   vscode://oxainz.sendtoai/activate?key=XXXXXXXX-XXXX-XXXX-XXXX-XXXXXXXXXXXX
  // (cursor://, windsurf://, vscodium:// reach the same handler). Any web page
  // can open such a link, so nothing happens without the user's explicit OK.
  context.subscriptions.push(vscode.window.registerUriHandler({
    async handleUri(uri: vscode.Uri) {
      const key = activationKeyFromUri(uri);
      if (!key) {
        if (uri.path === '/activate') {
          vscode.window.showErrorMessage('SendToAI: That activation link has no valid license key. Copy the key from your e-mail and run "Send to AI: Enter License Key".');
        }
        return;
      }
      const ok = await vscode.window.showInformationMessage(
        `Activate Send to AI Pro on this machine with key ${key.slice(0, 8)}…?`, { modal: true }, 'Activate');
      if (ok === 'Activate') { await vscode.commands.executeCommand('sendtoai.enterLicenseKey', key); }
    },
  }));

  // Validate license in background on startup
  refreshLicense(getLicenseKey(), context).then(
    valid => panel.sendProStatus(valid),
    () => { /* storage/network failure — stay on free tier */ },
  );

  const broadcastPro = () => panel.sendProStatus(cachedProStatus);

  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration(async e => {
      if (e.affectsConfiguration('sendtoai.licenseKey')) {
        const valid = await refreshLicense(getLicenseKey(), context, true).catch(() => false);
        panel.sendProStatus(valid);
      }
    })
  );

  // ── Scan ──────────────────────────────────────────────────────────────────
  const rescan = async () => {
    const root = resolveRoot();
    if (!root) {
      // No folder open: answer with an empty tree so the panel stops spinning
      panel.updateTree({ name: '', path: '', isDir: true, tokenEst: 0, children: [] });
      return;
    }
    try {
      const tree = await scanProjectTree(root);
      panel.updateTree(tree);
      reportIgnoreWarnings(tree.ignoreWarnings);
    } catch (e) {
      vscode.window.showErrorMessage(`SendToAI: scan failed — ${e}`);
    }
  };
  panel.onScanRequest(rescan);
  let retarget: () => void = () => { void rescan(); };   // replaced below once notes/presets exist
  context.subscriptions.push(vscode.workspace.onDidChangeWorkspaceFolders(() => { lastRoot = undefined; retarget(); }));

  // ── Context (project notes) ───────────────────────────────────────────────
  panel.onLoadContext(() => {
    const notes = context.globalState.get<string>(workspaceKey('notes')) ?? '';
    panel.sendContextLoaded(notes);
    broadcastPro();
  });

  panel.onSaveContext(async (notes) => {
    await context.globalState.update(workspaceKey('notes'), notes);
    panel.sendContextSaved();
  });

  // ── Presets ───────────────────────────────────────────────────────────────
  const presetsKey = () => workspaceKey('presets');
  const getPresets = () =>
    context.globalState.get<{ name: string; paths: string[] }[]>(presetsKey()) ?? [];

  panel.onLoadPresets(() => {
    panel.sendPresetsLoaded(getPresets());
  });

  panel.onSavePreset(async (name, paths) => {
    // Named presets are Pro (advertised as such everywhere; the gate was
    // missing). Loading/deleting existing presets stays free — no rug-pull
    // for anyone who saved presets before the gate existed.
    if (!cachedProStatus) {
      panel.showUpgradePrompt('presets');
      return;
    }
    const presets = getPresets();
    const idx = presets.findIndex(p => p.name === name);
    if (idx >= 0) {
      presets[idx] = { name, paths };
    } else {
      if (presets.length >= 10) {
        vscode.window.showWarningMessage('SendToAI: Preset limit reached (10). Delete one to save a new preset.');
        return;
      }
      presets.push({ name, paths });
    }
    await context.globalState.update(presetsKey(), presets);
    panel.sendPresetsLoaded(presets);
  });

  panel.onDeletePreset(async (name) => {
    const presets = getPresets().filter(p => p.name !== name);
    await context.globalState.update(presetsKey(), presets);
    panel.sendPresetsLoaded(presets);
  });

  // In a multi-root workspace, switching to an editor in another folder
  // re-targets the panel: tree, notes and presets all follow that folder.
  retarget = () => {
    void rescan();
    panel.sendContextLoaded(context.globalState.get<string>(workspaceKey('notes')) ?? '');
    panel.sendPresetsLoaded(getPresets());
  };
  context.subscriptions.push(vscode.window.onDidChangeActiveTextEditor(() => {
    if ((vscode.workspace.workspaceFolders?.length ?? 0) < 2) { return; }
    const before = lastRoot?.toString();
    const after = resolveRoot()?.toString();
    if (before === after) { return; }
    retarget();
  }));

  // ── Bundle ────────────────────────────────────────────────────────────────
  let bundling = false;
  let lastBundle: { text: string; folderName: string } | undefined;
  const handleBundle = async (req: PanelRequest) => {
    const root = resolveRoot();
    if (!root) {
      vscode.window.showErrorMessage('SendToAI: No workspace folder open.');
      return;
    }
    if (bundling) {
      vscode.window.showInformationMessage('SendToAI: A bundle is already in progress.');
      return;
    }

    const isPro = cachedProStatus;
    if (req.mode === 'git' && !isPro) {
      panel.showUpgradePrompt('git');
      return;
    }
    // Fit to AI Window is a Pro feature (it was always labeled PRO in the UI,
    // but the gate was missing — free users silently got it).
    if (req.targetWindow > 0 && !isPro) {
      panel.showUpgradePrompt('window');
      return;
    }
    // NOTE (2026-08-19 conversion audit): there used to be a hard paywall here.
    // The file tree defaults to select-all, so on any real repo a brand-new
    // free user's FIRST click produced an upgrade prompt and zero output — the
    // worst possible first run. Now the free tier bundles the PRO_FILE_LIMIT
    // most-relevant files instead (see buildBundle's maxFiles), which delivers
    // a usable bundle AND demonstrates the relevance ranking Pro applies to
    // the whole project. Ask for money after proving value, never before.

    bundling = true;
    panel.setBusy(true);
    try {
      const result = await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: 'SendToAI: bundling…', cancellable: true },
        async (progress, token) => {
          // Prefer the notes as they currently read in the panel (unsaved
          // edits included) over the last saved copy.
          const contextBlock = req.includeContext
            ? (req.notes ?? context.globalState.get<string>(workspaceKey('notes')) ?? '')
            : undefined;

          const res = await buildBundle(
            root, progress, token,
            req.mode, req.format, req.prompt,
            req.selectedPaths, contextBlock, req.targetWindow,
            isPro ? 0 : PRO_FILE_LIMIT,
          );
          return res;
        }
      );

      if (!result) { return; }

      await vscode.env.clipboard.writeText(result.bundle);
      lastBundle = { text: result.bundle, folderName: result.folderName };
      panel.updateStats(result, estimateCost(result.tokenEstimate));
      reportIgnoreWarnings(result.ignoreWarnings);
      if (result.trimmedFrom) {
        // Value first, then the ask — and state plainly what was done, so the
        // free bundle is never silently partial.
        void vscode.window.showInformationMessage(
          `\u2705 Copied the ${result.fileCount} most relevant of your ${result.trimmedFrom} files ` +
          `\u00b7 ~${result.tokenEstimate.toLocaleString()} tokens. Pro bundles all of them.`,
          'Get Pro ($14.99 once)', 'What else is in Pro?'
        ).then(pick => {
          if (pick === 'Get Pro ($14.99 once)') { void vscode.commands.executeCommand('sendtoai.upgradeToPro'); }
          else if (pick) { panel.showUpgradePrompt('files', result.trimmedFrom); }
        });
      } else if (result.fitFrom) {
        // Fit to AI Window left files out: say so, never a plain "Copied!".
        vscode.window.showInformationMessage(
          `\u2705 Copied the ${result.fileCount} most relevant of ${result.fitFrom} files to fit ` +
          `${req.targetWindow.toLocaleString()} tokens \u00b7 ~${result.tokenEstimate.toLocaleString()} tokens. ` +
          `The file list at the top of the bundle shows what is in it.`
        );
      } else {
        vscode.window.showInformationMessage(
          `\u2705 Copied! ${result.fileCount} files \u00b7 ~${result.tokenEstimate.toLocaleString()} tokens`
        );
      }
      void maybeAskForReview(context);

      if (vscode.workspace.getConfiguration('sendtoai').get<boolean>('autoOpenAI')) {
        vscode.env.openExternal(vscode.Uri.parse('https://claude.ai'));
      }
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : String(e);
      if (msg !== 'Cancelled') { vscode.window.showErrorMessage(`SendToAI: ${msg}`); }
    } finally {
      bundling = false;
      panel.setBusy(false);
    }
  };
  panel.onBundleRequest(handleBundle);

  // ── Commands ──────────────────────────────────────────────────────────────
  context.subscriptions.push(
    // These two are the highest-traffic discovery paths (explorer right-click
    // and the keybinding). Both used to just focus the sidebar and do nothing,
    // while the README and the landing page promised they would bundle — a
    // silent first-run disappointment. They now do the advertised thing.
    vscode.commands.registerCommand('sendtoai.sendToAI', async (uri?: vscode.Uri) => {
      const ed = vscode.window.activeTextEditor;
      const target = uri ?? ed?.document.uri;
      if (!target) { vscode.commands.executeCommand('sendtoai.panel.focus'); return; }
      const targetName = path.posix.basename(target.path) || 'that file';
      try {
        // What is on screen is the truth: an open document (unsaved edits and
        // untitled editors included) wins over the copy on disk.
        const doc = vscode.workspace.textDocuments.find(d => d.uri.toString() === target.toString());
        if (!doc) {
          const stat = await vscode.workspace.fs.stat(target);
          if (stat.type === vscode.FileType.Directory) {
            vscode.commands.executeCommand('sendtoai.panel.focus');
            return;
          }
        }
        // The same secret rules as every bundle: pointing at a credentials
        // file by hand (or by a mis-click) does not put it on the clipboard.
        const guard = await singleFileGuard(target);
        if (guard === 'secret') {
          vscode.window.showWarningMessage(`SendToAI: ${targetName} looks like a credentials file, so it was not copied. Secrets are never sent to an AI.`);
          return;
        }
        if (guard === 'ignored') {
          const go = await vscode.window.showWarningMessage(
            `${targetName} is excluded by your ignore files (.gitignore / .sendtoaiignore). Copy it for AI anyway?`,
            { modal: true }, 'Copy anyway');
          if (go !== 'Copy anyway') { return; }
        }
        // A non-empty selection means "send just this" — the fastest possible path.
        const sel = ed && !ed.selection.isEmpty && ed.document.uri.toString() === target.toString()
          ? ed.document.getText(ed.selection)
          : doc ? doc.getText() : Buffer.from(await vscode.workspace.fs.readFile(target)).toString('utf8');
        if (holdsCredentials(targetName, sel)) {
          vscode.window.showWarningMessage(`SendToAI: ${targetName} defines password, token or key entries, so it was not copied.`);
          return;
        }
        const rel = target.scheme === 'untitled' ? 'untitled' : vscode.workspace.asRelativePath(target);
        await vscode.env.clipboard.writeText(`FILE: ${rel}\n\n${sel}`);
        vscode.window.showInformationMessage(
          `\u2705 Copied ${rel} \u00b7 ~${estimateTokens(sel).toLocaleString()} tokens`);
        void maybeAskForReview(context);
      } catch {
        vscode.window.showErrorMessage(`SendToAI: Could not read ${targetName}.`);
      }
    }),
    vscode.commands.registerCommand('sendtoai.bundleProject', async (uri?: vscode.Uri) => {
      // Right-clicking a folder should scope the picker to that folder.
      if (uri) {
        try {
          const stat = await vscode.workspace.fs.stat(uri);
          const base = resolveRoot();
          if (stat.type === vscode.FileType.Directory && base) {
            // Relative to the folder the panel shows (asRelativePath adds the
            // folder name in a multi-root workspace, which then matches nothing).
            const rel = path.relative(base.fsPath, uri.fsPath).split(path.sep).join('/');
            if (rel && !rel.startsWith('..')) { panel.preselectFolder(rel); }
          }
        } catch { /* fall through to a plain focus */ }
      } else if (panel.visible) {
        // The panel is already open: the shortcut presses its Bundle button.
        panel.triggerBundle();
        return;
      }
      vscode.commands.executeCommand('sendtoai.panel.focus');
    }),

    // ── #3 Error-driven bundling — uses VS Code's diagnostics (web bundlers can't) ──
    vscode.commands.registerCommand('sendtoai.bundleErrors', async () => {
      const root = resolveRoot();
      if (!root) { vscode.window.showErrorMessage('SendToAI: No workspace folder open.'); return; }
      const rootPath = root.fsPath;
      const errorFiles = new Set<string>();
      const problemLines: string[] = [];
      for (const [uri, diags] of vscode.languages.getDiagnostics()) {
        if (uri.scheme !== 'file') { continue; }
        const fp = uri.fsPath;
        if (fp !== rootPath && !fp.startsWith(rootPath + path.sep)) { continue; }
        const relevant = diags.filter(d =>
          d.severity === vscode.DiagnosticSeverity.Error || d.severity === vscode.DiagnosticSeverity.Warning);
        if (relevant.length === 0) { continue; }
        const rel = path.relative(rootPath, fp).replace(/\\/g, '/');
        // A linter or secret scanner can quote the offending line in its
        // message; for a credentials file that line IS the secret.
        if (isSecretPath(rel)) { continue; }
        errorFiles.add(rel);
        for (const d of relevant) {
          const sev = d.severity === vscode.DiagnosticSeverity.Error ? 'ERROR' : 'WARN';
          problemLines.push(`${rel}:${d.range.start.line + 1}:${d.range.start.character + 1}  [${sev}] ${d.message}`);
        }
      }
      if (errorFiles.size === 0) {
        vscode.window.showInformationMessage('SendToAI: No errors or warnings in the Problems panel. 🎉');
        return;
      }
      const contextBlock = `PROBLEMS REPORTED BY VS CODE (please fix):\n${problemLines.join('\n')}`;
      const prompt = 'Fix the errors and warnings listed in the project context above. For each, explain the root cause and the fix briefly.';
      if (bundling) {
        vscode.window.showInformationMessage('SendToAI: A bundle is already in progress.');
        return;
      }
      bundling = true;
      panel.setBusy(true);
      try {
        const result = await vscode.window.withProgress(
          { location: vscode.ProgressLocation.Notification, title: 'SendToAI: bundling problem files…', cancellable: true },
          (progress, token) => buildBundle(root, progress, token, 'project', 'standard', prompt, errorFiles, contextBlock, 0),
        );
        if (!result) { return; }
        await vscode.env.clipboard.writeText(result.bundle);
        lastBundle = { text: result.bundle, folderName: result.folderName };
        // Keep the panel's stats and "Copy Again" on THIS bundle, and report
        // the files that are really in it (ignored paths are left out).
        panel.updateStats(result, estimateCost(result.tokenEstimate));
        reportIgnoreWarnings(result.ignoreWarnings);
        const skipped = errorFiles.size - result.fileCount;
        vscode.window.showInformationMessage(
          `✅ Copied! ${result.fileCount} file(s) with problems + ${problemLines.length} diagnostics · ~${result.tokenEstimate.toLocaleString()} tokens` +
          (skipped > 0 ? ` (${skipped} file(s) left out by ignore rules; their messages are still listed)` : '') + '. Paste into your AI.');
        void maybeAskForReview(context);
        if (vscode.workspace.getConfiguration('sendtoai').get<boolean>('autoOpenAI')) {
          vscode.env.openExternal(vscode.Uri.parse('https://claude.ai'));
        }
      } catch (e: unknown) {
        const msg = e instanceof Error ? e.message : String(e);
        if (msg !== 'Cancelled') { vscode.window.showErrorMessage(`SendToAI: ${msg}`); }
      } finally {
        bundling = false;
        panel.setBusy(false);
      }
    }),

    // ── #4 Round-trip — paste the AI's reply back, apply edits as reviewable changes ──
    vscode.commands.registerCommand('sendtoai.applyResponse', async () => {
      const root = resolveRoot();
      if (!root) { vscode.window.showErrorMessage('SendToAI: No workspace folder open.'); return; }
      if (!vscode.workspace.isTrusted) {
        vscode.window.showWarningMessage('SendToAI: Apply AI Reply writes files, so it is disabled in Restricted Mode. Trust this workspace to use it.');
        return;
      }
      const clip = await vscode.env.clipboard.readText();
      if (clip.length > MAX_REPLY_CHARS) {
        vscode.window.showWarningMessage('SendToAI: The clipboard holds more than 4 MB of text, which is not an AI reply. Copy just the reply and try again.');
        return;
      }
      previewStore.clear();
      const replyEdits = parseReply(clip);
      if (replyEdits.length === 0) {
        vscode.window.showWarningMessage(
          'SendToAI: No file edits found on the clipboard. Copy the AI\'s FULL reply — not just the chat\'s "copy code" button — so the file paths and ``` fences (or SEARCH/REPLACE blocks) are included, then run this again.');
        return;
      }
      // Group by path (pure, tested): absolute/machine paths relativised or
      // dropped, nothing may escape the workspace, full file + later
      // SEARCH/REPLACE compose.
      const byPath = groupReplyEdits(replyEdits, path.basename(root.fsPath));
      if (byPath.size === 0) {
        vscode.window.showWarningMessage('SendToAI: All file paths in the reply point outside the workspace — nothing to apply.');
        return;
      }
      const rootFs = root.fsPath.replace(/[\\/]+$/, '');
      const candidates = await Promise.all([...byPath.entries()].map(async ([p, entry]) => {
        const uri = vscode.Uri.joinPath(root, p);
        // Belt and braces: the resolved path must still live under the workspace
        const rel = path.relative(rootFs, uri.fsPath);
        if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) { return null; }
        let exists = true;
        let current = '';
        // The editor buffer (unsaved edits included) is the truth, not the disk
        const open = vscode.workspace.textDocuments.find(d => d.uri.fsPath === uri.fsPath);
        if (open) { current = open.getText(); }
        else { try { current = Buffer.from(await vscode.workspace.fs.readFile(uri)).toString('utf8'); } catch { exists = false; } }
        const sensitive = SENSITIVE_WRITE_RE.test(p);
        const notes: string[] = [];
        if (sensitive) { notes.push('⚠ review before applying'); }
        if (open?.isDirty) { notes.push('has unsaved edits'); }
        let content: string;
        let desc: string;
        let ok = !sensitive;
        if (entry.full !== undefined) {
          content = entry.full;
          desc = `${content.split('\n').length} lines · ${exists ? 'replace whole file' : 'new file'}`;
          if (entry.truncated) { notes.push('⚠ reply looks cut off before the closing fence'); ok = false; }
          // A snippet the AI meant as "change this part" must never be
          // pre-ticked as a whole-file replacement.
          const partial = looksPartial(content, exists ? current : undefined);
          if (partial) { notes.push('⚠ ' + partial); ok = false; }
          if (entry.sr.length) {
            const r = applySearchReplace(content, entry.sr);
            content = r.content;
            desc += ` + ${r.applied} replacement(s)`;
            if (r.failed.length) { notes.push(`⚠ ${r.failed.length} replacement(s) not found`); ok = false; }
          }
        } else {
          if (!exists) { return { label: p, description: 'SEARCH/REPLACE for a file that does not exist · skipped', picked: false, p, c: '', skip: true }; }
          const r = applySearchReplace(current, entry.sr);
          content = r.content;
          desc = `${r.applied} replacement(s)`;
          if (r.failed.length) { notes.push(`⚠ ${r.failed.length} of ${entry.sr.length} not found: ${r.failed[0]}`); ok = false; }
          if (r.applied === 0) { ok = false; }
        }
        return { label: p, description: desc + (notes.length ? ' · ' + notes.join(' · ') : ''), picked: ok, p, c: content, skip: false };
      }));
      const items = candidates.filter((it): it is NonNullable<typeof it> => it !== null && !it.skip);
      if (items.length === 0) {
        vscode.window.showWarningMessage('SendToAI: Nothing applicable in the reply (paths outside the workspace, or SEARCH blocks for files that do not exist).');
        return;
      }
      const picked = await vscode.window.showQuickPick(items, {
        canPickMany: true,
        title: `SendToAI: apply ${items.length} AI edit(s)?`,
        placeHolder: 'Select files to write — undoable with Ctrl+Z and visible in git',
      });
      if (!picked || picked.length === 0) { return; }

      // Optional diff preview before anything is written
      const choice = await vscode.window.showQuickPick(
        [`Apply ${picked.length} file(s)`, 'Preview diffs first', 'Cancel'],
        { title: 'SendToAI: write the edits?' });
      if (!choice || choice === 'Cancel') { return; }
      if (choice === 'Preview diffs first') {
        for (const it of picked.slice(0, 8)) {
          const target = vscode.Uri.joinPath(root, it.p);
          let exists = true;
          try { await vscode.workspace.fs.stat(target); } catch { exists = false; }
          const previewUri = vscode.Uri.parse(`sendtoai-preview:/${it.p}`);
          previewStore.set(previewUri.toString(), it.c);
          previewEmitter.fire(previewUri);
          const left = exists ? target : vscode.Uri.parse('sendtoai-preview:/__empty__');
          if (!exists) { previewStore.set(left.toString(), ''); }
          await vscode.commands.executeCommand('vscode.diff', left, previewUri, `${it.p} ← AI reply`, { preview: false });
        }
        const go = await vscode.window.showQuickPick([`Apply ${picked.length} file(s)`, 'Cancel'], { title: 'SendToAI: previews are open — write the edits?' });
        if (!go || go === 'Cancel') { return; }
      }
      const edit = new vscode.WorkspaceEdit();
      const targets: { uri: vscode.Uri; text: string }[] = [];
      for (const it of picked) {
        const uri = vscode.Uri.joinPath(root, it.p);
        let exists = true;
        try { await vscode.workspace.fs.stat(uri); } catch { exists = false; }
        if (!exists) {
          edit.createFile(uri, { ignoreIfExists: true });
          edit.insert(uri, new vscode.Position(0, 0), it.c);
          targets.push({ uri, text: it.c });
        } else {
          const doc = await vscode.workspace.openTextDocument(uri);
          // Keep the file's own line endings; the reply always comes LF
          const eol = doc.eol === vscode.EndOfLine.CRLF ? '\r\n' : '\n';
          const text = it.c.replace(/\r?\n/g, eol);
          edit.replace(uri, new vscode.Range(0, 0, doc.lineCount, 0), text);
          targets.push({ uri, text });
        }
      }
      const ok = await vscode.workspace.applyEdit(edit);
      // applyEdit only changes editor buffers. Save, so the change is really on
      // disk and in git diff, which is what the toast promises.
      const failed: string[] = [];
      for (const t of targets) {
        try {
          const doc = await vscode.workspace.openTextDocument(t.uri);
          // A new file takes the editor's default line endings, so compare the text, not the EOLs.
          const lf = (x: string) => x.split('\r\n').join('\n');
          if (lf(doc.getText()) !== lf(t.text)) { failed.push(path.relative(root.fsPath, t.uri.fsPath)); continue; }
          if (doc.isDirty) { await doc.save(); }
        } catch { failed.push(path.relative(root.fsPath, t.uri.fsPath)); }
      }
      if (ok && failed.length === 0) {
        vscode.window.showInformationMessage(`✅ Applied and saved ${targets.length} file(s). Review in git diff · Ctrl+Z in each file to undo.`);
        void maybeAskForReview(context);
      } else {
        vscode.window.showErrorMessage(`SendToAI: ${failed.length ? failed.length + ' file(s) did not match the planned edit: ' + failed.join(', ') : 'Could not apply the edits.'}`);
      }
    }),

    vscode.workspace.registerTextDocumentContentProvider('sendtoai-preview', {
      onDidChange: previewEmitter.event,
      provideTextDocumentContent: (uri) => previewStore.get(uri.toString()) ?? '',
    }),

    // Every big paste becomes an attachment in ChatGPT and Claude anyway; this
    // gives the user the file directly (and a filename they chose).
    vscode.commands.registerCommand('sendtoai.saveBundle', async () => {
      if (!lastBundle) {
        vscode.window.showInformationMessage('SendToAI: Bundle something first, then save it as a file.');
        return;
      }
      const r = resolveRoot();
      const safe = lastBundle.folderName.replace(/[^A-Za-z0-9._-]+/g, '-') || 'project';
      const target = await vscode.window.showSaveDialog({
        defaultUri: r ? vscode.Uri.joinPath(r, `${safe}-bundle.txt`) : undefined,
        filters: { 'Text': ['txt'], 'Markdown': ['md'] },
        title: 'Save bundle as a file to attach in your AI chat',
      });
      if (!target) { return; }
      await vscode.workspace.fs.writeFile(target, Buffer.from(lastBundle.text, 'utf8'));
      const pick = await vscode.window.showInformationMessage(`✅ Saved ${path.basename(target.fsPath)} — attach it in ChatGPT, Claude or Gemini.`, 'Reveal in folder');
      if (pick) { vscode.commands.executeCommand('revealFileInOS', target); }
    }),

    vscode.commands.registerCommand('sendtoai.rateExtension', () => {
      vscode.env.openExternal(vscode.Uri.parse(REVIEW_URL));
    }),

    vscode.commands.registerCommand('sendtoai.upgradeToPro', async () => {
      await vscode.env.openExternal(vscode.Uri.parse(CHECKOUT_URL));
      // Close the purchase→activation gap: the key is shown right after checkout, and the
      // buyer's next step should be one click away, not a Command Palette hunt.
      const pick = await vscode.window.showInformationMessage(
        'SendToAI: After checkout, press "Activate in VS Code" on the confirmation page (the key is also e-mailed to you). Or copy the key and activate it here.',
        'I have my key — activate');
      if (pick) { vscode.commands.executeCommand('sendtoai.enterLicenseKey'); }
    }),

    vscode.commands.registerCommand('sendtoai.enterLicenseKey', async (presetKey?: unknown) => {
      const typed = typeof presetKey === 'string' && presetKey ? presetKey : await vscode.window.showInputBox({
        prompt: 'Enter your Send to AI Pro license key (it is in your purchase e-mail)',
        placeHolder: 'XXXXXXXX-XXXX-XXXX-XXXX-XXXXXXXXXXXX',
        ignoreFocusOut: true,
        validateInput: v => (!v.trim() || LICENSE_RE.test(normalizeKey(v)))
          ? undefined : 'A key looks like XXXXXXXX-XXXX-XXXX-XXXX-XXXXXXXXXXXX. Copy the whole key from your e-mail.',
      });
      if (!typed) { return; }
      // A key copied from an e-mail often carries a space or a newline, and
      // may be in lower case: the same key must always compare equal.
      const inputKey = normalizeKey(typed);

      if (!LICENSE_RE.test(inputKey)) {
        vscode.window.showErrorMessage('SendToAI: That is not a license key. It looks like XXXXXXXX-XXXX-XXXX-XXXX-XXXXXXXXXXXX; copy the whole key from your purchase e-mail.');
        return;
      }

      const validating = vscode.window.setStatusBarMessage('SendToAI: Activating license…');
      try {
        // Order matters: activate the NEW key first, and only then release the
        // old instance. Deleting the old activation before the new one succeeded
        // orphaned this machine's own slot whenever activation failed (limit
        // reached, network blip), and an orphaned slot can never be freed again.
        const oldStr = await context.secrets.get(SECRETS_KEY);
        let oldKey = normalizeKey(getLicenseKey());
        if (oldStr && !LICENSE_RE.test(oldKey)) {
          // Setting was blanked but an activation is stored: does it belong to this key?
          try {
            const v = await lsPost('/v1/licenses/validate', { license_key: inputKey, instance_id: (JSON.parse(oldStr) as StoredActivation).instanceId }, 'valid');
            if (v.valid === true) { oldKey = inputKey; }
          } catch { /* offline: fall through to a fresh activation */ }
        }
        if (oldStr && oldKey === inputKey) {
          // Same key re-entered: re-validate the existing activation, don't burn a slot.
          validating.dispose();
          const valid = await refreshLicense(inputKey, context, true);
          panel.sendProStatus(valid);
          vscode.window.showInformationMessage(valid
            ? '\uD83C\uDF89 License verified! PRO features enabled.'
            : 'SendToAI: License key is invalid, expired, or this activation no longer exists.');
          return;
        }
        const result = await activateLicense(inputKey, context);
        if (result !== null && result.ok && oldStr) {
          // New key is active and stored — free the previous key's slot (best-effort)
          try {
            const old: StoredActivation = JSON.parse(oldStr);
            if (LICENSE_RE.test(oldKey)) {
              await lsPost('/v1/licenses/deactivate', { license_key: oldKey, instance_id: old.instanceId }, 'deactivated');
            }
          } catch { /* offline or already gone — nothing to free */ }
        }
        validating.dispose();

        if (result === null) {
          vscode.window.showWarningMessage(
            'SendToAI: Could not reach the activation server. Your key is saved; Pro switches on the next time VS Code starts with a connection (or run this command again once you are online).'
          );
        } else if (!result.ok) {
          if (result.limitReached) {
            vscode.window.showErrorMessage(
              'SendToAI: This license has reached its activation limit. ' +
              'Run "Deactivate License on This Machine" on another machine first, ' +
              'or email support@sendtoai.dev for help.'
            );
          } else {
            vscode.window.showErrorMessage('SendToAI: License key is invalid or expired.');
          }
          return;
        }

        await vscode.workspace.getConfiguration('sendtoai').update(
          'licenseKey', inputKey, vscode.ConfigurationTarget.Global
        );
        const valid = await refreshLicense(inputKey, context, true);
        panel.sendProStatus(valid);

        if (result !== null) {
          // The server said yes a moment ago. If the follow-up check hit a
          // network blip, the activation still stands: show Pro, not Free.
          if (!valid) { cachedProStatus = true; panel.sendProStatus(true); }
          vscode.window.showInformationMessage('\uD83C\uDF89 License activated! Pro features are on.');
        }
      } catch {
        validating.dispose();
        vscode.window.showErrorMessage('SendToAI: Activation failed. Please try again.');
      }
    }),

    // Evidence pack: what to send the payment provider if a buyer disputes the charge
    // ("an IP address or system log proving the customer used your software").
    vscode.commands.registerCommand('sendtoai.showLicenseActivity', async () => {
      const key = getLicenseKey();
      let instanceId = '(none)';
      try {
        const s = await context.secrets.get(SECRETS_KEY);
        if (s) { instanceId = (JSON.parse(s) as StoredActivation).instanceId; }
      } catch { /* keychain unavailable */ }
      const log = context.globalState.get<LicenseLogEntry[]>(LICENSE_LOG_KEY) ?? [];
      const lines = [
        'SendToAI Pro — license activity on this machine',
        `Generated:     ${new Date().toISOString()}`,
        `Extension:     ${context.extension.packageJSON.version}`,
        `License key:   ${keyTail(key)}`,
        `Instance name: ${getInstanceName(context)}`,
        `Instance id:   ${instanceId}`,
        `Pro active:    ${cachedProStatus ? 'yes' : 'no'}`,
        '',
        `Events (${log.length}, newest last):`,
        ...log.map(e => `${new Date(e.t).toISOString()}  ${e.event.padEnd(24)} ${e.detail ?? ''}`),
        '',
        'Share this with support@sendtoai.dev if you need help with activations or billing.',
      ];
      const doc = await vscode.workspace.openTextDocument({ content: lines.join('\n'), language: 'plaintext' });
      await vscode.window.showTextDocument(doc, { preview: false });
    }),

    vscode.commands.registerCommand('sendtoai.deactivateLicense', async () => {
      // The key must leave the settings too: with it still there, the next
      // start would see "a key, no activation" and quietly take the slot back.
      const forgetKey = async () => {
        try {
          await vscode.workspace.getConfiguration('sendtoai').update('licenseKey', undefined, vscode.ConfigurationTarget.Global);
        } catch { /* settings not writable: the slot is free either way */ }
      };
      const key = getLicenseKey();
      if (!LICENSE_RE.test(key)) {
        vscode.window.showInformationMessage('SendToAI: No Pro license configured on this machine.');
        return;
      }

      const confirm = await vscode.window.showWarningMessage(
        'Deactivate SendToAI Pro on this machine? This frees up one of your activation slots.',
        { modal: true },
        'Deactivate',
      );
      if (confirm !== 'Deactivate') { return; }

      const storedStr = await context.secrets.get(SECRETS_KEY);
      if (!storedStr) {
        // No instance_id stored — clear local state anyway
        await context.globalState.update('sendtoai.licenseCache', undefined);
        cachedProStatus = false;
        panel.sendProStatus(false);
        await forgetKey();
        vscode.window.showInformationMessage('SendToAI: Local license cleared.');
        return;
      }

      const deactivating = vscode.window.setStatusBarMessage('SendToAI: Deactivating…');
      try {
        const stored: StoredActivation = JSON.parse(storedStr);
        const json = await lsPost('/v1/licenses/deactivate', {
          license_key: key,
          instance_id: stored.instanceId,
        }, 'deactivated');
        deactivating.dispose();

        if (json.deactivated === true) {
          void logLicense(context, 'deactivate.ok', `instance ${stored.instanceId}`);
          await context.secrets.delete(SECRETS_KEY);
          await context.globalState.update('sendtoai.licenseCache', undefined);
          cachedProStatus = false;
          panel.sendProStatus(false);
          await forgetKey();
          vscode.window.showInformationMessage(
            'SendToAI: License deactivated on this machine. You can now activate it elsewhere. To use Pro here again, enter the key from your purchase e-mail.'
          );
        } else {
          vscode.window.showErrorMessage('SendToAI: Deactivation failed. Contact support@sendtoai.dev.');
        }
      } catch {
        deactivating.dispose();
        vscode.window.showErrorMessage('SendToAI: Could not reach server. Try again when online.');
      }
    }),
  );

  // Hooks for the end-to-end test and the demo recorder. They exist only when
  // the test runner sets SENDTOAI_TEST_HOOKS=1 in the extension host; a normal
  // install exports nothing, so no other extension can drive the panel or
  // trigger a bundle through them.
  if (process.env.SENDTOAI_TEST_HOOKS !== '1') { return undefined; }
  return {
    _test: {
      scan: async () => {
        const r = resolveRoot();
        if (!r) { throw new Error('no workspace folder'); }
        return scanProjectTree(r);
      },
      bundle: handleBundle,
      panelDemo: (a: DemoAction) => panel.demo(a),
      inbound: () => panel.inbound,
      isPro: () => cachedProStatus,
    },
  };
}

export function deactivate() {}
