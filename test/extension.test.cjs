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
    { path: 'Users/me/proj/src/a.ts', kind: 'full', content: 'x' },           // C:\\Users\\me\\proj\\src\\a.ts after token extraction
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
