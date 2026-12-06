// ── Parsing an AI chat reply into file edits ──────────────────────────────────
// Pure functions, no vscode import, unit-tested in test/extension.test.cjs.
//
// Accepted shapes (every placement observed across GPT, Claude and Gemini):
//   1. Fenced full file, path in the fence info string:   ```ts src/a.ts
//   2. Fenced full file, path on the line just above:     **src/a.ts** / `src/a.ts` / File: src/a.ts
//   3. Fenced full file, path as a first-line comment:    // src/a.ts  |  # src/a.py  |  <!-- a.html -->
//   4. SEARCH/REPLACE blocks (aider / Brud style), inside or outside a fence:
//        src/a.ts
//        <<<<<<< SEARCH
//        old lines
//        =======
//        new lines
//        >>>>>>> REPLACE
// Fences may be ``` or ~~~ and any length >= 3; the closing fence must use the
// same character and be at least as long, so a README containing ``` inside a
// ```` block does not end the block early.
//
// The path is always taken whole, exactly as written (app/blog/[slug]/page.tsx,
// .github/workflows/ci.yml, src/My Component/index.tsx). A path that had to be
// picked out of a sentence is marked `guessed`, and blocks that are plainly
// not file content (a shell command or program output under a file label, a
// unified diff) are skipped.

/**
 * `guessed`: the path was picked out of a sentence ("In `src/a.ts`, change the
 * port:") rather than given as a plain label, so the block may be a snippet,
 * not the whole file. Such a full-file block is never pre-ticked.
 */
export type ReplyEdit =
  | { path: string; kind: 'full'; content: string; truncated?: boolean; guessed?: boolean }
  | { path: string; kind: 'replace'; edits: { search: string; replace: string }[]; guessed?: boolean };

export interface ParseOptions {
  /**
   * Names of the entries directly in the workspace folder, plus the folder's
   * own name. Only needed for names that contain a space: "My App/src/a.ts"
   * can be the path "My App/src/a.ts" or the word "My" followed by
   * "App/src/a.ts", and only the disk can tell which.
   */
  topLevelNames?: ReadonlySet<string>;
}

// Everything here runs on untrusted clipboard text on the extension host, so
// every regex must be linear and every input bounded.
const MAX_LABEL_LINE = 512;
const MAX_PATH_CHARS = 400;

// ── What counts as a file path ───────────────────────────────────────────────
// A path is taken WHOLE, exactly as the reply spells it. Earlier versions
// matched "the first run of word characters ending in an extension", which
// silently cut app/blog/[slug]/page.tsx down to page.tsx and
// .github/workflows/ci.yml to github/workflows/ci.yml, and then wrote the
// wrong file. Nothing below ever returns a part of a token.

/** Words that look like name.ext but are not files, when they stand alone without a directory. */
const NOT_A_FILE = new Set([
  'e.g', 'i.e', 'a.k.a', 'vs.code', '.net', 'asp.net', 'vb.net', 'ado.net', 'ml.net',
  ...['node', 'vue', 'next', 'nuxt', 'react', 'express', 'three', 'd3', 'ember', 'backbone', 'angular', 'alpine',
    'chart', 'p5', 'socket', 'moment', 'day', 'nest', 'solid', 'knockout', 'handlebars', 'mustache', 'require',
    'video', 'highlight', 'prism', 'pdf', 'discord', 'ethers', 'web3', 'electron', 'astro', 'remix', 'ember',
    'meteor', 'gatsby', 'underscore', 'lodash', 'jquery', 'bun', 'deno'].map(n => n + '.js'),
]);

/** File names with no extension that are still unmistakably files (exact spelling). */
const BARE_FILE_NAMES = new Set([
  'Dockerfile', 'Containerfile', 'Makefile', 'makefile', 'GNUmakefile', 'Procfile', 'Gemfile', 'Rakefile', 'Jenkinsfile',
  'Vagrantfile', 'Caddyfile', 'Brewfile', 'Justfile', 'justfile', 'Pipfile', 'Podfile', 'Tiltfile', 'Earthfile',
  'Snakefile', 'LICENSE', 'CODEOWNERS', 'README', 'CHANGELOG', 'NOTICE', 'AUTHORS', 'COPYING',
]);

const EXTENSION_RE = /\.(?:[A-Za-z][A-Za-z0-9+-]{0,15}|7z)$/;

/**
 * True if `p` (already cleaned, forward slashes) can only be a file path.
 * Brackets, parentheses, `+ @ $ ~ #`, non-ASCII letters and a leading dot are
 * all ordinary path characters (Next.js, SvelteKit, Remix, scoped packages,
 * dot-directories). Spaces are accepted only where the caller knows the whole
 * string is one path.
 */
function isPathLike(p: string, spacesOk: boolean): boolean {
  if (!p || p.length > MAX_PATH_CHARS) { return false; }
  if (/[\u0000-\u001f\u007f<>"|?*`\\]/.test(p)) { return false; }
  if (!spacesOk && /\s/.test(p)) { return false; }
  const body = p.replace(/^[A-Za-z]:(?=\/)/, '');            // C:/Users/… keeps its drive until grouping
  if (body.includes(':') || body.endsWith('/')) { return false; }   // URLs, "label: text", directories
  const segs = body.split('/');
  for (let i = 0; i < segs.length; i++) {
    const s = segs[i];
    if (s === '') { if (i === 0) { continue; } return false; }       // leading "/" is fine, "a//b" is not a label
    if (s !== s.trim()) { return false; }
  }
  const base = segs[segs.length - 1];
  const hasDir = segs.length > 1;
  if (base === '.' || base === '..') { return false; }
  if (!hasDir && NOT_A_FILE.has(base.toLowerCase())) { return false; }
  const ext = EXTENSION_RE.exec(base);
  if (ext && ext.index > 0 && base[ext.index - 1] !== '.') { return true; }   // name.ext, .eslintrc.json, users.$id.tsx
  if (/^\.[A-Za-z0-9][\w.-]*$/.test(base)) { return true; }                    // .gitignore, .env.example
  if (BARE_FILE_NAMES.has(base)) { return true; }                              // Dockerfile, docker/Dockerfile
  return hasDir && segs.some(s => /^\.[^.]/.test(s));                          // .husky/pre-commit
}

/** `s` without the leading and trailing characters that are in `chars`. A loop, not a regex: `X+$` backtracks quadratically. */
function trimChars(s: string, chars: string, where: 'both' | 'end' = 'both'): string {
  let a = 0;
  let b = s.length;
  if (where === 'both') { while (a < b && chars.includes(s[a])) { a++; } }
  while (b > a && chars.includes(s[b - 1])) { b--; }
  return s.slice(a, b);
}

/** Strip what surrounds a path in chat text; never touches the inside of it. */
function cleanPath(raw: string): string {
  let t = trimChars(raw.trim(), '`"\'*').trim();
  if (t.length > 2 && t[0] === '_' && t[1] !== '_' && t.endsWith('_')) { t = t.slice(1, -1); }   // _italic_
  t = trimChars(t, ':,;', 'end');                                   // "src/a.ts:"
  t = t.replace(/(?::\d+(?::\d+)?|#L\d+(?:-L?\d+)?)$/, '');         // src/a.ts:12:5, src/a.ts#L10-L20
  if (t.includes('\\')) {
    // With a forward slash present, a backslash before punctuation is a
    // Markdown escape (app/\[slug\]/page.tsx); otherwise it is a Windows separator.
    if (t.includes('/')) { t = t.replace(/\\([[\]()_*$#+~@!-])/g, '$1'); }
    t = t.replace(/\\/g, '/');
  }
  return t;
}

function count(s: string, ch: string): number {
  let n = 0;
  for (let i = 0; i < s.length; i++) { if (s[i] === ch) { n++; } }
  return n;
}

/** One whitespace-free word of prose → the path it holds, or ''. */
function cleanToken(tok: string): string {
  let t = trimChars(cleanPath(tok), '.!?,;:', 'end');
  // Brackets that wrap the word or dangle from the sentence ("(see src/a.ts)")
  // go; brackets that belong to the path ("(dashboard)/page.tsx", "[id].ts") stay.
  for (const [open, close] of [['(', ')'], ['[', ']']] as const) {
    for (let guard = 0; guard < 4; guard++) {
      const opens = count(t, open);
      const closes = count(t, close);
      if (t.startsWith(open) && t.endsWith(close) && opens === 1 && closes === 1) { t = t.slice(1, -1); }
      else if (t.endsWith(close) && closes > opens) { t = t.slice(0, -1); }
      else if (t.startsWith(open) && opens > closes) { t = t.slice(1); }
      else { break; }
      t = trimChars(t, '.!?,;:', 'end');
    }
  }
  return isPathLike(t, false) ? t : '';
}

/**
 * The single path in a short piece of text, and the words left over.
 * Returns null when there is no path or more than one ("rename a.ts to b.ts").
 */
function pathIn(text: string, opts: ParseOptions | undefined): { path: string; rest: string } | null {
  const whole = cleanPath(text);
  if (!whole) { return null; }
  if (!/\s/.test(whole)) {
    const p = cleanToken(whole);
    return p ? { path: p, rest: '' } : null;
  }
  // A path with spaces. Trusted when it visibly starts as a path
  // (src/My Component/index.tsx) or starts with a name that exists on disk.
  if (isPathLike(whole, true)) {
    const firstSeg = whole.split('/', 1)[0];
    const firstWord = whole.split(/\s/, 1)[0];
    if (firstWord.includes('/') || (whole.includes('/') && opts?.topLevelNames?.has(firstSeg))) {
      return { path: whole, rest: '' };
    }
  }
  const words = whole.split(/\s+/);
  let hit = -1;
  let path = '';
  for (let i = 0; i < words.length; i++) {
    const p = cleanToken(words[i]);
    if (!p) { continue; }
    if (hit >= 0) { return null; }
    hit = i;
    path = p;
  }
  if (hit < 0) { return null; }
  words.splice(hit, 1);
  return { path, rest: words.join(' ') };
}

/** Words that may accompany a path on a label line without making it a sentence about the file. */
const LABEL_WORDS = new Set([
  'file', 'filename', 'path', 'updated', 'new', 'modified', 'changed', 'revised', 'fixed', 'full', 'complete', 'final',
  'create', 'created', 'here', 'heres', 'is', 'the', 'your', 'code', 'content', 'contents', 'of', 'for', 'and', 'now',
  'step', 'version', 's',
]);

/** exact: only label words around the path. guessed: a few other words. null: a sentence. */
function classify(found: { path: string; rest: string }, maxRest: number): { path: string; guessed?: boolean } | null {
  const rest = found.rest.trim();
  const words = rest.toLowerCase().match(/[\p{L}_]+/gu) ?? [];
  if (words.every(w => LABEL_WORDS.has(w))) { return { path: found.path }; }
  return rest.length <= maxRest ? { path: found.path, guessed: true } : null;
}

/**
 * A line that names one file: `src/a.ts`, **src/a.ts**, ### src/a.ts,
 * File: src/a.ts, "Updated `src/a.ts`:". Prose that merely mentions a file is
 * not a label; a short phrase around the path is kept but marked `guessed`.
 */
function parseLabel(line: string, opts?: ParseOptions): { path: string; guessed?: boolean } | null {
  if (line.length > MAX_LABEL_LINE) { return null; }   // a real path label is never this long
  const t = line.trim();
  if (!t) { return null; }

  // A path in a code span is the most deliberate spelling there is.
  if (t.includes('`')) {
    const hits: { path: string; rest: string }[] = [];
    let outside = '';
    let last = 0;
    for (const m of t.matchAll(/`([^`]+)`/g)) {
      const r = pathIn(m[1], opts);
      outside += t.slice(last, m.index) + ' ';
      if (r) { hits.push(r); } else { outside += m[1] + ' '; }   // `npm test` counts as prose
      last = (m.index ?? 0) + m[0].length;
    }
    outside += t.slice(last);
    if (hits.length > 1) { return null; }
    if (hits.length === 1) {
      // Another path outside the span makes the line ambiguous ("copy a.ts to `b.ts`").
      if (outside.split(/\s+/).some(w => cleanToken(w))) { return null; }
      return classify({ path: hits[0].path, rest: hits[0].rest + ' ' + outside }, 24);
    }
  }

  const plain = t
    .replace(/^(?:>\s*)+/, '')                    // block quote
    .replace(/^#{1,6}\s+/, '')                    // heading
    .replace(/^(?:[-+*]|\d{1,3}[.)])\s+/, '')     // list item
    .replace(/[*`]+/g, ' ')                       // bold / italic markers
    .trim()
    .replace(/^(?:file|filename|path)\s*:\s*/i, '');
  const found = pathIn(plain, opts);
  return found ? classify(found, 24) : null;
}

/** Back-compat export: the path a short label-like string names, or ''. */
export function extractPathToken(s: string): string {
  return parseLabel(s)?.path ?? '';
}

// ── Fence info strings ───────────────────────────────────────────────────────
const KNOWN_LANGS = new Set([
  'typescript', 'javascript', 'python', 'json', 'jsonc', 'yaml', 'html', 'css', 'scss', 'bash', 'shell', 'sql',
  'dockerfile', 'makefile', 'c', 'c++', 'c#', 'f#', 'java', 'go', 'rust', 'ruby', 'php', 'swift', 'kotlin', 'tsx',
  'jsx', 'toml', 'xml', 'markdown', 'text', 'diff', 'powershell', 'vue', 'svelte', 'scala', 'dart', 'lua', 'perl',
  'r', 'objective-c', 'graphql', 'terraform', 'hcl', 'ini', 'nginx', 'plaintext',
]);

/** A fence language id: lower-case word, or a well-known name in any case. Never contains "." or "/". */
function isLang(tok: string): boolean {
  return /^[a-z][a-z0-9+#_-]{0,19}$/.test(tok) || KNOWN_LANGS.has(tok.toLowerCase());
}

const INFO_ATTR_RE = /(?:^|[\s{,])(?:title|filename|file|path|name)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s,}]+))/i;

/** ```ts src/a.ts · ```src/a.ts · ```ts:src/a.ts · ```ts title="src/a.ts" · ```tsx src/a.ts (new file) */
function parseFenceInfo(raw: string, opts?: ParseOptions): { lang: string; path: string; guessed?: boolean } {
  const info = raw.trim();
  if (!info || info.length > MAX_LABEL_LINE) { return { lang: '', path: '' }; }
  // "my notes/todo.md" reads as language "my" + path, unless "my notes" is on disk.
  const whole = cleanPath(info);
  if (/\s/.test(whole) && opts?.topLevelNames?.has(whole.split('/', 1)[0]) && whole.includes('/') && isPathLike(whole, true)) {
    return { lang: '', path: whole };
  }
  const sp = info.search(/\s/);
  let first = sp < 0 ? info : info.slice(0, sp);
  let rest = sp < 0 ? '' : info.slice(sp + 1).trim();
  let lang = '';
  const colon = first.indexOf(':');
  if (isLang(first)) { lang = first.toLowerCase(); first = ''; }
  else if (colon > 0 && isLang(first.slice(0, colon))) {             // ```ts:src/a.ts
    lang = first.slice(0, colon).toLowerCase();
    rest = (first.slice(colon + 1) + ' ' + rest).trim();
    first = '';
  }

  const attr = INFO_ATTR_RE.exec(info);
  if (attr) {
    const p = cleanPath(attr[1] ?? attr[2] ?? attr[3] ?? '');
    if (isPathLike(p, true)) { return { lang, path: p }; }
  }
  if (first) {                                                       // no language: the info string is the path
    const found = pathIn(info, opts);
    const c = found && classify(found, MAX_LABEL_LINE);
    return c ? { lang, ...c } : { lang, path: '' };
  }
  if (!rest) { return { lang, path: '' }; }                          // ```bash, ```dockerfile
  // After a language id the rest is the path, spaces and all
  // (```tsx src/components/Button (copy).tsx); failing that, one path among
  // a few label words (```ts src/a.ts (new file)).
  const tail = cleanPath(rest.replace(/^(?:\/\/+|#+|--+|[-–—|])\s*/, ''));
  if (isPathLike(tail, true) && (!/\s/.test(tail) || tail.split(/\s/, 1)[0].includes('/')
    || opts?.topLevelNames?.has(tail.split('/', 1)[0]))) {
    return { lang, path: tail };
  }
  const found = pathIn(tail, opts);
  const c = found && classify(found, MAX_LABEL_LINE);
  return c ? { lang, ...c } : { lang, path: '' };
}

// ── Blocks that are not file content ─────────────────────────────────────────
const TRANSCRIPT_LANGS = new Set(['console', 'terminal', 'output', 'stdout', 'shell-session', 'shellsession', 'sh-session', 'log', 'logs']);
const SHELL_LANGS = new Set(['bash', 'sh', 'shell', 'zsh', 'fish', 'ksh', 'powershell', 'pwsh', 'ps1', 'cmd', 'bat', 'batch', 'dos']);
const MARKDOWN_LANGS = new Set(['md', 'markdown', 'mdx']);
const HASH_IS_NOT_A_COMMENT = new Set(['css', 'scss', 'sass', 'less', 'md', 'markdown', 'mdx', 'html', 'c', 'cpp', 'c++', 'h', 'hpp', 'objc', 'objective-c', 'cs', 'csharp', 'c#']);

/**
 * A path taken from the line ABOVE a fence is only a guess that the block is
 * that file. "Then update config.json:" followed by ```bash npm run migrate```
 * is a command to run, not the new config.json.
 */
function langFitsLabel(lang: string, p: string): boolean {
  const base = p.slice(p.lastIndexOf('/') + 1);
  const dot = base.lastIndexOf('.');
  const ext = dot > 0 ? base.slice(dot + 1).toLowerCase() : '';
  if (TRANSCRIPT_LANGS.has(lang)) { return ['log', 'txt', 'out'].includes(ext); }
  if (SHELL_LANGS.has(lang)) {
    return ext === '' || ['sh', 'bash', 'zsh', 'fish', 'ksh', 'ps1', 'psm1', 'psd1', 'bat', 'cmd', 'command'].includes(ext);
  }
  return true;
}

/** A unified diff describes changes to a file; writing it out as the file would destroy the file. */
function isUnifiedDiff(lang: string, body: string[], p: string): boolean {
  if (/\.(?:diff|patch)$/i.test(p)) { return false; }
  if (lang === 'diff' || lang === 'patch' || lang === 'udiff') { return true; }
  const first = body.find(l => l.trim() !== '') ?? '';
  return /^(?:diff --git |Index: |--- \S|@@ -\d)/.test(first) && body.some(l => /^@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@/.test(l));
}

// ── "… existing code …" placeholders ─────────────────────────────────────────
const COMMENT_OPEN_RE = /^(?:\{\/\*+|\/\/+|\/\*+|<!--|#+|--|;+|\*)/;
const ELISION_WORDS = '(?:existing|rest|unchanged|remaining|remainder|other|previous|same as|omitted|your|snip|truncated|as before)';
const ELIDED_AFTER_DOTS_RE = new RegExp(`^[\\[(]?\\s*(?:\\.{3,}|…)\\s*[\\[(]?\\s*${ELISION_WORDS}\\b`, 'i');
const ELIDED_BRACKETED_RE = new RegExp(`^[\\[(]\\s*${ELISION_WORDS}\\b`, 'i');
const ELIDED_SENTENCE_RE = /^(?:\(?unchanged\)?$|(?:the )?rest of (?:the|this|your) (?:file|code|class|component|function|module|implementation)\b)|\b(?:remains?|stays?|is|are) (?:unchanged|the same|as before|as is)\b/i;
const ELIDED_TRAILING_DOTS_RE = new RegExp(`^${ELISION_WORDS}\\b.{0,60}(?:\\.{3,}|…)$`, 'i');      // "// existing imports..."
// Without a comment marker "...rest" can be real code (a spread), so more words must follow.
const ELIDED_BARE_RE = new RegExp(`^(?:\\.{3,}|…)\\s*${ELISION_WORDS}\\s+\\S`, 'i');

/** One line that stands in for code the model left out. Linear: anchored patterns on a bounded line. */
function isElisionLine(line: string): boolean {
  if (line.length > 300) { return false; }
  let t = line.trim();
  if (!t) { return false; }
  const open = COMMENT_OPEN_RE.exec(t);
  if (!open) { return ELIDED_BARE_RE.test(t); }
  t = t.slice(open[0].length).trim();
  for (const close of ['}', '*/', '-->']) { if (t.endsWith(close)) { t = t.slice(0, -close.length).trim(); } }
  if (/^(?:\.{3,}|…)$/.test(t)) { return true; }                      // "// ..."  "/* … */"
  return ELIDED_AFTER_DOTS_RE.test(t) || ELIDED_BRACKETED_RE.test(t) || ELIDED_SENTENCE_RE.test(t) || ELIDED_TRAILING_DOTS_RE.test(t);
}

/**
 * Why a "whole file" block from an AI reply is probably only a fragment, or
 * undefined if it looks complete. `current` is the file's present text when it
 * exists. Used to keep such blocks unticked: applying one would replace a
 * whole file with a snippet.
 */
export function looksPartial(content: string, current?: string): string | undefined {
  const rows = content.split('\n');
  if (rows.some(isElisionLine)) { return 'has a "… existing code …" placeholder, so it is not the whole file'; }
  if (current === undefined) { return undefined; }
  const lines = (t: string) => t.split('\n').filter(l => l.trim()).length;
  const before = lines(current);
  const after = rows.filter(l => l.trim()).length;
  if (before >= 10 && after < before * 0.5) {
    return `much shorter than the current file (${before} → ${after} lines), so it looks like a fragment`;
  }
  return undefined;
}

/**
 * The text to write for a file: a reply's fenced block never ends with a line
 * break, so one is added back when the file it replaces ended with one, and
 * for a new file. A file that had no final line break keeps none.
 */
export function withFinalNewline(next: string, current: string | undefined): string {
  if (next === '' || next.endsWith('\n')) { return next; }
  return current === undefined || current === '' || current.endsWith('\n') ? next + '\n' : next;
}

// Recognises `// src/a.ts`, `# src/a.py`, `<!-- src/a.html -->`, a CSS block comment, `-- a.sql`
function commentPath(line: string, lang: string): string {
  if (line.length > MAX_LABEL_LINE) { return ''; }
  // Peel the comment markers with anchored, single-pass regexes (no nested
  // optional groups, so no catastrophic backtracking), then require the whole
  // remainder to be one path: "#app.dark," is a selector, not a label.
  let t = line.trim();
  const open = t.match(/^(?:\/\/|#|--|<!--|\/\*)/);
  if (!open) { return ''; }
  if (open[0] === '#' && HASH_IS_NOT_A_COMMENT.has(lang)) { return ''; }
  t = t.slice(open[0].length).trim();
  t = t.replace(/(?:-->|\*\/)$/, '').trim();
  t = t.replace(/^(?:file|path)[ \t]*:/i, '').trim();
  if (!t || /\s/.test(t)) { return ''; }
  const p = t.replace(/\\/g, '/');
  return isPathLike(p, false) ? p : '';
}

const SR_OPEN = /^\s*<{5,9} *SEARCH\s*$/;
const SR_MID = /^\s*={5,9}\s*$/;
const SR_CLOSE = /^\s*>{5,9} *REPLACE\s*$/;

/**
 * For every line index, the index of the next ======= / >>>>>>> REPLACE line
 * at or after it. Lets an unterminated SEARCH block be rejected in O(1): a
 * hostile reply that opens thousands of blocks and closes none used to rescan
 * to the end of the text for each one.
 */
interface SrIndex { mid: Int32Array; close: Int32Array }
function buildSrIndex(lines: string[]): SrIndex {
  const n = lines.length;
  const mid = new Int32Array(n + 1);
  const close = new Int32Array(n + 1);
  mid[n] = n;
  close[n] = n;
  for (let i = n - 1; i >= 0; i--) {
    mid[i] = SR_MID.test(lines[i]) ? i : mid[i + 1];
    close[i] = SR_CLOSE.test(lines[i]) ? i : close[i + 1];
  }
  return { mid, close };
}

function parseSearchReplace(lines: string[], start: number, index?: SrIndex): { edits: { search: string; replace: string }[]; end: number } | null {
  const edits: { search: string; replace: string }[] = [];
  let i = start;
  let idx = index;
  while (i < lines.length) {
    while (i < lines.length && lines[i].trim() === '') { i++; }
    if (i >= lines.length || !SR_OPEN.test(lines[i])) { break; }
    idx ??= buildSrIndex(lines);
    const mid = idx.mid[i + 1];
    if (mid >= lines.length) { return null; }
    const close = idx.close[mid + 1];
    if (close >= lines.length) { return null; }
    edits.push({ search: lines.slice(i + 1, mid).join('\n'), replace: lines.slice(mid + 1, close).join('\n') });
    i = close + 1;
  }
  return edits.length ? { edits, end: i } : null;
}

export function parseReply(text: string, opts?: ParseOptions): ReplyEdit[] {
  const out: ReplyEdit[] = [];
  const lines = text.split(/\r?\n/);
  let pending: { path: string; guessed?: boolean } | null = null;
  let rawIndex: SrIndex | undefined;   // built once, on the first unfenced SEARCH line

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const fence = line.match(/^\s*(`{3,}|~{3,})(.*)$/);
    if (fence) {
      const mark = fence[1];
      const closeRe = new RegExp(`^\\s*${mark[0] === '`' ? '`' : '~'}{${mark.length},}\\s*$`);
      const info = parseFenceInfo(fence[2], opts);
      let p = info.path;
      let guessed = info.guessed === true;
      let fromLabel = false;
      if (!p && pending) { p = pending.path; guessed = pending.guessed === true; fromLabel = true; }
      i++;
      const buf: string[] = [];
      // A Markdown file usually contains fenced examples of its own. Inside a
      // Markdown block, a fence that carries a language (```bash) opens an
      // inner block and the next bare fence closes that one, not the file.
      // Without this, README.md was cut off at its first code example.
      const markdown = MARKDOWN_LANGS.has(info.lang) || /\.(?:md|mdx|markdown)$/i.test(p);
      const innerOpenRe = markdown ? new RegExp(`^\\s*${mark[0] === '`' ? '`' : '~'}{${mark.length},}\\s*[^\\s\`~]`) : null;
      let depth = 0;
      for (; i < lines.length; i++) {
        if (closeRe.test(lines[i])) { if (depth === 0) { break; } depth--; }
        else if (innerOpenRe?.test(lines[i])) { depth++; }
        buf.push(lines[i]);
      }
      const truncated = i >= lines.length;   // reply cut off before the closing fence
      pending = null;

      // Path as a first-line comment, or a bare path line right before SEARCH/REPLACE
      let body = buf;
      const first = body.findIndex(l => l.trim() !== '');
      if (first >= 0) {
        const cp = commentPath(body[first], info.lang);
        if (cp && (!p || cp === p)) { p = cp; guessed = false; fromLabel = false; body = body.slice(first + 1); }
        else if (!p) {
          const nextIsSR = body.slice(first + 1).find(l => l.trim() !== '');
          const bare = nextIsSR && SR_OPEN.test(nextIsSR) ? parseLabel(body[first], opts) : null;
          if (bare) { p = bare.path; guessed = bare.guessed === true; body = body.slice(first + 1); }
        }
      }
      if (!p) { continue; }

      const sr = parseSearchReplace(body, 0);
      if (sr) { out.push({ path: p, kind: 'replace', edits: sr.edits, ...(guessed ? { guessed: true } : {}) }); continue; }
      if (isUnifiedDiff(info.lang, body, p)) { continue; }
      if (fromLabel && !langFitsLabel(info.lang, p)) { continue; }
      out.push({ path: p, kind: 'full', content: body.join('\n'), ...(truncated ? { truncated: true } : {}), ...(guessed ? { guessed: true } : {}) });
      continue;
    }

    // Raw SEARCH/REPLACE outside a fence, path on the label line above
    if (pending && SR_OPEN.test(line)) {
      rawIndex ??= buildSrIndex(lines);
      const sr = parseSearchReplace(lines, i, rawIndex);
      if (sr) {
        out.push({ path: pending.path, kind: 'replace', edits: sr.edits, ...(pending.guessed ? { guessed: true } : {}) });
        i = sr.end - 1;
        pending = null;
        continue;
      }
    }

    if (line.trim() === '') { continue; } // blank lines keep a pending label alive
    pending = parseLabel(line, opts);     // prose ("e.g.", "Node.js") never becomes a target
  }
  return out;
}

// ── Grouping edits per file ──────────────────────────────────────────────────
// Untrusted input rules: a path may never leave the workspace. An absolute or
// machine-specific path (C:/Users/me/proj/src/a.ts, /home/me/proj/src/a.ts) is
// relativised when it contains the workspace folder name and DROPPED
// otherwise: /etc/cron.d/job.sh must not become <workspace>/etc/cron.d/job.sh.
// A full-file block supersedes SEARCH/REPLACE blocks that came before it for
// the same path; SEARCH/REPLACE blocks after a full-file block are applied on
// top of it.
export interface GroupedEdit { full?: string; truncated?: boolean; guessed?: boolean; sr: { search: string; replace: string }[] }

export interface GroupOptions {
  /** The workspace file system tells Utils.ts and utils.ts apart (Linux). Default: it does not. */
  caseSensitive?: boolean;
  /**
   * The workspace folder contains a directory with the folder's own name (a
   * Python package inside a repo of the same name: requests/requests/api.py).
   * Then "requests/api.py" is a real relative path and is left alone;
   * otherwise a leading "<folder name>/" is the model repeating the project
   * name and is removed.
   */
  hasSameNameDir?: boolean;
}

export function groupReplyEdits(edits: ReplyEdit[], folderName: string, opts: GroupOptions = {}): Map<string, GroupedEdit> {
  const byPath = new Map<string, GroupedEdit & { path: string }>();
  for (const e of edits) {
    const raw = e.path.replace(/\\/g, '/');
    const absolute = /^(?:[A-Za-z]:)?\//.test(raw) || raw.startsWith('~/');
    let p = raw.replace(/^[A-Za-z]:/, '').replace(/^~(?=\/)/, '');
    if (absolute) {
      const marker = '/' + folderName + '/';
      const idx = folderName ? p.indexOf(marker) : -1;
      if (idx < 0) { continue; }                      // somewhere else on some machine: not ours to write
      p = p.slice(idx + marker.length);
    } else {
      p = p.replace(/^(?:\.\/)+/, '');
      if (folderName && !opts.hasSameNameDir && p.startsWith(folderName + '/')) { p = p.slice(folderName.length + 1); }
    }
    const norm = p.split('/').filter(s => s && s !== '.').join('/');
    if (!norm || norm.split('/').includes('..') || /^[A-Za-z]:/.test(norm)) { continue; }
    const key = opts.caseSensitive ? norm : norm.toLowerCase();
    const entry = byPath.get(key) ?? { sr: [], path: norm };   // first spelling wins for case-variant duplicates
    if (e.kind === 'full') {
      entry.full = e.content;
      entry.truncated = e.truncated;
      if (e.guessed) { entry.guessed = true; } else { delete entry.guessed; }
      entry.sr = [];
    } else { entry.sr.push(...e.edits); }
    byPath.set(key, entry);
  }
  // key by the display path, not the dedupe key
  const out = new Map<string, GroupedEdit>();
  for (const v of byPath.values()) { const { path, ...rest } = v; out.set(path, rest); }
  return out;
}

/** Back-compat: only the full-file blocks. */
export function parseFileBlocks(text: string): { path: string; content: string }[] {
  return parseReply(text).flatMap(e => e.kind === 'full' ? [{ path: e.path, content: e.content }] : []);
}

// ── Applying SEARCH/REPLACE edits ────────────────────────────────────────────
// Exact match first. Otherwise match line-by-line with trailing whitespace and
// CRLF differences ignored, which is where models most often drift. A search
// that matches nowhere or in more than one place is reported, not guessed.
export interface ApplyResult { content: string; applied: number; failed: string[] }

export function applySearchReplace(original: string, edits: { search: string; replace: string }[]): ApplyResult {
  const eol = original.includes('\r\n') ? '\r\n' : '\n';
  let text = original;
  let applied = 0;
  const failed: string[] = [];

  for (const { search, replace } of edits) {
    if (search === '') { failed.push('empty SEARCH block'); continue; }
    const srch = search.replace(/\r\n/g, '\n');
    const repl = replace.replace(/\r\n/g, '\n').split('\n').join(eol);

    // 1. exact (after normalising the reply's EOLs to the file's)
    const exact = srch.split('\n').join(eol);
    const first = text.indexOf(exact);
    if (first >= 0 && text.indexOf(exact, first + 1) < 0) {
      text = text.slice(0, first) + repl + text.slice(first + exact.length);
      applied++;
      continue;
    }
    if (first >= 0) { failed.push(`ambiguous (matches more than once): ${srch.split('\n')[0]}`); continue; }

    // 2. tolerant: compare lines with trailing whitespace trimmed
    const fileLines = text.split(eol);
    const want = srch.split('\n').map(l => l.trimEnd());
    const hits: number[] = [];
    for (let i = 0; i + want.length <= fileLines.length; i++) {
      let ok = true;
      for (let j = 0; j < want.length; j++) {
        if (fileLines[i + j].trimEnd() !== want[j]) { ok = false; break; }
      }
      if (ok) { hits.push(i); }
    }
    if (hits.length === 1) {
      fileLines.splice(hits[0], want.length, ...repl.split(eol));
      text = fileLines.join(eol);
      applied++;
    } else if (hits.length === 0) {
      failed.push(`not found: ${want[0] || '(blank)'}`);
    } else {
      failed.push(`ambiguous (matches ${hits.length} times): ${want[0]}`);
    }
  }
  return { content: text, applied, failed };
}

/** The instruction appended to every bundle so replies come back in a shape we can apply. */
export const REPLY_FORMAT_INSTRUCTION = [
  'HOW TO REPLY WITH CODE CHANGES (they can then be applied to the project automatically):',
  '- For each changed file, give the COMPLETE file in one fenced block whose opening line is',
  '  ```<language> <path>   for example   ```ts src/app.ts   (paths relative to the project root above).',
  '- Or use SEARCH/REPLACE blocks for small edits:',
  '  src/app.ts',
  '  <<<<<<< SEARCH',
  '  exact existing lines',
  '  =======',
  '  replacement lines',
  '  >>>>>>> REPLACE',
  '- Never shorten a full-file block with "... existing code ..." or similar.',
].join('\n');
