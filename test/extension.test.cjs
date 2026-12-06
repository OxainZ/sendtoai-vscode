require('./vscode-stub.cjs');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { extractPathToken, parseFileBlocks } = require('../out/extension.js');
const { estimateCost } = require('../out/costEstimator.js');

test('extractPathToken strips markdown and normalises backslashes', () => {
  assert.equal(extractPathToken('**src/a.ts**'), 'src/a.ts');
  assert.equal(extractPathToken('`lib\\util.py`'), 'lib/util.py');
  assert.equal(extractPathToken('File: src/index.tsx'), 'src/index.tsx');
  assert.equal(extractPathToken('ts src/a.ts'), 'src/a.ts');
  assert.equal(extractPathToken('plain words only'), '');
});

test('parseFileBlocks reads the path from the fence info string', () => {
  const reply = 'Here you go:\n```ts src/a.ts\nexport const a = 1;\n```\n';
  assert.deepEqual(parseFileBlocks(reply), [{ path: 'src/a.ts', content: 'export const a = 1;' }]);
});

test('parseFileBlocks reads a label line above the fence, even across a blank line', () => {
  const reply = '**src/b.ts**\n\n```ts\nconst b = 2;\n```\n';
  assert.deepEqual(parseFileBlocks(reply), [{ path: 'src/b.ts', content: 'const b = 2;' }]);
});

test('parseFileBlocks never turns prose like "e.g." or "Node.js" into a target file', () => {
  const reply = 'Install it with npm, e.g. on Node.js 20.\n```bash\nnpm install\n```\n';
  assert.deepEqual(parseFileBlocks(reply), [], 'unlabelled shell block is not a file');
});

test('parseFileBlocks forgets a label once prose intervenes', () => {
  const reply = '`src/c.ts`\nNow run the tests, which should pass.\n```bash\nnpm test\n```\n';
  assert.deepEqual(parseFileBlocks(reply), []);
});

test('estimateCost uses 2026 list prices and the Haiku long-prompt tier', () => {
  const small = estimateCost(10_000);
  assert.equal(small.haiku, '$0.001');
  assert.equal(small.sonnet, '$0.020');
  assert.equal(small.opus, '$0.040');
  const big = estimateCost(200_000);
  assert.equal(big.haiku, '$0.100', '200K tokens at $0.50/M');
  assert.equal(big.opus, '$0.800');
});

const { cacheSignature, cacheIsAuthentic } = require('../out/extension.js');

test('license cache signature detects tampering and rejects unsigned caches', () => {
  const secret = 'abc123';
  const c = { key: 'AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE', valid: false, checkedAt: 1000, lastValidAt: 0 };
  const signed = { ...c, sig: cacheSignature(secret, c) };
  assert.equal(cacheIsAuthentic(secret, signed), true);
  assert.equal(cacheIsAuthentic(secret, { ...signed, valid: true }), false, 'flipping valid must invalidate');
  assert.equal(cacheIsAuthentic(secret, { ...signed, checkedAt: 9_999_999_999 }), false, 'future timestamp must invalidate');
  assert.equal(cacheIsAuthentic('other', signed), false, 'different secret');
  assert.equal(cacheIsAuthentic(secret, c), false, 'unsigned cache is never trusted');
});

const { hasVerdict } = require('../out/extension.js');

test('only a real license API answer counts as a verdict on the key', () => {
  assert.equal(hasVerdict({ valid: true, meta: { product_id: 926714 } }, 'valid'), true);
  assert.equal(hasVerdict({ valid: false, error: 'license_key not found.' }, 'valid'), true, 'a refusal is a verdict');
  assert.equal(hasVerdict({ activated: false, error: 'activation limit' }, 'activated'), true);
  // What a retired or replaced endpoint would send: never a reason to drop Pro.
  assert.equal(hasVerdict({ message: 'Not Found' }, 'valid'), false);
  assert.equal(hasVerdict({ errors: [{ status: '410', title: 'Gone' }] }, 'valid'), false);
  assert.equal(hasVerdict({ valid: 'false' }, 'valid'), false, 'wrong type is not a verdict');
  assert.equal(hasVerdict({ valid: true }, 'activated'), false);
  assert.equal(hasVerdict(null, 'valid'), false);
  assert.equal(hasVerdict([], 'valid'), false);
  assert.equal(hasVerdict('gone', 'activated'), false);
});

const { parseReply, applySearchReplace } = require('../out/reply.js');

test('parseReply: long fences, tilde fences, first-line comment paths', () => {
  const reply = [
    'Here is the README:', '', '````markdown README.md', '# Title', '', '```js', 'inner fence stays', '```', '````', '',
    '~~~python', '# src/app.py', 'print(1)', '~~~', '',
    '```css', '/* styles/main.css */', 'body { margin: 0 }', '```',
  ].join('\n');
  const edits = parseReply(reply);
  assert.deepEqual(edits.map(e => [e.path, e.kind]), [['README.md', 'full'], ['src/app.py', 'full'], ['styles/main.css', 'full']]);
  assert.equal(edits[0].content, '# Title\n\n```js\ninner fence stays\n```', 'inner triple fence must not close a quad fence');
  assert.equal(edits[1].content, 'print(1)', 'comment path line is stripped');
});

test('parseReply: SEARCH/REPLACE inside a fence and raw with a label line', () => {
  const reply = [
    '```', 'src/a.ts', '<<<<<<< SEARCH', 'const a = 1;', '=======', 'const a = 2;', '>>>>>>> REPLACE', '```', '',
    '**src/b.ts**', '<<<<<<< SEARCH', 'old', '=======', 'new', '>>>>>>> REPLACE', '',
    'And prose mentioning Node.js afterwards.',
  ].join('\n');
  const edits = parseReply(reply);
  assert.deepEqual(edits, [
    { path: 'src/a.ts', kind: 'replace', edits: [{ search: 'const a = 1;', replace: 'const a = 2;' }] },
    { path: 'src/b.ts', kind: 'replace', edits: [{ search: 'old', replace: 'new' }] },
  ]);
});

test('applySearchReplace: exact, whitespace/CRLF tolerant, not-found and ambiguous are reported', () => {
  const file = 'function a() {\r\n  return 1;  \r\n}\r\nfunction b() {\r\n  return 1;  \r\n}\r\n';
  const r1 = applySearchReplace(file, [{ search: 'function a() {\n  return 1;\n}', replace: 'function a() {\n  return 42;\n}' }]);
  assert.equal(r1.applied, 1); assert.deepEqual(r1.failed, []);
  assert.ok(r1.content.startsWith('function a() {\r\n  return 42;\r\n}'), 'keeps the file\'s CRLF endings');
  const r2 = applySearchReplace(file, [{ search: '  return 1;', replace: '  return 2;' }]);
  assert.equal(r2.applied, 0); assert.match(r2.failed[0], /ambiguous/);
  const r3 = applySearchReplace(file, [{ search: 'nothing like this', replace: 'x' }]);
  assert.equal(r3.applied, 0); assert.match(r3.failed[0], /not found/);
});

const { groupReplyEdits } = require('../out/reply.js');

test('groupReplyEdits: relativises machine paths, drops escapes, composes full + SEARCH/REPLACE, flags truncation', () => {
  const g = groupReplyEdits([
    { path: 'C:/Users/me/proj/src/a.ts', kind: 'full', content: 'x' },        // a path from someone's machine that contains the folder name
    { path: 'src/a.ts', kind: 'replace', edits: [{ search: 'x', replace: 'y' }] },
    { path: '../etc/passwd', kind: 'full', content: 'nope' },
    { path: './src/b.ts', kind: 'full', content: 'b', truncated: true },
    { path: 'SRC/B.ts', kind: 'replace', edits: [{ search: 'b', replace: 'c' }] },
  ], 'proj');
  assert.deepEqual([...g.keys()], ['src/a.ts', 'src/b.ts']);
  assert.deepEqual(g.get('src/a.ts'), { full: 'x', truncated: undefined, sr: [{ search: 'x', replace: 'y' }] });
  assert.equal(g.get('src/b.ts').truncated, true, 'truncated flag survives');
  assert.equal(g.get('src/b.ts').sr.length, 1, 'case-variant path merged');
});

test('parseReply flags a reply cut off before the closing fence', () => {
  const edits = parseReply('```ts src/a.ts\nconst a = 1;\n// and then the chat ended');
  assert.equal(edits.length, 1);
  assert.equal(edits[0].truncated, true);
});

test('reply parsing stays fast on adversarial input', () => {
  const evil = '```\n// ' + ' '.repeat(20000) + 'x*\n```\n' + 'a'.repeat(200000) + '.ts\n';
  const t0 = Date.now();
  parseReply(evil);
  assert.ok(Date.now() - t0 < 500, 'must not take seconds on long/odd lines');
});

// ── Apply AI Reply writes the file the reply names (3.18.0 wrote page.tsx for app/blog/[slug]/page.tsx) ──
const paths = (reply, folder = 'proj', parseOpts, groupOpts) => [...groupReplyEdits(parseReply(reply, parseOpts), folder, groupOpts).keys()];

test('a path is taken whole: brackets, parentheses, + @ $ ~ #, accents, spaces and leading dots survive', () => {
  const named = [
    'app/blog/[slug]/page.tsx', 'app/(dashboard)/users/[id]/page.tsx', 'src/routes/+page.svelte',
    'src/routes/blog/[slug]/+page.server.ts', 'packages/@acme/ui/src/index.ts', 'app/routes/users.$id.tsx',
    'src/módulo/índice.ts', 'docs/[lang]/README.md', 'src/components/Button (copy).tsx', 'pages/api/[...nextauth].ts',
    'src/C#/Program.cs', 'lib/a+b.js', 'src/~utils/x.ts', 'src/__init__.py', 'src/My Component/index.tsx',
    '.github/workflows/ci.yml', '.vscode/settings.json', '.eslintrc.json', '.gitlab-ci.yml', '.storybook/main.ts',
    '.husky/pre-commit', '.env.example', '.gitignore', 'Dockerfile', 'Makefile', 'src/Dockerfile', 'LICENSE',
  ];
  for (const p of named) {
    assert.deepEqual(paths('```ts ' + p + '\ncode\n```\n'), [p], `fence info: ${p}`);
    assert.deepEqual(paths('**' + p + '**\n\n```ts\ncode\n```\n'), [p], `bold label: ${p}`);
    assert.deepEqual(paths('`' + p + '`\n```ts\ncode\n```\n'), [p], `code-span label: ${p}`);
    assert.deepEqual(paths('### ' + p + '\n\n```\ncode\n```\n'), [p], `heading label: ${p}`);
    assert.deepEqual(paths(p + '\n<<<<<<< SEARCH\na\n=======\nb\n>>>>>>> REPLACE\n'), [p], `SEARCH/REPLACE label: ${p}`);
  }
});

test('two route files that end in the same file name stay two files', () => {
  const reply = '```tsx app/users/[id]/page.tsx\nexport default function User() { return null }\n```\n\n'
    + '```tsx app/posts/[slug]/page.tsx\nexport default function Post() { return null }\n```\n';
  const g = groupReplyEdits(parseReply(reply), 'proj');
  assert.deepEqual([...g.keys()], ['app/users/[id]/page.tsx', 'app/posts/[slug]/page.tsx']);
  assert.match(g.get('app/users/[id]/page.tsx').full, /User/);
  assert.match(g.get('app/posts/[slug]/page.tsx').full, /Post/);
});

test('fence info strings: every placement of the path, and languages that are not paths', () => {
  const one = (info) => parseReply('```' + info + '\ncode\n```\n').map(e => e.path);
  assert.deepEqual(one('src/a.ts'), ['src/a.ts']);
  assert.deepEqual(one('ts:src/a.ts'), ['src/a.ts']);
  assert.deepEqual(one('typescript title="app/[id]/page.tsx"'), ['app/[id]/page.tsx']);
  assert.deepEqual(one('tsx {1,3} filename=src/a.tsx'), ['src/a.tsx']);
  assert.deepEqual(one('ts src/a.ts (new file)'), ['src/a.ts']);
  assert.deepEqual(one('ts // src/a.ts'), ['src/a.ts']);
  assert.deepEqual(one('ts src\\lib\\a.ts'), ['src/lib/a.ts'], 'Windows separators');
  assert.deepEqual(one('tsx app/\\[slug\\]/page.tsx'), ['app/[slug]/page.tsx'], 'Markdown-escaped brackets');
  assert.deepEqual(one('dockerfile Dockerfile'), ['Dockerfile']);
  assert.deepEqual(one('ts src/a.ts:12'), ['src/a.ts'], 'a line number is not part of the name');
  for (const lang of ['bash', 'Dockerfile', 'makefile', 'c++', 'C#', 'objective-c', 'js {1,3}', 'text title=Output', 'asp.net', '12:15:src/a.ts']) {
    assert.deepEqual(one(lang), [], `"${lang}" names no file`);
  }
});

test('a name with a space is one path when it exists on disk, and is otherwise never trusted blindly', () => {
  const disk = { topLevelNames: new Set(['My Project', 'my notes']) };
  assert.deepEqual(parseReply('```py My Project/src/main.py\nx\n```\n', disk).map(e => e.path), ['My Project/src/main.py']);
  assert.deepEqual(parseReply('**My Project/src/main.py**\n```py\nx\n```\n', disk).map(e => e.path), ['My Project/src/main.py']);
  assert.deepEqual(parseReply('```my notes/todo.md\nx\n```\n', disk).map(e => e.path), ['my notes/todo.md'], 'not language "my"');
  const blind = parseReply('**My Project/src/main.py**\n```py\nx\n```\n');
  assert.equal(blind[0].guessed, true, 'without the disk it could be the word "My" before a path, so it is not pre-ticked');
});

test('a sentence about a file is not a label: the block is offered unticked (guessed) or not at all', () => {
  const snippet = parseReply('In `src/app.ts`, change this:\n\n```ts\nconst port = 8080;\n```\n');
  assert.deepEqual(snippet.map(e => [e.path, e.guessed]), [['src/app.ts', true]]);
  assert.equal(groupReplyEdits(snippet, 'proj').get('src/app.ts').guessed, true);
  for (const label of ['**src/app.ts**', '`src/app.ts`', 'File: src/app.ts', '### 2. src/app.ts', 'Updated `src/app.ts`:', 'src/app.ts (new file)', "Here's the full `src/app.ts`:"]) {
    const e = parseReply(label + '\n```ts\nconst port = 8080;\n```\n');
    assert.deepEqual(e.map(x => [x.path, x.guessed]), [['src/app.ts', undefined]], `plain label: ${label}`);
  }
  assert.deepEqual(parseReply('I rewrote `src/app.ts` so that the server reads its port from the environment:\n```ts\nx\n```\n'), [], 'a long sentence');
  assert.deepEqual(parseReply('Rename `src/a.ts` to `src/b.ts`:\n```ts\nx\n```\n'), [], 'two paths: which one?');
  assert.deepEqual(parseReply('See https://example.com/docs/setup.html\n```ts\nx\n```\n'), [], 'a URL is not a file');
});

test('a command or its output under a file label is never written into that file', () => {
  assert.deepEqual(parseReply('Then update config.json:\n```bash\nnpm run migrate\n```\n'), []);
  assert.deepEqual(parseReply('`src/app.ts`\n```console\n$ npm test\n3 passing\n```\n'), []);
  assert.deepEqual(parseReply('`scripts/deploy.sh`\n```bash\n#!/bin/sh\necho hi\n```\n').map(e => e.path), ['scripts/deploy.sh']);
  assert.deepEqual(parseReply('```bash scripts/deploy.sh\necho hi\n```\n').map(e => e.path), ['scripts/deploy.sh'], 'explicit fence path is trusted');
});

test('a unified diff is not file content', () => {
  assert.deepEqual(parseReply('src/a.ts\n```diff\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1,3 +1,3 @@\n-const a = 1;\n+const a = 2;\n const b = 2;\n```\n'), []);
  assert.deepEqual(parseReply('```diff src/a.ts\n@@ -1,3 +1,3 @@\n-const a = 1;\n+const a = 2;\n```\n'), []);
  assert.deepEqual(parseReply('```ts src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-a\n+b\n```\n'), [], 'a diff under another language');
  assert.equal(parseReply('```diff fixes/a.patch\n@@ -1 +1 @@\n-a\n+b\n```\n').length, 1, 'a .patch file may hold a diff');
});

test('a README with code examples inside a plain ``` block is not cut off at the first example', () => {
  const reply = '```md README.md\n# Title\n\nInstall:\n\n```bash\nnpm i\n```\n\n## Usage\n\n```js\nrun()\n```\n\nDone.\n```\n\n```ts src/a.ts\nexport {}\n```\n';
  const edits = parseReply(reply);
  assert.deepEqual(edits.map(e => e.path), ['README.md', 'src/a.ts']);
  assert.equal(edits[0].content, '# Title\n\nInstall:\n\n```bash\nnpm i\n```\n\n## Usage\n\n```js\nrun()\n```\n\nDone.');
  assert.equal(edits[0].truncated, undefined);
});

test('first-line comment paths: whole paths only, never a selector, a heading or a shebang', () => {
  const first = (lang, line) => parseReply('```' + lang + '\n' + line + '\nbody\n```\n').map(e => e.path);
  assert.deepEqual(first('ts', '// app/[slug]/page.tsx'), ['app/[slug]/page.tsx']);
  assert.deepEqual(first('yaml', '# .github/workflows/ci.yml'), ['.github/workflows/ci.yml']);
  assert.deepEqual(first('css', '#app.dark,'), []);
  assert.deepEqual(first('css', '#app.dark'), []);
  assert.deepEqual(first('md', '# README.md'), []);
  assert.deepEqual(first('bash', '#!/bin/sh'), []);
  assert.deepEqual(first('c', '#include <stdio.h>'), []);
  assert.deepEqual(first('ts', '// @ts-check'), []);
});

test('groupReplyEdits: other machines, the project name as a prefix, and case', () => {
  const full = (p) => ({ path: p, kind: 'full', content: p });
  const keys = (list, opts) => [...groupReplyEdits(list.map(full), 'proj', opts).keys()];
  // Absolute paths are relativised by the folder name or dropped; they never become <workspace>/etc/…
  assert.deepEqual(keys(['/etc/cron.d/job.sh', 'C:/Users/me/other/src/a.ts', '~/.bashrc', '/home/me/proj/src/a.ts', 'D:\\work\\proj\\b.ts']), ['src/a.ts', 'b.ts']);
  assert.deepEqual(keys(['src/../../x.ts', 'a/..', '..', 'a/../../b.ts']), [], 'no ".." segment survives');
  // "proj/src/a.ts" repeats the project name…
  assert.deepEqual(keys(['proj/src/a.ts']), ['src/a.ts']);
  // …unless the project really has a folder of its own name (requests/requests/api.py)
  assert.deepEqual(keys(['proj/api.py'], { hasSameNameDir: true }), ['proj/api.py']);
  assert.deepEqual(keys(['/home/me/proj/proj/api.py'], { hasSameNameDir: true }), ['proj/api.py']);
  // a folder elsewhere in the tree with the project's name is not the root
  assert.deepEqual(keys(['packages/proj/src/a.ts']), ['packages/proj/src/a.ts']);
  // Utils.ts and utils.ts are two files where the file system says so
  assert.deepEqual(keys(['src/Utils.ts', 'src/utils.ts'], { caseSensitive: true }), ['src/Utils.ts', 'src/utils.ts']);
  assert.deepEqual(keys(['src/Utils.ts', 'src/utils.ts']), ['src/Utils.ts']);
});

test('looksPartial: every common "code left out" marker, and code that only looks like one', () => {
  const flagged = ['// ... existing code ...', '// rest of the file stays the same', '# (unchanged)', '/* ... */', '// ...', '  // …',
    '{/* ...rest unchanged */}', '// [previous code here]', '<!-- ... -->', '# ... (same as before)', '// existing imports...',
    '// Other methods remain unchanged', '... existing code ...'];
  for (const l of flagged) { assert.match(looksPartial('line1\n' + l + '\nline3') ?? '', /placeholder/, l); }
  const fine = ['// TODO: keep the other handlers', '  ...existing,', '  ...rest', '  ...other) {', 'const xs = [...previous, 1];',
    '// Other utilities', '    ...', '* @param rest the other arguments', '# The remaining budget is unchanged from last year'.slice(0, 20)];
  for (const l of fine) { assert.equal(looksPartial('line1\n' + l + '\nline3'), undefined, l); }
});

const { withFinalNewline } = require('../out/reply.js');

test('withFinalNewline: a replaced file keeps its final line break, a new file gets one', () => {
  assert.equal(withFinalNewline('a\nb', 'old\n'), 'a\nb\n');
  assert.equal(withFinalNewline('a\nb', 'old\r\n'), 'a\nb\n');
  assert.equal(withFinalNewline('a\nb', undefined), 'a\nb\n', 'new file');
  assert.equal(withFinalNewline('a\nb', 'old'), 'a\nb', 'the file had none');
  assert.equal(withFinalNewline('a\nb\n', 'old\n'), 'a\nb\n', 'never doubled');
  assert.equal(withFinalNewline('', 'old\n'), '', 'an emptied file stays empty');
});

test('reply parsing stays linear on hostile input', () => {
  const timed = (name, text, f = parseReply) => {
    const t0 = Date.now();
    f(text);
    assert.ok(Date.now() - t0 < 1500, `${name} took ${Date.now() - t0} ms`);
  };
  timed('unterminated SEARCH blocks', 'a.ts\n<<<<<<< SEARCH\nx\n'.repeat(60_000));
  timed('SEARCH blocks with a divider only at the very end', 'a.ts\n<<<<<<< SEARCH\nx\n'.repeat(60_000) + '=======\n');
  timed('label-length lines of markup', ('*'.repeat(500) + 'x\n').repeat(4_000));
  timed('label-length lines of backticks', ('`'.repeat(250) + ' a.ts ' + '`'.repeat(250) + '\n').repeat(4_000));
  timed('elision scan', ('//' + ' '.repeat(280) + 'x\n').repeat(10_000), (t) => looksPartial(t, 'y'));
});

const { resolveWriteTarget } = require('../out/applyTarget.js');

test('resolveWriteTarget: a symlink may not carry a write out of the workspace', async (t) => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sendtoai-apply-')));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const ws = path.join(base, 'ws');
  fs.mkdirSync(path.join(ws, 'src'), { recursive: true });
  fs.mkdirSync(path.join(ws, '.git', 'hooks'), { recursive: true });
  fs.mkdirSync(path.join(base, 'outside'));
  fs.writeFileSync(path.join(ws, 'src', 'a.ts'), 'a');
  fs.writeFileSync(path.join(base, 'outside', 'secret.md'), 's');
  try {
    fs.symlinkSync(path.join(base, 'outside'), path.join(ws, 'linkdir'), 'dir');
    fs.symlinkSync(path.join(base, 'outside', 'secret.md'), path.join(ws, 'notes.md'), 'file');
    fs.symlinkSync(path.join(base, 'outside', 'not-there.txt'), path.join(ws, 'dangling.txt'), 'file');
    fs.symlinkSync(path.join(ws, '.git', 'hooks'), path.join(ws, 'harmless'), 'dir');
    fs.symlinkSync(path.join(ws, 'src', 'a.ts'), path.join(ws, 'alias.ts'), 'file');
  } catch (e) {
    if (e.code === 'EPERM') { t.skip('this account may not create symlinks'); return; }
    throw e;
  }
  assert.deepEqual(await resolveWriteTarget(ws, 'src/a.ts'), { ok: true, realRel: 'src/a.ts', viaSymlink: false });
  assert.deepEqual(await resolveWriteTarget(ws, 'src/new/deep/b.ts'), { ok: true, realRel: 'src/new/deep/b.ts', viaSymlink: false }, 'a file that does not exist yet');
  assert.deepEqual(await resolveWriteTarget(ws, 'notes.md'), { ok: false, reason: 'outside' }, 'file symlink');
  assert.deepEqual(await resolveWriteTarget(ws, 'linkdir/target.txt'), { ok: false, reason: 'outside' }, 'directory symlink, new file under it');
  assert.deepEqual(await resolveWriteTarget(ws, 'dangling.txt'), { ok: false, reason: 'dangling' }, 'a write would create the link target');
  // Inside the workspace a link is allowed, but the caller must judge the REAL file:
  assert.deepEqual(await resolveWriteTarget(ws, 'harmless/pre-commit'), { ok: true, realRel: '.git/hooks/pre-commit', viaSymlink: true });
  assert.deepEqual(await resolveWriteTarget(ws, 'alias.ts'), { ok: true, realRel: 'src/a.ts', viaSymlink: true });
  // The workspace folder itself may be reached through a link (macOS /tmp, a linked checkout).
  fs.symlinkSync(ws, path.join(base, 'ws-link'), 'dir');
  assert.deepEqual(await resolveWriteTarget(path.join(base, 'ws-link'), 'src/a.ts'), { ok: true, realRel: 'src/a.ts', viaSymlink: false });
});

const { activationKeyFromUri } = require('../out/extension.js');

test('activationKeyFromUri: only /activate with a well-formed key', () => {
  const K = '7FF228F3-A53B-FDA5-81EE-191E33774CA8';
  assert.equal(activationKeyFromUri({ path: '/activate', query: `key=${K}` }), K);
  assert.equal(activationKeyFromUri({ path: '/activate', query: `key=${K.toLowerCase()}` }), K, 'normalised to upper case');
  assert.equal(activationKeyFromUri({ path: '/activate', query: `key=%20${K}%20` }), K, 'trimmed');
  assert.equal(activationKeyFromUri({ path: '/other', query: `key=${K}` }), undefined);
  assert.equal(activationKeyFromUri({ path: '/activate', query: '' }), undefined);
  assert.equal(activationKeyFromUri({ path: '/activate', query: 'key=not-a-key' }), undefined);
  assert.equal(activationKeyFromUri({ path: '/activate', query: `key=${K}x` }), undefined);
});

const { normalizeKey } = require('../out/extension.js');
const { looksPartial } = require('../out/reply.js');

test('normalizeKey: a key pasted with spaces, a newline or lower case is the same key', () => {
  const K = '7FF228F3-A53B-FDA5-81EE-191E33774CA8';
  assert.equal(normalizeKey(` ${K.toLowerCase()}\n`), K);
  assert.equal(normalizeKey(`${K}\u200B`), K);
  assert.equal(normalizeKey(''), '');
});

test('looksPartial: fragments and elided blocks are flagged, real files are not', () => {
  const big = Array.from({ length: 40 }, (_, i) => `const v${i} = ${i};`).join('\n');
  assert.match(looksPartial('const a = 1;', big), /much shorter/);
  assert.match(looksPartial(`function a() {}\n// ... existing code ...\nfunction b() {}`, big), /placeholder/);
  assert.match(looksPartial('def a():\n    pass\n# ... rest of the file unchanged', undefined), /placeholder/);
  assert.equal(looksPartial(big.replace('v3 = 3', 'v3 = 33'), big), undefined, 'a full rewrite of similar size');
  assert.equal(looksPartial('const a = 1;', 'const a = 0;\nconst b = 2;'), undefined, 'small files may legitimately shrink');
  assert.equal(looksPartial('const a = 1;', undefined), undefined, 'a new file');
  assert.equal(looksPartial('const xs = [...existing, 1];\nconsole.log("... other things");', undefined), undefined, 'spread syntax is not an elision');
});

// ── Single-file copy guard ────────────────────────────────────────────────────
{
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const vscode = require('./vscode-stub.cjs');
  const { singleFileGuard } = require('../out/extension.js');

  test('single-file copy: credentials are refused, ignored files need a confirmation', async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sendtoai-guard-'));
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'sendtoai-guard-out-'));
    t.after(() => { fs.rmSync(root, { recursive: true, force: true }); fs.rmSync(outside, { recursive: true, force: true }); });
    const write = (base, rel, text = 'x') => {
      fs.mkdirSync(path.dirname(path.join(base, rel)), { recursive: true });
      fs.writeFileSync(path.join(base, rel), text);
      return vscode.Uri.file(path.join(base, rel));
    };
    const before = vscode.workspace.getWorkspaceFolder;
    t.after(() => { vscode.workspace.getWorkspaceFolder = before; });
    vscode.workspace.getWorkspaceFolder = (uri) =>
      uri.fsPath.startsWith(root + path.sep) ? { uri: vscode.Uri.file(root) } : undefined;

    write(root, 'packages/api/.gitignore', 'local-secrets.ts\n');
    assert.equal(await singleFileGuard(write(root, 'src/main.ts')), undefined);
    assert.equal(await singleFileGuard(write(root, 'dist/app.js')), undefined, 'build output may be copied by hand');
    assert.equal(await singleFileGuard(write(root, 'prod.env')), 'secret');
    assert.equal(await singleFileGuard(write(root, '.ENV')), 'secret');
    assert.equal(await singleFileGuard(write(root, 'config/service_account.json')), 'secret');
    assert.equal(await singleFileGuard(write(root, '.aws/config')), 'secret');
    assert.equal(await singleFileGuard(write(root, 'packages/api/local-secrets.ts')), 'ignored');
    assert.equal(await singleFileGuard(write(root, 'packages/web/local-secrets.ts')), undefined);
    write(root, '.sendtoaiignore', 'never-send.log\n');
    assert.equal(await singleFileGuard(write(root, 'never-send.log')), 'ignored', 'the user\'s rule outranks "just a log file"');
    assert.equal(await singleFileGuard(write(root, 'other.log')), undefined);
    // outside any workspace folder: the name and a credentials folder still count
    assert.equal(await singleFileGuard(write(outside, '.ssh/config')), 'secret');
    assert.equal(await singleFileGuard(write(outside, 'id_ed25519')), 'secret');
    assert.equal(await singleFileGuard(write(outside, 'notes.txt')), undefined);
    // an untitled editor has no file behind it
    const untitled = vscode.Uri.file('Untitled-1'); untitled.scheme = 'untitled';
    assert.equal(await singleFileGuard(untitled), undefined);

    if (process.platform !== 'win32') {
      const key = write(outside, 'keys/id_rsa');
      fs.symlinkSync(key.fsPath, path.join(root, 'innocent.txt'));
      assert.equal(await singleFileGuard(vscode.Uri.file(path.join(root, 'innocent.txt'))), 'secret', 'the file behind a link is judged');
    }
  });
}
