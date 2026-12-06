import * as vscode from 'vscode';
import * as path from 'path';

// Everything that decides whether a file may enter a bundle lives here:
//   1. built-in secret rules   (always on, case-insensitive, no `!` can undo them)
//   2. built-in noise rules    (node_modules, binaries, lock files …)
//   3. the user's ignore files (.gitignore / .sendtoaiignore in every folder,
//      plus .git/info/exclude), matched with git's own semantics.

// ── 1. Built-in secret rules ──────────────────────────────────────────────────
// All names are compared lower-cased: `.ENV`, `Credentials.JSON` and `ID_RSA`
// are the same files on Windows and macOS, and never ordinary source anywhere.

// Folders that exist to hold credentials.
const SECRET_DIRS = new Set(['.ssh', '.aws', '.kube', '.docker', '.gnupg', '.azure', '.gcloud']);

// Harmless templates that the .env rules would otherwise hide.
const ENV_TEMPLATE_RE = /^(?:\.env\.(?:example|sample|template|dist)|(?:example|sample|template|dist)\.env)$/;

// Credential-bearing files, by exact name.
const SECRET_NAMES = new Set([
  // package-manager and VCS tokens
  '.npmrc', '.yarnrc', '.yarnrc.yml', '.netrc', '_netrc', '.pypirc', '.git-credentials', '.htpasswd',
  // cloud / infra credentials
  'kubeconfig', 'terraform.tfstate', 'terraform.tfstate.backup', '.terraformrc', 'terraform.rc',
  '.boto', '.s3cfg', '.vault-token', '.dockercfg', '.dockerconfigjson', '.sentryclirc',
  'application_default_credentials.json', 'rootkey.csv', 'token.json',
  'local.settings.json',                    // Azure Functions: connection strings and keys
  'google-services.json',                   // Firebase/Google API keys (see GoogleService-Info.plist below)
  // framework secrets
  'master.key', 'credentials.yml.enc', 'wp-config.php', 'database.yml',
  'keystore.properties', 'key.properties', 'local.properties',   // Android / Flutter signing + local keys
  // database, FTP and shell
  '.pgpass', '.my.cnf', 'sftp-config.json', '.ftpconfig', '.envrc',
  '.secrets', '.secret',
  '.bash_history', '.zsh_history', '.sh_history', '.psql_history', '.mysql_history',
]);

// SSH private keys (and their .pub halves), Cloudflare `.dev.vars[.<env>]`.
const SECRET_PREFIXES = ['id_rsa', 'id_dsa', 'id_ecdsa', 'id_ed25519', '.dev.vars'];

// Keys, certificates, credential stores, VPN profiles, infra state.
const SECRET_EXTENSIONS = new Set([
  '.pem', '.key', '.p12', '.pfx', '.jks', '.keystore', '.der', '.ppk', '.gpg', '.kdbx', '.p8',
  '.ovpn', '.kubeconfig', '.tfstate', '.tfvars',
]);

const SECRET_SUFFIXES = ['.tfvars.json', '.tfstate.backup'];

// Name families. Every expression is anchored and has no nested quantifier,
// so matching is linear in the name's length.
const SECRET_PATTERNS: RegExp[] = [
  /^secrets?\.(?:json|ya?ml|toml|ini|properties|txt)$/,
  /^credentials?(?:\.(?:json|ya?ml|toml|ini|xml|csv|properties|txt))?$/,   // incl. the bare AWS `credentials`
  /^service[-_.]?account[-_.a-z0-9]*\.json$/,                              // GCP service-account keys
  /^client[-_]secrets?[-_.a-z0-9]*\.json$/,                                // Google OAuth client secrets
  /^kubeconfig[-_.a-z0-9]*\.(?:ya?ml|json|conf|config)$/,
  /^wg\d+\.conf$/,                                                         // WireGuard interface (private key)
  /^googleservice-info[-_.a-z0-9]*\.plist$/,
  /^(?:[-_.a-z0-9]*_)?accesskeys\.csv$/,                                   // AWS console key download
];

function isEnvName(lower: string): boolean {
  if (ENV_TEMPLATE_RE.test(lower)) { return false; }
  return lower.startsWith('.env') || lower.endsWith('.env');
}

/**
 * True when a file or folder NAME alone marks it as credential-bearing.
 * Applied on every path into a bundle, regardless of any ignore file.
 */
export function isSecretName(name: string, isDir: boolean): boolean {
  const lower = name.toLowerCase();
  if (isEnvName(lower)) { return true; }             // .env, .env.local, .ENV, prod.env (files and folders)
  if (isDir) { return SECRET_DIRS.has(lower); }
  if (SECRET_NAMES.has(lower)) { return true; }
  if (SECRET_PREFIXES.some(p => lower.startsWith(p))) { return true; }
  if (SECRET_EXTENSIONS.has(path.extname(lower))) { return true; }
  if (SECRET_SUFFIXES.some(s => lower.endsWith(s))) { return true; }
  if (lower.endsWith('.json') && lower.includes('firebase-adminsdk')) { return true; }
  return SECRET_PATTERNS.some(rx => rx.test(lower));
}

/** True when the file itself, or any folder on the way to it, is a built-in secret. */
export function isSecretPath(rel: string): boolean {
  const parts = rel.replace(/\\/g, '/').split('/').filter(Boolean);
  for (let i = 0; i < parts.length; i++) {
    if (isSecretName(parts[i], i < parts.length - 1)) { return true; }
  }
  return false;
}

/** True when an absolute or relative path runs through a credentials folder (~/.ssh, .aws …). */
export function isInCredentialDir(fsPath: string): boolean {
  const parts = fsPath.split(/[\\/]/);
  for (let i = 0; i < parts.length - 1; i++) {
    if (SECRET_DIRS.has(parts[i].toLowerCase())) { return true; }
  }
  return false;
}

// Files that are ordinary project config most of the time but are also a
// common place to park a password. The name cannot tell, so the content does:
// such a file is left out only when it defines a credential-looking key.
const CONTENT_CHECKED_NAMES = new Set(['gradle.properties']);
const CREDENTIAL_KEY_RE = /pass(?:word|wd|phrase)|secret|token|api[._-]?key|private[._-]?key|credential/i;

export function holdsCredentials(name: string, text: string): boolean {
  if (!CONTENT_CHECKED_NAMES.has(name.toLowerCase())) { return false; }
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (!line || line[0] === '#' || line[0] === '!') { continue; }
    let cut = line.length;
    for (let i = 0; i < line.length; i++) {
      const c = line[i];
      if (c === '=' || c === ':' || c === ' ' || c === '\t') { cut = i; break; }
    }
    const value = line.slice(cut).replace(/^[\s=:]+/, '');
    if (value && CREDENTIAL_KEY_RE.test(line.slice(0, cut))) { return true; }
  }
  return false;
}

// ── 2. Built-in noise rules ───────────────────────────────────────────────────

const IGNORE_DIRS = new Set([
  'node_modules', '.git', 'dist', 'build', '.expo', 'out',
  '.vscode-test', 'coverage', '.nyc_output', '__pycache__',
  '.pytest_cache', '.tox', 'target', 'vendor',
  '.next', '.nuxt', '.svelte-kit', '.turbo', '.vercel',
  'site-packages', 'dist-packages', 'lib64',
]);

// Dir name prefixes/suffixes that are always ignored
const IGNORE_DIR_PREFIXES = ['venv', '.venv'];
const IGNORE_DIR_SUFFIXES = ['.dist-info', '.egg-info', '.egg-link'];

const IGNORE_EXTENSIONS = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.bmp', '.ico', '.tiff', '.webp', '.avif',
  '.svg', '.woff', '.woff2', '.ttf', '.eot', '.otf',
  '.mp3', '.mp4', '.wav', '.avi', '.mov', '.mkv', '.flac', '.ogg', '.webm',
  '.bin', '.exe', '.dll', '.so', '.dylib', '.a', '.o',
  '.zip', '.tar', '.gz', '.bz2', '.7z', '.rar', '.vsix', '.wasm',
  '.pdf', '.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx',
  '.map',
  // Python compiled / binary artifacts
  '.pyc', '.pyo', '.pyd',
  // Data / model artifacts
  '.pkl', '.pickle', '.joblib', '.npy', '.npz', '.h5', '.hdf5', '.parquet', '.feather',
  // Database files
  '.db', '.sqlite', '.sqlite3',
  // Generated/bulk artifacts
  '.log', '.jsonl', '.jar', '.class',
]);

const IGNORE_NAMES = new Set([
  '.DS_Store', 'Thumbs.db', 'thumbs.db',
  '.git',   // a FILE in linked worktrees and submodules; holds an absolute path, never source
  'package-lock.json', 'yarn.lock', 'pnpm-lock.yaml', 'bun.lockb',
  'composer.lock', 'Gemfile.lock', 'Cargo.lock', 'poetry.lock',
]);

function isNoiseName(name: string, isDir: boolean): boolean {
  const lower = name.toLowerCase();
  if (isDir) {
    if (IGNORE_DIRS.has(name)) { return true; }
    if (IGNORE_DIR_PREFIXES.some(p => lower.startsWith(p))) { return true; }
    return IGNORE_DIR_SUFFIXES.some(s => lower.endsWith(s));
  }
  if (IGNORE_NAMES.has(name)) { return true; }
  if (lower.endsWith('.min.js') || lower.endsWith('.min.css')) { return true; }
  const ext = path.extname(lower);
  if (ext && IGNORE_EXTENSIONS.has(ext)) { return true; }
  if (name.endsWith('.lock')) { return true; }
  return lower.endsWith('-bundle.txt');   // our own "Save Bundle as .txt" output
}

/** Secret or noise: excluded from every bulk bundle whatever the ignore files say. */
export function isBuiltinIgnored(name: string, isDir: boolean): boolean {
  return isSecretName(name, isDir) || isNoiseName(name, isDir);
}

// ── 3. Ignore files: a glob matcher without regular expressions ───────────────
//
// Patterns come from the project's own ignore files, i.e. untrusted input that
// is matched against every path on panel open. They used to be compiled to
// regular expressions, which backtrack, so anything with more than 8 wildcards
// or 256 characters was dropped — and the file the user meant to exclude was
// bundled. The matcher below never backtracks past the last `*`, so every
// pattern can be honoured:
//   • a path segment is matched in O(|segment| · |longest literal run|),
//   • a whole path in O(|pattern segments| · |path segments|) segment tests,
//   • a pattern needing more characters / segments than the path has is
//     rejected in O(1), so cost is bounded by the PATH, not the pattern.

const ANY = -1;                               // `?`
type PosixTest = (c: number) => boolean;
interface CharClass { neg: boolean; ranges: number[]; tests: PosixTest[]; fold: boolean }
type Atom = number | CharClass;               // a UTF-16 code unit, ANY, or a [class]
interface Chunk { atoms: Atom[]; lit: string | null }   // the run between two `*`; `lit` when all literal
interface SegGlob { exact: string | null; chunks: Chunk[]; minLen: number }

const between = (lo: number, hi: number): PosixTest => c => c >= lo && c <= hi;
const isUpper = between(65, 90), isLower = between(97, 122), isDigit = between(48, 57);
const isAlpha: PosixTest = c => isUpper(c) || isLower(c);
const isAlnum: PosixTest = c => isAlpha(c) || isDigit(c);
const isSpace: PosixTest = c => c === 32 || (c >= 9 && c <= 13);
const POSIX_CLASSES: Record<string, PosixTest> = {
  alnum: isAlnum, alpha: isAlpha, digit: isDigit, upper: isUpper, lower: isLower, space: isSpace,
  blank: c => c === 32 || c === 9,
  cntrl: c => c < 32 || c === 127,
  graph: between(33, 126),
  print: between(32, 126),
  punct: c => c >= 33 && c <= 126 && !isAlnum(c),
  xdigit: c => isDigit(c) || (c >= 65 && c <= 70) || (c >= 97 && c <= 102),
};

// Parses a bracket expression whose `[` is at start-1. Null when it never closes.
function parseClass(p: string, start: number, fold: boolean): { cls: CharClass; next: number } | null {
  const cls: CharClass = { neg: false, ranges: [], tests: [], fold };
  let i = start;
  if (p[i] === '!' || p[i] === '^') { cls.neg = true; i++; }
  for (let first = true; ; first = false) {
    if (i >= p.length) { return null; }
    let c = p[i];
    if (c === ']' && !first) { return { cls, next: i + 1 }; }
    if (c === '[' && p[i + 1] === ':') {
      // [:alpha:] — the longest class name has 6 letters, so look no further
      const end = p.slice(i + 2, i + 10).indexOf(':]');
      const test = end > 0 ? POSIX_CLASSES[p.slice(i + 2, i + 2 + end)] : undefined;
      if (test) { cls.tests.push(test); i += end + 4; continue; }
    }
    if (c === '\\') { i++; if (i >= p.length) { return null; } c = p[i]; }
    const lo = c.charCodeAt(0);
    let hi = lo;
    i++;
    if (p[i] === '-' && i + 1 < p.length && p[i + 1] !== ']') {
      i++;
      if (p[i] === '\\') { i++; if (i >= p.length) { return null; } }
      hi = p.charCodeAt(i);
      i++;
    }
    cls.ranges.push(lo, hi);
  }
}

function classHas(cls: CharClass, c: number): boolean {
  for (let i = 0; i < cls.ranges.length; i += 2) {
    if (c >= cls.ranges[i] && c <= cls.ranges[i + 1]) { return true; }
  }
  for (const t of cls.tests) { if (t(c)) { return true; } }
  return false;
}

function classMatches(cls: CharClass, c: number): boolean {
  let hit = classHas(cls, c);
  // The subject was lower-cased; [A-Z] must still match it when folding case.
  if (!hit && cls.fold) { hit = classHas(cls, String.fromCharCode(c).toUpperCase().charCodeAt(0)); }
  return hit !== cls.neg;
}

function compileSegment(p: string, fold: boolean): SegGlob {
  const chunks: Chunk[] = [];
  let atoms: Atom[] = [];
  let lit = '';
  let allLit = true;
  let classesOk = true;   // after one unclosed `[`, later ones are literal too (keeps compilation linear)
  const close = () => { chunks.push({ atoms, lit: allLit ? lit : null }); atoms = []; lit = ''; allLit = true; };
  const literal = (ch: string) => {
    const c = fold ? ch.toLowerCase() : ch;
    for (let k = 0; k < c.length; k++) { atoms.push(c.charCodeAt(k)); }
    lit += c;
  };
  for (let i = 0; i < p.length; i++) {
    const c = p[i];
    if (c === '\\' && i + 1 < p.length) { literal(p[++i]); }
    else if (c === '*') { while (p[i + 1] === '*') { i++; } close(); }
    else if (c === '?') { atoms.push(ANY); allLit = false; }
    else if (c === '[' && classesOk) {
      const parsed = parseClass(p, i + 1, fold);
      if (parsed) { atoms.push(parsed.cls); allLit = false; i = parsed.next - 1; }
      else { classesOk = false; literal(c); }
    }
    else { literal(c); }
  }
  close();
  const minLen = chunks.reduce((n, ch) => n + ch.atoms.length, 0);
  return { exact: chunks.length === 1 && chunks[0].lit !== null ? chunks[0].lit : null, chunks, minLen };
}

function chunkAt(ch: Chunk, s: string, pos: number): boolean {
  if (ch.lit !== null) { return s.startsWith(ch.lit, pos); }
  const atoms = ch.atoms;
  for (let k = 0; k < atoms.length; k++) {
    const a = atoms[k];
    const c = s.charCodeAt(pos + k);
    if (typeof a === 'number') { if (a !== ANY && a !== c) { return false; } }
    else if (!classMatches(a, c)) { return false; }
  }
  return true;
}

// One path segment against one pattern segment. `*` is resolved by taking the
// leftmost match of each literal run in turn — optimal for globs, no backtracking.
function segMatch(g: SegGlob, s: string): boolean {
  if (g.exact !== null) { return s === g.exact; }
  const n = s.length;
  if (n < g.minLen) { return false; }
  const cs = g.chunks;
  const last = cs.length - 1;
  if (last === 0) { return n === g.minLen && chunkAt(cs[0], s, 0); }
  const limit = n - cs[last].atoms.length;
  if (!chunkAt(cs[last], s, limit) || !chunkAt(cs[0], s, 0)) { return false; }
  let pos = cs[0].atoms.length;
  for (let k = 1; k < last; k++) {
    const ch = cs[k];
    const m = ch.atoms.length;
    let found = -1;
    if (ch.lit !== null) {
      found = s.indexOf(ch.lit, pos);
      if (found + m > limit) { found = -1; }
    } else {
      for (let at = pos; at + m <= limit; at++) { if (chunkAt(ch, s, at)) { found = at; break; } }
    }
    if (found < 0) { return false; }
    pos = found + m;
  }
  return true;
}

/** One line of an ignore file, compiled once at load time. */
export interface CompiledRule {
  isNeg:    boolean;
  dirOnly:  boolean;                 // trailing slash: matches directories only
  fold:     boolean;                 // case-insensitive (the subject must be lower-cased)
  base:     SegGlob | null;          // no slash in the pattern: matched against the basename at any depth
  segs:     (SegGlob | null)[];      // otherwise one entry per path segment; null = `**`
  minSegs:  number;
  globstar: boolean;
  alt:      CompiledRule | null;     // a second form of the same line (see splitGluedGlobstar); either may match
}

/** Windows and macOS file systems do not distinguish case, and neither does git there. */
export const FOLD_CASE = process.platform === 'win32' || process.platform === 'darwin';

// `**` directly after the literal start of a path pattern, as in `build**/x`,
// means different things in different versions of git:
//   • since git 2.52 (and in the documentation) it is an ordinary `*`:
//     `build*/x`, which matches build/x and build-a/x;
//   • before 2.52 (e.g. the 2.43 of Ubuntu 24.04) the literal start is
//     compared as plain text and only the remainder goes to the glob matcher
//     (dir.c match_pathname), where the `**` then stands at the start and is a
//     real `**/`: buildx and build-a/b/c/x are ignored as well.
// Which git the user runs is unknown, and a file their git keeps out of the
// repository must not be bundled. So an excluding line takes the wider, older
// reading (a superset of the newer one), written as two ordinary patterns:
//   glued   <literal><rest>           the `**/` matched nothing
//   spread  <literal>*/**/<rest>      it matched the segment's tail and any folders
// and a negated line (`!keep**/x`) takes the narrower reading, so it brings
// back only what every git brings back. Either way nothing is bundled that
// either version ignores.
// `p` has no leading slash. Null when the pattern has no such `**`.
function splitGluedGlobstar(p: string): { glued: string; spread: string } | null {
  let n = 0;
  while (n < p.length && p[n] !== '*' && p[n] !== '?' && p[n] !== '[' && p[n] !== '\\') { n++; }
  if (n === 0 || p[n - 1] === '/' || p[n] !== '*' || p[n + 1] !== '*') { return null; }
  // The run of stars must end the pattern or be followed by a slash; after it,
  // further `/**` groups add nothing (`a**/**/b` is `a**/b`).
  let i = n;
  for (;;) {
    let j = i;
    while (p[j] === '*') { j++; }
    if (j - i < 2 || (j < p.length && p[j] !== '/')) { break; }
    while (p[j] === '/') { j++; }
    i = j;
  }
  if (i === n) { return null; }
  const literal = p.slice(0, n);
  const rest = p.slice(i);
  if (!rest) { return { glued: literal + '*', spread: literal + '*/**' }; }
  return { glued: literal + rest, spread: `${literal}*/**/${rest}` };
}

// A pattern that contains a slash: tied to the folder of its ignore file,
// one glob per path segment, `**` segments spanning any number of folders.
function compilePath(p: string, isNeg: boolean, dirOnly: boolean, fold: boolean): CompiledRule | null {
  const segs: (SegGlob | null)[] = [];
  let minSegs = 0;
  let globstar = false;
  for (const part of p.split('/')) {
    if (!part) { continue; }
    if (part === '**') {
      globstar = true;
      if (segs.length === 0 || segs[segs.length - 1] !== null) { segs.push(null); }   // **/**/ = **/
    } else {
      segs.push(compileSegment(part, fold));
      minSegs++;
    }
  }
  if (segs.length === 0) { return null; }
  if (segs.length === 1 && segs[0] === null) { minSegs = 1; }   // `/**`: everything below
  return { isNeg, dirOnly, fold, base: null, segs, minSegs, globstar, alt: null };
}

/**
 * Compiles one gitignore pattern. Returns null only for lines that are not
 * patterns at all (empty, a lone `!` or `/`); no pattern is ever dropped for
 * being long or wildcard-heavy.
 */
export function compilePattern(raw: string, fold: boolean = FOLD_CASE): CompiledRule | null {
  const isNeg = raw.startsWith('!');
  let p = isNeg ? raw.slice(1) : raw;
  let dirOnly = false;
  while (p.endsWith('/')) { dirOnly = true; p = p.slice(0, -1); }
  if (!p) { return null; }

  if (!p.includes('/')) {
    return { isNeg, dirOnly, fold, base: compileSegment(p, fold), segs: [], minSegs: 1, globstar: false, alt: null };
  }
  // A slash at the start or in the middle ties the pattern to the folder of its ignore file.
  const wide = isNeg ? null : splitGluedGlobstar(p[0] === '/' ? p.slice(1) : p);
  if (wide === null) { return compilePath(p, isNeg, dirOnly, fold); }
  const rule = compilePath(wide.glued, isNeg, dirOnly, fold);
  if (rule !== null) { rule.alt = compilePath(wide.spread, isNeg, dirOnly, fold); }
  return rule;
}

// Does the rule match the path segs[from..]? (`from` = depth of the rule's ignore file.)
function pathMatch(r: CompiledRule, segs: string[], from: number): boolean {
  const ps = r.segs;
  const n = segs.length - from;
  const k = ps.length;
  if (!r.globstar) {
    if (k !== n) { return false; }
    for (let i = k - 1; i >= 0; i--) {
      if (!segMatch(ps[i] as SegGlob, segs[from + i])) { return false; }
    }
    return true;
  }
  if (r.minSegs > n) { return false; }
  // `**` spans zero or more whole segments: simulate the positions reachable so far.
  let cur = new Uint8Array(n + 1);
  cur[0] = 1;
  for (let j = 0; j < k; j++) {
    const p = ps[j];
    const next = new Uint8Array(n + 1);
    let any = false;
    if (p === null) {
      if (j === k - 1) {                       // trailing `/**` needs something below
        for (let i = 0; i < n; i++) { if (cur[i]) { return true; } }
        return false;
      }
      let on = false;
      for (let i = 0; i <= n; i++) {
        if (cur[i]) { on = true; }
        if (on) { next[i] = 1; any = true; }
      }
    } else {
      for (let i = 0; i < n; i++) {
        if (cur[i] && segMatch(p, segs[from + i])) { next[i + 1] = 1; any = true; }
      }
    }
    if (!any) { return false; }
    cur = next;
  }
  return cur[n] === 1;
}

/**
 * The rules of the ignore files in one folder, linked to the nearest folder
 * above that has any. Deeper folders win over shallower ones; inside a folder
 * the last matching line wins (.sendtoaiignore after .gitignore).
 */
export interface IgnoreFrame {
  parent: IgnoreFrame | null;
  depth:  number;            // path segments between the workspace root and this folder
  rules:  CompiledRule[];
}

function ruleMatches(r: CompiledRule, name: string, segs: string[], depth: number): boolean {
  return r.base !== null ? segMatch(r.base, name) : pathMatch(r, segs, depth);
}

// git's last_matching_pattern: the first frame (deepest first) with a matching
// line decides. `isDir === undefined` means "unknown" and lets dir-only rules match.
function lastMatch(frame: IgnoreFrame | null, segs: string[], isDir: boolean | undefined): boolean {
  const name = segs[segs.length - 1];
  for (let f = frame; f; f = f.parent) {
    const rules = f.rules;
    for (let i = rules.length - 1; i >= 0; i--) {
      const r = rules[i];
      if (r.dirOnly && isDir === false) { continue; }
      if (ruleMatches(r, name, segs, f.depth) || (r.alt !== null && ruleMatches(r.alt, name, segs, f.depth))) { return !r.isNeg; }
    }
  }
  return false;
}

/** Root-level rules against one path (relPath defaults to the bare name). */
export function matchesGitignore(name: string, rules: CompiledRule[], relPath = '', isDir?: boolean): boolean {
  if (rules.length === 0) { return false; }
  const subject = relPath || name;
  const segs = (rules[0].fold ? subject.toLowerCase() : subject).split('/');
  return lastMatch({ parent: null, depth: 0, rules }, segs, isDir);
}

/** Built-in rules plus one flat list of root-level rules. */
export function shouldIgnore(name: string, isDir: boolean, gitignore: CompiledRule[], relPath = ''): boolean {
  return isSecretName(name, isDir) || matchesGitignore(name, gitignore, relPath, isDir) || isNoiseName(name, isDir);
}

/** True when any folder on the way to `rel` is excluded by the built-ins or the given root-level rules. */
export function isUnderIgnoredDir(rel: string, gitignore: CompiledRule[]): boolean {
  const parts = rel.split('/');
  let prefix = '';
  for (let i = 0; i < parts.length - 1; i++) {
    prefix = prefix ? `${prefix}/${parts[i]}` : parts[i];
    if (shouldIgnore(parts[i], true, gitignore, prefix)) { return true; }
  }
  return false;
}

// ── Reading ignore files ──────────────────────────────────────────────────────

const MAX_IGNORE_BYTES = 256 * 1024;      // of one ignore file that is applied
const MAX_IGNORE_LINES = 2000;
const MAX_IGNORE_FILE_BYTES = 1_000_000;  // larger than this is not an ignore file; never read into memory
const MAX_TOTAL_RULES = 100_000;          // across all ignore files of one scan

/**
 * Splits an ignore file into pattern lines the way git does: CRLF tolerated,
 * blank lines and `#` comments dropped, trailing spaces dropped unless escaped
 * (`\ `). Unlike git, indentation before a pattern is also dropped, so an
 * indented line still excludes what it names.
 */
export function parseIgnoreLines(text: string): string[] {
  const out: string[] = [];
  for (const raw of text.split('\n')) {
    let line = raw.replace(/^[ \t]+/, '');
    let end = line.length;
    while (end > 0) {
      const c = line[end - 1];
      if (c !== ' ' && c !== '\t' && c !== '\r') { break; }
      // keep a space that an odd number of backslashes escapes
      let slashes = 0;
      while (end - 2 - slashes >= 0 && line[end - 2 - slashes] === '\\') { slashes++; }
      if (c === ' ' && slashes % 2 === 1) { break; }
      end--;
    }
    line = line.slice(0, end);
    if (line && line[0] !== '#') { out.push(line); }
  }
  return out;
}

/** Why a path is left out of a bundle. */
export type PathVerdict =
  | 'ok'
  | 'secret'     // built-in secret rule — never bundled, not even on request
  | 'symlink'    // the file or a folder on the way to it is a symbolic link
  | 'builtin'    // built-in noise rule (node_modules, binaries, lock files …)
  | 'ignored';   // .gitignore / .sendtoaiignore / .git/info/exclude

interface DirInfo { types: Map<string, vscode.FileType>; frame: IgnoreFrame | null }

/**
 * The ignore rules of ONE workspace folder. Ignore files are read lazily, one
 * folder at a time, as the walk (or a path lookup) reaches them, and each is
 * scoped to its own folder exactly as git scopes a nested .gitignore.
 */
export class IgnoreIndex {
  /** Ignore rules that could NOT be applied. Shown to the user, never swallowed. */
  readonly warnings: string[] = [];
  private base: IgnoreFrame | null = null;      // .git/info/exclude — lowest precedence
  private rulesLeft = MAX_TOTAL_RULES;
  private readonly dirs = new Map<string, Promise<DirInfo>>();

  private constructor(private readonly rootUri: vscode.Uri, readonly foldCase: boolean) {}

  static async load(rootUri: vscode.Uri, foldCase: boolean = FOLD_CASE): Promise<IgnoreIndex> {
    const index = new IgnoreIndex(rootUri, foldCase);
    const rules = await index.readRules(await index.excludeFile(), '.git/info/exclude', true);
    if (rules.length) { index.base = { parent: null, depth: 0, rules }; }
    return index;
  }

  // Where git keeps this checkout's info/exclude. Normally <root>/.git/info/exclude;
  // in a linked worktree or a submodule `.git` is a one-line file naming the real
  // git directory, and a worktree shares the main repository's exclude file.
  private async excludeFile(): Promise<vscode.Uri> {
    const dotGit = vscode.Uri.joinPath(this.rootUri, '.git');
    const direct = vscode.Uri.joinPath(dotGit, 'info', 'exclude');
    if (this.rootUri.scheme !== 'file') { return direct; }
    const text = async (uri: vscode.Uri) => new TextDecoder().decode(await vscode.workspace.fs.readFile(uri));
    try {
      const stat = await vscode.workspace.fs.stat(dotGit);
      if (stat.type !== vscode.FileType.File || stat.size > 4096) { return direct; }
      const first = (await text(dotGit)).split('\n')[0].trim();
      if (!first.startsWith('gitdir:')) { return direct; }
      const gitDir = path.resolve(this.rootUri.fsPath, first.slice(7).trim());
      let common = gitDir;
      try {
        const rel = (await text(vscode.Uri.file(path.join(gitDir, 'commondir')))).trim();
        if (rel && rel.length <= 4096) { common = path.resolve(gitDir, rel); }
      } catch { /* a submodule has no commondir: its own git directory holds info/ */ }
      return vscode.Uri.file(path.join(common, 'info', 'exclude'));
    } catch { return direct; }
  }

  /** The frame to pass to enter() for the root folder itself. */
  get baseFrame(): IgnoreFrame | null { return this.base; }

  private warn(message: string): void {
    if (!this.warnings.includes(message)) { this.warnings.push(message); }
  }

  private async readRules(uri: vscode.Uri, label: string, optional = false): Promise<CompiledRule[]> {
    let bytes: Uint8Array;
    try {
      const stat = await vscode.workspace.fs.stat(uri);
      if ((stat.type & vscode.FileType.SymbolicLink) !== 0) {
        this.warn(`${label} is a symbolic link and was not followed, so its rules are not applied.`);
        return [];
      }
      if ((stat.type & vscode.FileType.File) === 0) { return []; }
      if (stat.size > MAX_IGNORE_FILE_BYTES) {
        this.warn(`${label} is larger than 1 MB and was not read, so none of its rules are applied.`);
        return [];
      }
      bytes = await vscode.workspace.fs.readFile(uri);
    } catch {
      if (!optional) { this.warn(`${label} could not be read, so its rules are not applied.`); }
      return [];
    }
    let cut = bytes.length > MAX_IGNORE_BYTES;
    const all = new TextDecoder().decode(cut ? bytes.subarray(0, MAX_IGNORE_BYTES) : bytes).split('\n');
    if (cut) { all.pop(); }   // the byte limit fell inside this line: half a pattern is a different pattern
    if (all.length > MAX_IGNORE_LINES) { cut = true; }
    if (cut) {
      this.warn(`${label} is longer than ${MAX_IGNORE_LINES.toLocaleString('en-US')} lines or 256 KB; the rules after that point are not applied.`);
    }
    const lines = parseIgnoreLines(all.slice(0, MAX_IGNORE_LINES).join('\n'));
    if (lines.length > this.rulesLeft) {
      this.warn(`This folder has more than ${MAX_TOTAL_RULES.toLocaleString('en-US')} ignore rules; ${label} and ignore files read after it are not fully applied.`);
      lines.length = this.rulesLeft;
    }
    this.rulesLeft -= lines.length;
    const rules: CompiledRule[] = [];
    for (const line of lines) {
      const rule = compilePattern(line, this.foldCase);
      if (rule) { rules.push(rule); }
    }
    return rules;
  }

  private key(name: string): string { return this.foldCase ? name.toLowerCase() : name; }

  /**
   * Call once per folder with its listing: reads the folder's own ignore files
   * (only when the listing shows them) and returns the frame for its entries.
   * `dirRel` is the folder's path below the root, `depth` its segment count.
   */
  async enter(
    dirUri: vscode.Uri, dirRel: string, depth: number,
    entries: readonly [string, vscode.FileType][], parent: IgnoreFrame | null,
  ): Promise<IgnoreFrame | null> {
    let git: string | undefined;
    let own: string | undefined;
    for (const [name] of entries) {
      if (name.length === 10 && this.key(name) === '.gitignore') { git = name; }
      else if (name.length === 15 && this.key(name) === '.sendtoaiignore') { own = name; }
    }
    if (git === undefined && own === undefined) { return parent; }
    const prefix = dirRel ? dirRel + '/' : '';
    const rules: CompiledRule[] = [];
    for (const file of [git, own]) {
      if (file !== undefined) { rules.push(...await this.readRules(vscode.Uri.joinPath(dirUri, file), prefix + file)); }
    }
    return rules.length ? { parent, depth, rules } : parent;
  }

  /** The path segment to append to `dirSegs` for an entry called `name`. */
  seg(name: string): string { return this.key(name); }

  /**
   * Is the entry `name` of the folder `dirSegs` excluded — by a built-in rule,
   * or by the ignore files in force there (`frame`, from enter())?
   */
  excludes(frame: IgnoreFrame | null, dirSegs: string[], name: string, isDir: boolean): boolean {
    if (isBuiltinIgnored(name, isDir)) { return true; }
    if (frame === null) { return false; }
    dirSegs.push(this.key(name));
    const hit = lastMatch(frame, dirSegs, isDir);
    dirSegs.pop();
    return hit;
  }

  private dir(dirUri: vscode.Uri, dirRel: string, depth: number, parent: IgnoreFrame | null): Promise<DirInfo> {
    let info = this.dirs.get(dirRel);
    if (!info) {
      info = (async () => {
        let entries: [string, vscode.FileType][] = [];
        try { entries = await vscode.workspace.fs.readDirectory(dirUri); } catch { /* gone or unreadable: nothing to learn */ }
        const types = new Map<string, vscode.FileType>();
        for (const [name, type] of entries) { types.set(this.key(name), type); }
        return { types, frame: await this.enter(dirUri, dirRel, depth, entries, parent) };
      })();
      this.dirs.set(dirRel, info);
    }
    return info;
  }

  /**
   * Verdict for one file given by its path below the root (forward slashes).
   * Used where no directory walk runs — Open Tabs, Git Changes, single-file
   * copy — so that those obey exactly the rules the project scan does: every
   * folder on the way is checked, a file below an excluded folder cannot be
   * re-included, and symbolic links are not followed.
   */
  async classify(rel: string): Promise<PathVerdict> {
    const parts = rel.split('/').filter(Boolean);
    if (parts.length === 0 || parts.includes('..')) { return 'ignored'; }
    if (isSecretPath(rel)) { return 'secret'; }
    let dirUri = this.rootUri;
    let dirRel = '';
    let frame = this.base;
    const segs: string[] = [];
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i];
      const info = await this.dir(dirUri, dirRel, i, frame);
      const type = info.types.get(this.key(part));
      if (type !== undefined && (type & vscode.FileType.SymbolicLink) !== 0) { return 'symlink'; }
      // Not in the listing (deleted, or not saved yet): go by its place in the path.
      const isDir = type !== undefined ? (type & vscode.FileType.Directory) !== 0 : i < parts.length - 1;
      // The user's own rules are reported ahead of the built-in noise rules:
      // "you excluded this" matters more to a caller than "this is a .log".
      segs.push(this.key(part));
      if (info.frame !== null && lastMatch(info.frame, segs, isDir)) { return 'ignored'; }
      if (isNoiseName(part, isDir)) { return 'builtin'; }
      dirUri = vscode.Uri.joinPath(dirUri, part);
      dirRel = dirRel ? `${dirRel}/${part}` : part;
      frame = info.frame;
    }
    return 'ok';
  }
}
