const vscode = require('./vscode-stub.cjs');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const bundler = require('../out/bundler.js');
const {
  compilePattern, matchesGitignore, shouldIgnore, isUnderIgnoredDir,
  compactSource, stripJSComments, estimateTokens,
} = bundler;

const rules = (...lines) => lines.map(compilePattern).filter(Boolean);

test('gitignore: simple glob, anchored dir, negation, and **/ at root level', () => {
  const r = rules('*.log', '/build', '!keep.log', '**/*.tmp', 'docs/**');
  assert.equal(matchesGitignore('debug.log', r, 'debug.log'), true);
  assert.equal(matchesGitignore('keep.log', r, 'keep.log'), false, 'negation wins');
  assert.equal(matchesGitignore('build', r, 'build'), true);
  assert.equal(matchesGitignore('build', r, 'src/build'), false, 'anchored pattern only at root');
  assert.equal(matchesGitignore('a.tmp', r, 'a.tmp'), true, '**/x must match a root-level file');
  assert.equal(matchesGitignore('a.tmp', r, 'deep/er/a.tmp'), true);
  assert.equal(matchesGitignore('x.md', r, 'docs/x.md'), true);
});

test('shouldIgnore: secrets are always skipped, .env templates are not', () => {
  const none = [];
  assert.equal(shouldIgnore('.env', false, none, '.env'), true);
  assert.equal(shouldIgnore('.env.production', false, none, '.env.production'), true);
  assert.equal(shouldIgnore('.env.example', false, none, '.env.example'), false);
  assert.equal(shouldIgnore('id_rsa', false, none, 'id_rsa'), true);
  assert.equal(shouldIgnore('id_ed25519.pub', false, none, 'id_ed25519.pub'), true);
  assert.equal(shouldIgnore('server.pem', false, none, 'certs/server.pem'), true);
  assert.equal(shouldIgnore('.npmrc', false, none, '.npmrc'), true);
  assert.equal(shouldIgnore('Credentials.JSON', false, none, 'Credentials.JSON'), true);
  assert.equal(shouldIgnore('terraform.tfstate', false, none, 'infra/terraform.tfstate'), true);
  assert.equal(shouldIgnore('app.log', false, none, 'app.log'), true);
  assert.equal(shouldIgnore('index.ts', false, none, 'src/index.ts'), false);
  assert.equal(shouldIgnore('node_modules', true, none, 'node_modules'), true);
  assert.equal(shouldIgnore('src', true, none, 'src'), false);
});

test('isUnderIgnoredDir: Open Tabs / Git modes respect ignored ancestors', () => {
  const r = rules('generated/');
  assert.equal(isUnderIgnoredDir('node_modules/pkg/index.js', r), true);
  assert.equal(isUnderIgnoredDir('dist/app.js', r), true);
  assert.equal(isUnderIgnoredDir('src/generated/x.ts', r), true, 'gitignored directory deep in the tree');
  assert.equal(isUnderIgnoredDir('src/components/App.tsx', r), false);
  assert.equal(isUnderIgnoredDir('README.md', r), false);
});

test('compactSource keeps preprocessor and attribute lines in C-family / Rust', () => {
  const c = '#include <stdio.h>\n// a comment\nint main() { return 0; } // trailing\n';
  assert.equal(compactSource(c, '.c').trimEnd(), '#include <stdio.h>\nint main() { return 0; } // trailing');
  const rs = '#![allow(dead_code)]\n#[derive(Debug)]\n// doc\nstruct A;\n';
  assert.equal(compactSource(rs, '.rs').trimEnd(), '#![allow(dead_code)]\n#[derive(Debug)]\nstruct A;');
  const cs = '#region Foo\n// x\nclass A {}\n#endregion\n';
  assert.equal(compactSource(cs, '.cs').trimEnd(), '#region Foo\nclass A {}\n#endregion');
});

test('compactSource strips # comments in Python but keeps the shebang', () => {
  const py = '#!/usr/bin/env python3\n# comment\nx = 1  # inline stays\n\n\n\nprint(x)\n';
  assert.equal(compactSource(py, '.py').trimEnd(), '#!/usr/bin/env python3\nx = 1  # inline stays\n\nprint(x)');
});

test('stripJSComments preserves // inside strings, templates and regex literals', () => {
  const src = [
    'const url = "https://x.test/path"; // comment',
    'const t = `line // not a comment\n${a /* keep */}`;',
    'const re = /\\/\\/ok/; /* block */ const n = 10 / 2 / 1;',
  ].join('\n');
  const out = stripJSComments(src);
  assert.match(out, /"https:\/\/x\.test\/path"/);
  assert.doesNotMatch(out, /\/\/ comment/);
  assert.match(out, /line \/\/ not a comment/);
  assert.match(out, /\/\\\/\\\/ok\//);
  assert.doesNotMatch(out, /block/);
  assert.match(out, /10 \/ 2 \/ 1/);
});

test('estimateTokens is monotonic and roughly chars/4', () => {
  assert.equal(estimateTokens(''), 0);
  const a = estimateTokens('x'.repeat(400));
  const b = estimateTokens('x'.repeat(800));
  assert.ok(a > 0 && b > a);
  assert.ok(a >= 100 && a <= 135, 'code is denser than 4 chars/token; estimate leans high');
});

const { decodeText } = require('../out/bundler.js');

test('decodeText: UTF-8, UTF-8 BOM, UTF-16 LE/BE by BOM, binary -> null', () => {
  const enc = (s) => new TextEncoder().encode(s);
  assert.equal(decodeText(enc('plain')), 'plain');
  assert.equal(decodeText(new Uint8Array([0xef, 0xbb, 0xbf, ...enc('bom')])), 'bom', 'UTF-8 BOM stripped');
  const le = new Uint8Array([0xff, 0xfe, 0x68, 0x00, 0x69, 0x00]);
  assert.equal(decodeText(le), 'hi', 'UTF-16 LE');
  const be = new Uint8Array([0xfe, 0xff, 0x00, 0x68, 0x00, 0x69]);
  assert.equal(decodeText(be), 'hi', 'UTF-16 BE');
  assert.equal(decodeText(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01])), null, 'NUL without BOM is binary');
  assert.equal(decodeText(new Uint8Array([])), '');
});

test('gitignore: deep paths under collapsed **/ runs match in linear time', () => {
  const r = compilePattern('**/'.repeat(12) + 'x');
  assert.ok(r, 'runs of **/ collapse to one');
  const deep = Array(80).fill('d').join('/') + '/x';
  assert.equal(matchesGitignore('x', [r], deep), true);
  const t0 = Date.now();
  for (let i = 0; i < 200; i++) { matchesGitignore('x', [r], deep); }
  assert.ok(Date.now() - t0 < 500, 'deep paths must match in linear time');
});

test('compactSource keeps # lines inside Python triple-quoted strings', () => {
  const py = [
    'PROMPT = """',
    '# Heading in a prompt',
    'body',
    '"""',
    '# a real comment',
    "y = '''one-liner''' # trailing",
    '# another comment',
    'z = 2',
  ].join('\n');
  assert.equal(compactSource(py, '.py'), ['PROMPT = """', '# Heading in a prompt', 'body', '"""', "y = '''one-liner''' # trailing", 'z = 2'].join('\n'));
});

// ═════════════════════════════════════════════════════════════════════════════
// Secret exclusions and ignore files (regressions for "Secrets are never
// bundled" / ".gitignore aware"). Everything below runs the real directory
// walk against a temp directory through the node:fs-backed vscode stub.
// ═════════════════════════════════════════════════════════════════════════════

const FAKE = 'FAKE_SECRET_DO_NOT_USE';

/** Builds a temp tree from { 'rel/path': 'content' }; removed when the test ends. */
function makeTree(t, files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sendtoai-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(root, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
  }
  return root;
}

function filePaths(node, out = []) {
  for (const c of node.children) { if (c.isDir) { filePaths(c, out); } else { out.push(c.path); } }
  return out;
}
const scan = async (root) => filePaths(await bundler.scanProjectTree(vscode.Uri.file(root))).sort();

const progress = { report() {} };
const token = { isCancellationRequested: false };
const bundle = (root, mode = 'project') => bundler.buildBundle(vscode.Uri.file(root), progress, token, mode);

/** Makes Open Tabs mode see exactly these files as open editors. */
function openTabs(t, root, rels) {
  const before = vscode.window.tabGroups;
  t.after(() => { vscode.window.tabGroups = before; });
  vscode.window.tabGroups = { all: [{ tabs: rels.map(r => ({ input: new vscode.TabInputText(vscode.Uri.file(path.join(root, r))) })) }] };
}

/** Makes Git Changes mode see exactly these files as modified. */
function gitChanges(t, root, rels) {
  const before = vscode.extensions.getExtension;
  t.after(() => { vscode.extensions.getExtension = before; });
  const changes = rels.map(r => ({ uri: vscode.Uri.file(path.join(root, r)), status: 5 }));
  vscode.extensions.getExtension = () => ({
    isActive: true,
    exports: { getAPI: () => ({ repositories: [{ rootUri: vscode.Uri.file(root), state: { workingTreeChanges: changes, indexChanges: [] } }] }) },
  });
}

// ── A. Nested ignore files ───────────────────────────────────────────────────

test('nested .gitignore: rules apply below their own folder only, in scan and bundle', async (t) => {
  const root = makeTree(t, {
    'packages/api/.gitignore': 'local-secrets.ts\n.dev.vars\n',
    'packages/api/local-secrets.ts': `export const key = "${FAKE}_API";\n`,
    'packages/api/.dev.vars': `TOKEN=${FAKE}_VARS\n`,
    'packages/api/index.ts': 'export const api = 1;\n',
    'packages/web/local-secrets.ts': 'export const NOT_IGNORED_HERE = true;\n',
    'local-secrets.ts': 'export const NOT_IGNORED_AT_ROOT = true;\n',
  });
  const paths = await scan(root);
  assert.ok(!paths.includes('packages/api/local-secrets.ts'), 'file named in the nested .gitignore must not be offered');
  assert.ok(!paths.includes('packages/api/.dev.vars'));
  assert.ok(paths.includes('packages/api/index.ts'));
  assert.ok(paths.includes('packages/web/local-secrets.ts'), 'a nested rule must not leak into a sibling folder');
  assert.ok(paths.includes('local-secrets.ts'), 'a nested rule must not leak upwards');

  const res = await bundle(root);
  assert.ok(!res.bundle.includes(FAKE), 'contents of nested-ignored files must not be in the bundle');
  assert.ok(res.bundle.includes('NOT_IGNORED_HERE') && res.bundle.includes('NOT_IGNORED_AT_ROOT'));
});

test('nested .sendtoaiignore works like a nested .gitignore and is read after it', async (t) => {
  const root = makeTree(t, {
    '.sendtoaiignore': 'private-notes.md\n',
    'private-notes.md': 'x',
    'docs/.gitignore': '*.draft.md\n',
    'docs/.sendtoaiignore': 'internal/\n!keep.draft.md\n',
    'docs/a.draft.md': 'x',
    'docs/keep.draft.md': 'x',
    'docs/internal/plan.md': 'x',
    'docs/guide.md': 'x',
    'src/internal/code.ts': 'x',
  });
  assert.deepEqual(await scan(root), [
    '.sendtoaiignore', 'docs/.gitignore', 'docs/.sendtoaiignore', 'docs/guide.md', 'docs/keep.draft.md', 'src/internal/code.ts',
  ]);
});

test('.git/info/exclude is read as root-level rules (and loses to .gitignore)', async (t) => {
  const root = makeTree(t, {
    '.git/info/exclude': 'scratch.ts\nlocal-only/\nprec.ts\n',
    '.gitignore': '!prec.ts\n',
    'scratch.ts': `// ${FAKE}`,
    'src/scratch.ts': `// ${FAKE}`,
    'local-only/a.ts': `// ${FAKE}`,
    'prec.ts': 'x',
    'main.ts': 'x',
  });
  assert.deepEqual(await scan(root), ['.gitignore', 'main.ts', 'prec.ts']);
  assert.ok(!(await bundle(root)).bundle.includes(FAKE));
});

// The table is not hand-labelled: git itself says which paths are ignored.
const GIT_ENV = { ...process.env, GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_SYSTEM: os.devNull, GIT_CONFIG_NOSYSTEM: '1', XDG_CONFIG_HOME: os.devNull };
const git = (cwd, args, input) => spawnSync('git', args, { cwd, env: GIT_ENV, input, encoding: 'utf8' });
const hasGit = git(os.tmpdir(), ['--version']).status === 0;

const PARITY_IGNORES = {
  '.gitignore': [
    '# root rules', '*.tmp', '!keep.tmp', '/rootonly.txt', 'gen/', 'docs/**/draft-*.md', '**/cache-*/',
    'logs/*', '!logs/keep.txt', 'shut/', '!shut/open.txt', 'a*b*c*d*e*f*g*h*i*j*.txt', '[Tt]humbs-?.txt',
    '/pkg/*/private/', 'deep/**', '\\#hash.txt', 'mid/**/leaf.txt', '!prec.txt', '  ', '',
    'glue**/x.md', 'nest/pre**/**/leaf.md', '/whole**', 'star*/**x/y.md',
  ].join('\n') + '\n',
  '.git/info/exclude': 'excluded-by-info.txt\ninfo-dir/\nprec.txt\n!rev.tmp\n',
  'pkg/api/.gitignore': 'local-secrets.ts\nlocal.vars\n/only-here.md\n!keep-me.tmp\nsub/*.md\n*.txt\n!notes.txt\n',
  'pkg/api/sub/.gitignore': '!readme.md\n*.ts\n',
  'pkg/web/.gitignore': '!rootonly.txt\n/gen\n',
};
// [path, expected] — `expected` documents intent; git's answer is the oracle.
const PARITY_CASES = [
  ['a.tmp', true], ['keep.tmp', false], ['src/deep/b.tmp', true],                 // glob + negation
  ['rootonly.txt', true], ['src/rootonly.txt', false],                            // anchored /x
  ['gen/x.ts', true], ['src/gen/y.ts', true], ['src/gen.ts', false], ['files/gen', false],   // trailing-slash dir
  ['docs/draft-1.md', true], ['docs/a/b/draft-2.md', true], ['docs/a/final.md', false],      // a/**/b
  ['src/cache-x/c.ts', true], ['cache-top/c.ts', true],                           // **/dir/
  ['logs/app.txt', true], ['logs/keep.txt', false], ['logs/sub/deep.txt', true],  // dir/* + negation
  ['shut/open.txt', true],                                                        // no re-include below an excluded dir
  ['aXbXcXdXeXfXgXhXiXjX.txt', true], ['abcdefghi.txt', false],                   // 10 wildcards (was dropped)
  ['Thumbs-1.txt', true], ['thumbs-2.txt', true], ['Thumbs-12.txt', false],       // [class] and ?
  ['pkg/api/private/k.ts', true], ['pkg/api/x/private/k.ts', false], ['private/k.ts', false],
  ['deep/one.ts', true], ['deep/a/b/two.ts', true],                               // dir/**
  ['#hash.txt', true],                                                            // escaped #
  ['mid/leaf.txt', true], ['mid/x/y/leaf.txt', true], ['mid/x/leafy.txt', false], ['other/mid/leaf.txt', false],
  ['excluded-by-info.txt', true], ['info-dir/z.ts', true],                        // .git/info/exclude
  ['prec.txt', false], ['rev.tmp', true],                                         // .gitignore beats info/exclude
  ['pkg/api/local-secrets.ts', true], ['pkg/web/local-secrets.ts', false], ['local-secrets.ts', false],   // nested scope
  ['pkg/api/local.vars', true],
  ['pkg/api/only-here.md', true], ['pkg/api/sub2/only-here.md', false],           // anchored in a nested file
  ['pkg/api/keep-me.tmp', false], ['pkg/web/keep-me.tmp', true],                  // nested file overrides the root
  ['pkg/api/other.txt', true], ['pkg/api/notes.txt', false], ['pkg/web/other.txt', false],
  ['pkg/api/sub/guide.md', true], ['pkg/api/sub/readme.md', false],               // deeper file overrides shallower
  ['pkg/api/sub/code.ts', true], ['pkg/api/code.ts', false],
  ['pkg/web/gen/w.ts', true], ['pkg/web/src/gen/w.ts', true],
  // `**` right after a literal start. Only paths on which every git version agrees:
  // what git < 2.52 ignores in addition is in the test below.
  ['glue/x.md', true], ['glue-a/x.md', true], ['glue-a/b/y.md', false], ['gluexx.md', false], ['other/gluex.md', false],
  ['nest/pre-1/leaf.md', true], ['nest/pre-1/a/b/leaf.md', true], ['nest/other/leaf.md', false],
  ['whole', true], ['whole-1/a/b.ts', true], ['src/whole', false],
  ['star-1/ax/y.md', true], ['star-1/a/x/y.md', false],
  ['caps/UPPER.TMP', false], ['caps/KEEP.TMP', false], ['caps/GEN/z.ts', false], ['caps/THUMBS-1.TXT', false],   // case
];

test('ignore files match `git check-ignore` (nested scope, precedence, negation, **, anchors)', { skip: !hasGit && 'git not installed' }, async (t) => {
  const files = { ...PARITY_IGNORES };
  for (const [p] of PARITY_CASES) { files[p] = 'x\n'; }
  const root = makeTree(t, files);
  assert.equal(git(root, ['init', '-q']).status, 0);
  fs.writeFileSync(path.join(root, '.git/info/exclude'), PARITY_IGNORES['.git/info/exclude']);   // git init wrote its own
  const paths = PARITY_CASES.map(([p]) => p);

  for (const fold of [false, true]) {
    const out = git(root, ['-c', `core.ignorecase=${fold}`, 'check-ignore', '-z', '--stdin'], paths.join('\0') + '\0');
    assert.ok(out.status === 0 || out.status === 1, `git check-ignore failed: ${out.stderr}`);
    const gitIgnored = new Set(out.stdout.split('\0').filter(Boolean));
    const index = await bundler.IgnoreIndex.load(vscode.Uri.file(root), fold);
    let same = 0;
    const diffs = [];
    for (const [p, expected] of PARITY_CASES) {
      const ours = (await index.classify(p)) === 'ignored';
      const theirs = gitIgnored.has(p);
      if (ours === theirs) { same++; } else { diffs.push(`${p}: git=${theirs} ours=${ours}`); }
      if (!fold) { assert.equal(theirs, expected, `test table is wrong about ${p}`); }
    }
    assert.deepEqual(diffs, [], `differs from git (core.ignorecase=${fold})`);
    assert.equal(same, PARITY_CASES.length);
    assert.ok(PARITY_CASES.length >= 25);
    t.diagnostic(`git parity (core.ignorecase=${fold}): ${same}/${PARITY_CASES.length}`);
    if (fold) {
      for (const p of ['caps/UPPER.TMP', 'caps/GEN/z.ts', 'caps/THUMBS-1.TXT']) { assert.ok(gitIgnored.has(p), `${p} is ignored when case is folded`); }
      assert.ok(!gitIgnored.has('caps/KEEP.TMP'), 'a negation folds case too');
    }
  }

  // And the whole walk: exactly the files git considers untracked-and-not-ignored.
  const listed = git(root, ['ls-files', '-o', '--exclude-standard', '-z']);
  assert.equal(listed.status, 0, listed.stderr);
  assert.deepEqual(await scan(root), listed.stdout.split('\0').filter(Boolean).sort());
});

test('a linked git worktree reads the main repository\'s info/exclude', { skip: !hasGit && 'git not installed' }, async (t) => {
  const main = makeTree(t, { 'README.md': 'x\n' });
  const run = (cwd, ...args) => {
    const r = git(cwd, ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...args]);
    assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
  };
  run(main, 'init', '-q');
  run(main, 'add', 'README.md');
  run(main, 'commit', '-q', '-m', 'init');
  const wt = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'sendtoai-wt-')), 'wt');
  t.after(() => fs.rmSync(path.dirname(wt), { recursive: true, force: true }));
  run(main, 'worktree', 'add', '-q', wt);
  fs.writeFileSync(path.join(main, '.git/info/exclude'), 'wt-excluded.ts\n');
  fs.writeFileSync(path.join(wt, 'wt-excluded.ts'), `// ${FAKE}`);
  fs.writeFileSync(path.join(wt, 'kept.ts'), 'x');
  assert.ok(fs.statSync(path.join(wt, '.git')).isFile(), 'a worktree has a .git FILE');

  const out = git(wt, ['check-ignore', 'wt-excluded.ts', 'kept.ts']);
  assert.equal(out.stdout.trim(), 'wt-excluded.ts', 'git itself applies the shared exclude file');
  assert.deepEqual(await scan(wt), ['README.md', 'kept.ts']);
});

test('multi-root: each workspace folder reads only its own ignore files', async (t) => {
  const a = makeTree(t, { '.gitignore': 'only-a-ignores.ts\n', 'only-a-ignores.ts': 'x', 'shared.ts': 'x' });
  const b = makeTree(t, { 'only-a-ignores.ts': 'x', 'shared.ts': 'x' });
  assert.deepEqual(await scan(a), ['.gitignore', 'shared.ts']);
  assert.deepEqual(await scan(b), ['only-a-ignores.ts', 'shared.ts']);
});

// git < 2.52 reads `build**/x` as `build` + `**/x`; git >= 2.52 as `build*/x`.
// A bundle must hold nothing that either of them ignores.
test('gitignore: `**` right after a literal start excludes what any git version excludes', () => {
  const rules = (...lines) => lines.map(l => bundler.compilePattern(l, false));
  const hit = (pattern, rel) => bundler.matchesGitignore(rel.split('/').pop(), rules(pattern), rel);
  // both readings: build/x and build-a/x (2.52+), buildx and build-a/b/c/x (older)
  for (const rel of ['build/x', 'build-a/x', 'buildx', 'build-a/b/c/x']) { assert.ok(hit('build**/x', rel), `build**/x must match ${rel}`); }
  for (const rel of ['buildxx', 'build-a/y', 'src/buildx', 'src/build/x']) { assert.ok(!hit('build**/x', rel), `build**/x must not match ${rel}`); }
  assert.ok(hit('/build**/x', 'build-a/b/x'), 'a leading slash changes nothing');
  assert.ok(hit('pkg/out**/**/**/gen.ts', 'pkg/out-1/a/gen.ts') && hit('pkg/out**/**/gen.ts', 'pkg/outgen.ts'), 'further /** groups add nothing');
  assert.ok(hit('/tmp**', 'tmp') && hit('/tmp**', 'tmp-1') && hit('/tmp**', 'tmp-1/a/b') && !hit('/tmp**', 'src/tmp'));
  // a `**` that is NOT at the literal start is an ordinary `*` in every version
  assert.ok(hit('*/a**/x', 'p/abc/x') && !hit('*/a**/x', 'p/a/b/x'));
  assert.ok(hit('logs/**.txt', 'logs/a.txt') && !hit('logs/**.txt', 'logs/a/b.txt'));
  // a negated line brings back only what every version brings back
  const both = rules('*.md', '!keep**/x.md');
  assert.equal(bundler.matchesGitignore('x.md', both, 'keep-a/x.md'), false, 're-included by every git');
  assert.equal(bundler.matchesGitignore('x.md', both, 'keep-a/b/x.md'), true, 're-included by git < 2.52 only: stays out');
  assert.equal(bundler.matchesGitignore('keepx.md', both, 'keepx.md'), true, 're-included by git < 2.52 only: stays out');
  assert.equal(bundler.matchesGitignore('x.md', both, 'other/x.md'), true);
});

test('parseIgnoreLines: comments, CRLF, indentation, escaped trailing space', () => {
  assert.deepEqual(
    bundler.parseIgnoreLines('# comment\r\n\r\n*.tmp\r\n  indented.txt  \n\\#literal\ntrail\\ \nplain   \t\n!neg\n'),
    ['*.tmp', 'indented.txt', '\\#literal', 'trail\\ ', 'plain', '!neg']);
  const [rule] = bundler.parseIgnoreLines('trail\\ \n').map(l => compilePattern(l, false));
  assert.equal(matchesGitignore('trail ', [rule], 'trail '), true);
  assert.equal(matchesGitignore('trail', [rule], 'trail'), false);
});

// ── B. Built-in secret names ─────────────────────────────────────────────────

const NEWLY_EXCLUDED = [
  // *.env suffix and case variants of the .env family
  'prod.env', 'production.env', 'db.env', 'secrets.env', '.ENV', '.Env.production', 'PROD.ENV',
  // platform / cloud credentials
  '.dev.vars', '.dev.vars.staging', 'secrets.toml', 'local.settings.json',
  'service_account.json', 'service-account-key.json', 'serviceAccountKey.json',
  'myapp-firebase-adminsdk-abc12-0123456789.json', 'client_secret_1234.apps.googleusercontent.com.json',
  'AuthKey_ABC123.p8', '.vault-token', '.yarnrc.yml', 'credentials.yml', 'credentials.yaml', 'credentials',
  'kubeconfig.yaml', 'kubeconfig-prod.yml', 'staging.kubeconfig', 'prod.auto.tfvars.json', 'terraform.tfvars.json',
  '.dockercfg', 'keystore.properties', 'key.properties', 'local.properties',
  'google-services.json', 'GoogleService-Info.plist', '.sentryclirc', 'user.ovpn', 'wg0.conf',
  '.bash_history', '.zsh_history', 'token.json', '.secrets', 'secret.json',
  'application_default_credentials.json', '_netrc', '.my.cnf', '.terraformrc', 'rootkey.csv', 'bob_accessKeys.csv',
];

test('built-in secrets: every credential file name is excluded, with no ignore file at all', () => {
  const leaked = NEWLY_EXCLUDED.filter(n => !shouldIgnore(n, false, [], n));
  assert.deepEqual(leaked, [], 'these credential files would be bundled');
  // already excluded before; must stay so
  for (const n of ['.env', '.env.local', '.envrc', 'id_rsa', 'ID_RSA', 'server.pem', '.npmrc', 'Secrets.JSON', 'terraform.tfvars', '.pgpass']) {
    assert.equal(shouldIgnore(n, false, [], n), true, n);
  }
});

test('built-in secrets: credential folders are excluded whatever their case', () => {
  for (const d of ['.aws', '.AWS', '.ssh', '.Ssh', '.docker', '.kube', '.gnupg', '.ENV', '.env']) {
    assert.equal(shouldIgnore(d, true, [], d), true, d);
  }
  assert.equal(bundler.isSecretPath('.docker/config.json'), true);
  assert.equal(bundler.isSecretPath('infra/.AWS/config'), true);
  assert.equal(bundler.isSecretPath('src/aws/config.ts'), false);
});

test('built-in secrets: ordinary source and config stay bundleable', () => {
  const stay = [
    'config.json', 'settings.json', 'docker-compose.yml', 'docker-compose.override.yml', 'known_hosts',
    'gradle.properties', 'application.properties', 'tokens.json', 'tokenizer.json', 'secrets.ts', 'credentials.ts',
    'Credentials.java', 'kubeconfig.go', 'service-account.yaml', 'environment.ts', 'env.d.ts', 'envoy.yaml',
    'nginx.conf', 'wg.conf', 'client.ts', 'firebase.json', 'appsettings.json', 'package.json', 'tsconfig.json',
    'history.ts', 'keys.ts', 'main.tf', 'variables.tf', 'Info.plist', 'README.md', '.gitignore', '.dockerignore',
  ];
  const hidden = stay.filter(n => shouldIgnore(n, false, [], n));
  assert.deepEqual(hidden, [], 'these ordinary files would be wrongly excluded');
});

test('built-in secrets: .env templates stay bundleable, in both spellings', () => {
  for (const n of ['.env.example', '.env.sample', '.env.template', '.env.dist', '.ENV.EXAMPLE', 'example.env', 'sample.env', 'template.env']) {
    assert.equal(shouldIgnore(n, false, [], n), false, n);
  }
  for (const n of ['.env.example.local', '.env.production.sample', 'prod.example.env']) {
    assert.equal(shouldIgnore(n, false, [], n), true, n);
  }
});

test('built-in secrets cannot be re-included by a ! rule, at any depth', async (t) => {
  const root = makeTree(t, {
    '.gitignore': '!.env\n!prod.env\n!*.pem\n!.aws/\n',
    'app/.gitignore': '!*\n!.dev.vars\n',
    '.env': `A=${FAKE}`, 'prod.env': `A=${FAKE}`, 'server.pem': FAKE, '.aws/credentials': FAKE,
    'app/.dev.vars': `A=${FAKE}`, 'app/token.json': `{"t":"${FAKE}"}`, 'app/main.ts': 'x',
  });
  assert.deepEqual(await scan(root), ['.gitignore', 'app/.gitignore', 'app/main.ts']);
  assert.ok(!(await bundle(root)).bundle.includes(FAKE));
});

test('gradle.properties is bundled unless it defines a credential', async (t) => {
  assert.equal(bundler.holdsCredentials('gradle.properties', 'org.gradle.jvmargs=-Xmx2g\nandroid.useAndroidX=true\n# storePassword=x\n'), false);
  assert.equal(bundler.holdsCredentials('gradle.properties', 'MYAPP_UPLOAD_STORE_PASSWORD=hunter2\n'), true);
  assert.equal(bundler.holdsCredentials('Gradle.Properties', 'signing.password : hunter2\n'), true);
  assert.equal(bundler.holdsCredentials('gradle.properties', 'ossrhToken hunter2\n'), true);
  assert.equal(bundler.holdsCredentials('gradle.properties', 'MYAPP_UPLOAD_STORE_PASSWORD=\n'), false, 'an empty value is not a secret');
  assert.equal(bundler.holdsCredentials('app.properties', 'db.password=hunter2\n'), false, 'only the files named for this check');

  const root = makeTree(t, {
    'android/gradle.properties': `org.gradle.jvmargs=-Xmx2g\nRELEASE_STORE_PASSWORD=${FAKE}\n`,
    'lib/gradle.properties': 'org.gradle.caching=true\n',
  });
  const res = await bundle(root);
  assert.ok(!res.bundle.includes(FAKE), 'a gradle.properties with a password must not be inlined');
  assert.ok(res.bundle.includes('org.gradle.caching=true'), 'a plain gradle.properties is bundled');
});

// ── C. No pattern is dropped ─────────────────────────────────────────────────

test('patterns with many wildcards or over 256 characters are honoured, not dropped', async (t) => {
  const many = 'a*b*c*d*e*f*g*h*i*.txt';                    // 9 wildcards
  const long = 'x'.repeat(300) + '.ts';                     // 303 characters
  for (const p of [many, long, '**/__generated__/**/*.graphql.*.ts', 'a*a*a*a*a*a*a*a*a*a*b', '*?*?*?*?*?*.md']) {
    assert.ok(compilePattern(p), `pattern must compile: ${p.slice(0, 40)}`);
  }
  assert.equal(matchesGitignore('a1b2c3d4e5f6g7h8i9.txt', [compilePattern(many)], 'a1b2c3d4e5f6g7h8i9.txt'), true);
  assert.equal(matchesGitignore('abcdefgh.txt', [compilePattern(many)], 'abcdefgh.txt'), false);

  const longDir = 'd'.repeat(120);
  const root = makeTree(t, {
    '.gitignore': `${many}\n/${longDir}/${longDir}/${'n'.repeat(60)}.ts\n`,
    'a1b2c3d4e5f6g7h8i9.txt': FAKE,
    [`${longDir}/${longDir}/${'n'.repeat(60)}.ts`]: FAKE,
    [`${longDir}/${longDir}/kept.ts`]: 'x',
    'kept.txt': 'x',
  });
  assert.deepEqual(await scan(root), ['.gitignore', `${longDir}/${longDir}/kept.ts`, 'kept.txt']);
});

test('an ignore file too large to apply in full is reported, never silently cut', async (t) => {
  const lines = Array.from({ length: 2500 }, (_, i) => `ignored-${i}.ts`);
  const root = makeTree(t, { 'sub/.gitignore': lines.join('\n') + '\n', 'sub/ignored-5.ts': 'x', 'sub/ignored-2400.ts': 'x', 'sub/a.ts': 'x' });
  const tree = await bundler.scanProjectTree(vscode.Uri.file(root));
  assert.ok(!filePaths(tree).includes('sub/ignored-5.ts'), 'rules within the limit still apply');
  assert.ok(Array.isArray(tree.ignoreWarnings) && tree.ignoreWarnings.length === 1, 'the cut must be reported');
  assert.match(tree.ignoreWarnings[0], /sub\/\.gitignore/);
  const res = await bundle(root);
  assert.match((res.ignoreWarnings || []).join(' '), /sub\/\.gitignore/);

  const clean = makeTree(t, { '.gitignore': '*.tmp\n', 'a.ts': 'x' });
  assert.equal((await bundler.scanProjectTree(vscode.Uri.file(clean))).ignoreWarnings, undefined);
});

test('an ignore file that is a symlink or over 256 KB is reported too', { skip: process.platform === 'win32' && 'needs symlink rights' }, async (t) => {
  // 1,500 lines (under the line limit) but ~300 KB: the byte limit falls inside a pattern.
  const big = 'first.ts\n' + Array.from({ length: 1500 }, (_, i) => `cut-${i}-${'y'.repeat(180)}.ts`).join('\n') + '\n';
  const half = big.slice(0, 256 * 1024).split('\n').pop();
  assert.ok(half.length > 0 && half.length < 190 && !half.endsWith('.ts'), 'the limit must fall inside a pattern');
  const elsewhere = makeTree(t, { 'shared-ignore': 'a.ts\n' });
  const root = makeTree(t, { 'a.ts': 'x', 'big/.sendtoaiignore': big, 'big/first.ts': 'x', [`big/${half}`]: 'x' });
  fs.symlinkSync(path.join(elsewhere, 'shared-ignore'), path.join(root, '.gitignore'));

  const tree = await bundler.scanProjectTree(vscode.Uri.file(root));
  const paths = filePaths(tree);
  assert.ok(!paths.includes('big/first.ts'), 'rules before the cut apply');
  assert.ok(paths.includes(`big/${half}`), 'a pattern cut in half must not act as a shorter pattern');
  assert.equal(tree.ignoreWarnings.length, 2);
  assert.match(tree.ignoreWarnings.join('\n'), /^\.gitignore is a symbolic link/m);
  assert.match(tree.ignoreWarnings.join('\n'), /^big\/\.sendtoaiignore is longer than/m);
});

test('ReDoS guard: adversarial pattern x adversarial path stays far below 100 ms', () => {
  const cases = [
    ['a*'.repeat(40) + 'b', 'a'.repeat(4000) + 'c'],                                // classic (a*)*b blow-up
    ['*a'.repeat(100) + '*b*', 'a'.repeat(5000)],
    ['*' + '[a-b]'.repeat(60) + 'c*', 'a'.repeat(5000)],                           // classes cannot use indexOf
    ['*?'.repeat(200) + 'z', 'q'.repeat(5000)],
    ['**/a/'.repeat(60) + 'b', Array(200).fill('a').join('/') + '/c'],             // many ** over a deep path
    ['**/' + '*a*a*a*a*a*b/'.repeat(20) + '**/x', Array(60).fill('a'.repeat(60)).join('/')],
    ['['.repeat(5000), '['.repeat(5000) + 'x'],                                     // unclosed classes
    ['[[:' .repeat(3000), 'a'.repeat(3000)],
    ['x'.repeat(100_000) + '*y', 'x'.repeat(4000)],                                 // very long pattern
  ];
  for (const [pattern, subject] of cases) {
    const t0 = process.hrtime.bigint();
    const rule = compilePattern(pattern, false);
    const name = subject.split('/').pop();
    for (let i = 0; i < 20; i++) { matchesGitignore(name, [rule], subject); }
    const ms = Number(process.hrtime.bigint() - t0) / 1e6 / 20;
    assert.ok(ms < 20, `${pattern.slice(0, 24)}… took ${ms.toFixed(1)} ms per match`);
  }
});

// ── D. Case ──────────────────────────────────────────────────────────────────

test('ignore patterns fold case on case-insensitive platforms only', () => {
  const folded = ['Local-Secrets.ts', '/Docs/*.MD', 'gen[A-C]/', '!KEEP.md'].map(p => compilePattern(p, true));
  assert.equal(matchesGitignore('local-secrets.TS', folded, 'src/local-secrets.TS'), true);
  assert.equal(matchesGitignore('a.md', folded, 'docs/a.md'), true);
  assert.equal(matchesGitignore('keep.MD', folded, 'docs/keep.MD'), false, 'negation folds too');
  assert.equal(matchesGitignore('GENb', folded, 'x/GENb', true), true);
  const exact = ['Local-Secrets.ts'].map(p => compilePattern(p, false));
  assert.equal(matchesGitignore('local-secrets.ts', exact, 'local-secrets.ts'), false);
  assert.equal(matchesGitignore('Local-Secrets.ts', exact, 'Local-Secrets.ts'), true);
  const { FOLD_CASE } = require('../out/ignore.js');
  assert.equal(FOLD_CASE, process.platform === 'win32' || process.platform === 'darwin');
});

// ── E. Every path into a bundle ──────────────────────────────────────────────

const ENTRY_TREE = {
  'packages/api/.gitignore': 'local-secrets.ts\n',
  'packages/api/local-secrets.ts': `export const key = "${FAKE}_NESTED";\n`,
  'packages/api/index.ts': 'export const api = "INCLUDED_API";\n',
  'prod.env': `DATABASE_URL=${FAKE}_ENV\n`,
  'config/service_account.json': `{"private_key":"${FAKE}_SA"}\n`,
  '.aws/credentials': `aws_secret_access_key=${FAKE}_AWS\n`,
  'src/main.ts': 'export const main = "INCLUDED_MAIN";\n',
};
const ENTRY_ALL = Object.keys(ENTRY_TREE);

test('Open Tabs mode: secrets and nested-ignored files are left out even when open', async (t) => {
  const root = makeTree(t, ENTRY_TREE);
  openTabs(t, root, ENTRY_ALL);
  const res = await bundle(root, 'tabs');
  assert.ok(!res.bundle.includes(FAKE), 'no secret content may come from an open tab');
  assert.ok(res.bundle.includes('INCLUDED_API') && res.bundle.includes('INCLUDED_MAIN'));
  assert.equal(res.fileCount, 3, 'main.ts, index.ts and the .gitignore itself');
});

test('Git Changes mode: secrets and nested-ignored files are left out even when modified', async (t) => {
  const root = makeTree(t, ENTRY_TREE);
  gitChanges(t, root, ENTRY_ALL);
  const res = await bundle(root, 'git');
  assert.ok(!res.bundle.includes(FAKE), 'no secret content may come from a changed file');
  assert.ok(res.bundle.includes('INCLUDED_API') && res.bundle.includes('INCLUDED_MAIN'));
  assert.equal(res.fileCount, 3);
});

test('explicit selection (picker / Bundle Errors) cannot pull in an excluded file', async (t) => {
  const root = makeTree(t, ENTRY_TREE);
  const res = await bundler.buildBundle(vscode.Uri.file(root), progress, token, 'project', 'standard', '', new Set(ENTRY_ALL));
  assert.ok(!res.bundle.includes(FAKE));
  assert.equal(res.fileCount, 3);
});

test('symbolic links are not followed in any mode', { skip: process.platform === 'win32' && 'needs symlink rights' }, async (t) => {
  const outside = makeTree(t, { 'id_rsa': `${FAKE}_KEY`, 'dir/inner.ts': `// ${FAKE}_DIR` });
  const root = makeTree(t, { 'src/main.ts': 'export const main = "INCLUDED_MAIN";\n' });
  fs.symlinkSync(path.join(outside, 'id_rsa'), path.join(root, 'notes.txt'));
  fs.symlinkSync(path.join(outside, 'dir'), path.join(root, 'linked'));
  const all = ['notes.txt', 'linked/inner.ts', 'src/main.ts'];

  assert.deepEqual(await scan(root), ['src/main.ts']);
  openTabs(t, root, all);
  const tabs = await bundle(root, 'tabs');
  assert.ok(!tabs.bundle.includes(FAKE), 'Open Tabs must not read through a link');
  assert.equal(tabs.fileCount, 1);
  gitChanges(t, root, all);
  const changed = await bundle(root, 'git');
  assert.ok(!changed.bundle.includes(FAKE), 'Git Changes must not read through a link');
  assert.equal(changed.fileCount, 1);
});

test('IgnoreIndex.classify says why a path is excluded', async (t) => {
  const root = makeTree(t, { ...ENTRY_TREE, 'node_modules/x/index.js': 'x', 'logo.png': 'x' });
  const index = await bundler.IgnoreIndex.load(vscode.Uri.file(root), false);
  assert.equal(await index.classify('src/main.ts'), 'ok');
  assert.equal(await index.classify('src/not-on-disk-yet.ts'), 'ok');
  assert.equal(await index.classify('prod.env'), 'secret');
  assert.equal(await index.classify('.aws/credentials'), 'secret');
  assert.equal(await index.classify('packages/api/local-secrets.ts'), 'ignored');
  assert.equal(await index.classify('node_modules/x/index.js'), 'builtin');
  assert.equal(await index.classify('logo.png'), 'builtin');
  assert.equal(await index.classify('../outside.ts'), 'ignored');
});

// ── Compact / Minimal: stripping must never change what the code means ───────

const ts = require('typescript');

const L = (...l) => l.join('\n');

test('compact: // inside JSX text is text, not a comment', () => {
  const src = L(
    'export const A = () => (',
    '  <p>Docs: https://example.com/docs and more</p> // a real comment',
    ');',
  );
  const want = L(
    'export const A = () => (',
    '  <p>Docs: https://example.com/docs and more</p>',
    ');',
  );
  for (const ext of ['.tsx', '.jsx', '.js']) { assert.equal(compactSource(src, ext), want, ext); }
});

test('compact: /* inside JSX text does not swallow the code after it', () => {
  const src = L(
    'const C = () => <li>Use /* to start a comment</li>;',
    '/* a real comment */',
    'export function important() { return 42; }',
    'const D = () => <li>and */ to end it</li>;',
  );
  const want = L(
    'const C = () => <li>Use /* to start a comment</li>;',
    'export function important() { return 42; }',
    'const D = () => <li>and */ to end it</li>;',
  );
  for (const ext of ['.tsx', '.jsx']) { assert.equal(compactSource(src, ext), want, ext); }
});

test('compact: a glob in JSX text keeps its /**/', () => {
  const src = 'const B = () => <code>src/**/*.ts</code>; // a real comment\nconst keep = 1;';
  assert.equal(compactSource(src, '.jsx'), 'const B = () => <code>src/**/*.ts</code>;\nconst keep = 1;');
  assert.equal(compactSource(src, '.tsx'), 'const B = () => <code>src/**/*.ts</code>;\nconst keep = 1;');
});

test('compact: JSX attributes, containers, fragments and nested elements', () => {
  const src = L(
    'const H = <div className="a // b" title=\'/* c */\' {...rest} data-x={y /* gone */}>',
    '  {/* gone */}',
    '  {cond && <b>it\'s // text</b>}',
    '  <>',
    '    # not a comment either   ',
    '',
    '',
    '',
    '    <A.B c:d="1" e-f />',
    '  </>',
    '</div>; // gone',
  );
  const want = L(
    'const H = <div className="a // b" title=\'/* c */\' {...rest} data-x={y }>',
    '  { }',
    '  {cond && <b>it\'s // text</b>}',
    '  <>',
    '    # not a comment either   ',
    '',
    '',
    '',
    '    <A.B c:d="1" e-f />',
    '  </>',
    '</div>;',
  );
  assert.equal(compactSource(src, '.tsx'), want);
});

test('compact: generics and comparisons in .ts/.tsx are not mistaken for JSX', () => {
  const tsSrc = L(
    'const a = <T>(x: T) => x; // gone',
    'const b = <any>window; // gone',
    'const c = d < e > (f); /* gone */',
    'function g<T extends object = {}>(x: T): Array<Map<string, T>> { return []; } // gone',
  );
  const out = compactSource(tsSrc, '.ts');
  assert.doesNotMatch(out, /gone/);
  assert.equal(out, tsSrc.replace(/ *\/\/ gone| *\/\* gone \*\//g, ''));

  const tsx = L(
    'const g1 = <T,>(x: T) => x; // gone',
    'const g2 = <T extends unknown>(x: T) => <b>{x as any} // kept</b>; // gone',
    'const lt = a < b ? <i/> : c > d; // gone',
    'const sh = 1 << n, sh2 = x<<y; // gone',
  );
  const out2 = compactSource(tsx, '.tsx');
  assert.equal(out2, tsx.replace(/ *\/\/ gone/g, ''));
});

test('compact: a .tsx file the scanner cannot follow is left exactly as it is', () => {
  // A generic function type in expression position looks like a JSX tag.
  const src = 'type Fn = <T>(x: T) => T; // https://example.com\n\n\n\nconst s = "x";   \n';
  assert.equal(compactSource(src, '.tsx'), src);
  // Unterminated string, unbalanced bracket, wrong closing tag.
  for (const bad of ['const a = "oops; // c\nb();', 'f(a]; // c', 'const e = <a>text</b>; // c', 'x = `open ${a} // c']) {
    assert.equal(compactSource(bad, '.tsx'), bad);
    assert.equal(stripJSComments(bad), bad);
  }
});

test('compact: directive comments survive (TypeScript, tooling, Go, shebang)', () => {
  const tsSrc = L(
    '/// <reference types="node" />',
    '// @ts-nocheck',
    '// an ordinary comment',
    '// @ts-expect-error legacy call',
    'foo(1 as any);',
    '// @ts-ignore',
    'bar(); // eslint-disable-line no-undef',
    '/* eslint-disable no-console */',
    '// prettier-ignore',
    'const m = [1, 0,',
    '           0, 1];',
    '/* istanbul ignore next */',
    'function f() {} /* c8 ignore next */',
    'const C = <A>{/* @ts-expect-error */}<B x={1} /></A>; /** ordinary */',
  );
  const want = L(
    '/// <reference types="node" />',
    '// @ts-nocheck',
    '// @ts-expect-error legacy call',
    'foo(1 as any);',
    '// @ts-ignore',
    'bar(); // eslint-disable-line no-undef',
    '/* eslint-disable no-console */',
    '// prettier-ignore',
    'const m = [1, 0,',
    '           0, 1];',
    '/* istanbul ignore next */',
    'function f() {} /* c8 ignore next */',
    'const C = <A>{/* @ts-expect-error */}<B x={1} /></A>;',
  );
  assert.equal(compactSource(tsSrc, '.tsx'), want);

  const go = L(
    '//go:build linux && amd64',
    '// +build linux,amd64',
    '',
    '// Package main is an ordinary comment.',
    'package main',
    '',
    '// #include <stdio.h>',
    'import "C"',
    'import _ "embed"',
    '',
    '//go:generate stringer -type=Kind',
    '//go:embed static/index.html',
    'var index string',
  );
  assert.equal(compactSource(go, '.go'), go.replace('// Package main is an ordinary comment.\n', ''));

  assert.equal(compactSource('#!/usr/bin/env -S node --import ./a/*.mjs\n// gone\nmain();\n', '.js'),
    '#!/usr/bin/env -S node --import ./a/*.mjs\nmain();\n');
  assert.equal(compactSource('#!/usr/bin/env ruby\n# frozen_string_literal: true\n# gone\nputs 1\n', '.rb'),
    '#!/usr/bin/env ruby\n# frozen_string_literal: true\nputs 1\n');
  assert.equal(compactSource('#!/usr/bin/env python3\n# -*- coding: utf-8 -*-\n# gone\n# type: ignore\nx = 1\n', '.py'),
    '#!/usr/bin/env python3\n# -*- coding: utf-8 -*-\n# type: ignore\nx = 1\n');
  assert.equal(compactSource('// swift-tools-version:5.9\n// gone\nimport PackageDescription\n', '.swift'),
    '// swift-tools-version:5.9\nimport PackageDescription\n');
});

test('compact: // and # lines inside multi-line strings of other languages are kept', () => {
  const cases = [
    ['.go', L('// gone', 'const js = `', "// keep: JS inside a Go raw string  ", '', '', '', "fetch('//cdn.example.com/x.js')", '`')],
    ['.java', L('// gone', 'String html = """', '    <script src="x.js"></script>', '    //cdn.example.com/lib.js', '    """;')],
    ['.cs', L('// gone', 'var s = @"first', '// keep: verbatim ""string""', 'last";', 'var r = """', '    // keep: raw string', '    """;')],
    ['.rs', L('// gone', 'let q = r#"', '// keep: inside "raw" string', 'SELECT 1', '"#;', "let c = '\"'; let l: &'static str = \"a", '// keep: plain strings span lines too', 'b";')],
    ['.kt', L('// gone', 'val s = """', '// keep: part of the string', '"""')],
    ['.swift', L('// gone', 'let s = """', '// keep: part of the string', '"""', 'let t = #"a "quoted" // keep"#')],
    ['.cpp', L('// gone', 'const char* s = R"sql(', '// keep: raw string', ')sql";', "int n = 1'000'000;")],
    ['.c', L('// gone', 'const char* s = "a\\', '// keep: continued string\\', 'b";')],
    ['.rb', L('# gone', 'text = <<~EOS', '  Hello', '  #{user.name}', '  # keep: Markdown heading', 'EOS', 'yaml = <<-YAML', 'a: 1', '# keep: YAML comment', '  YAML', "s = 'multi", "# keep: plain strings span lines", "'")],
    ['.py', L('# gone', "SCRIPT = '''#!/bin/sh", '# keep: shell comment', "echo hi  ", '', '', '', "'''")],
  ];
  for (const [ext, src] of cases) {
    assert.match(src, /gone/);
    const first = src.indexOf('\n') + 1;
    assert.equal(compactSource(src, ext), src.slice(first), ext);
  }
});

test('compact: YAML and shell files are not touched at all', () => {
  const y = 'run: |\n  # not ours to judge   \n\n\n\n  echo hi\n';
  for (const ext of ['.yaml', '.yml', '.sh', '.bash', '.md', '.json']) { assert.equal(compactSource(y, ext), y, ext); }
});

test('compact: Python string state survives a # earlier on the opening line', () => {
  const py = L('# gone', 'PROMPT = "#" + """', '# Heading inside the string', 'body', '"""', "URL = 'http://x/#frag' + '''", '# also text', "'''", 'x = 1  # inline stays');
  assert.equal(compactSource(py, '.py'), py.slice(py.indexOf('\n') + 1));
});

test('compact: nothing inside a template literal or string is tidied', () => {
  const tpl = 'const md = `line one  \n\n\n\nline two // not a comment\n${ a /* in a hole */ }   \n`;   \n\n\n\nconst n = 1; // gone';
  assert.equal(compactSource(tpl, '.ts'), 'const md = `line one  \n\n\n\nline two // not a comment\n${ a /* in a hole */ }   \n`;\n\nconst n = 1;');
  const cont = 'const s = "a  \\\n\\\n\\\n\\\n  b";   \nf();';
  assert.equal(compactSource(cont, '.js'), 'const s = "a  \\\n\\\n\\\n\\\n  b";\nf();');
});

test('compact: CRLF, bare CR and Unicode line separators', () => {
  // Code lines come out LF-terminated (as before); literals keep their bytes.
  assert.equal(compactSource('a(); // c\r\n\r\n\r\n\r\nconst t = `x  \r\n\r\n\r\n\r\ny`;   \r\n// d\r\nb();\r\n', '.ts'),
    'a();\n\nconst t = `x  \r\n\r\n\r\n\r\ny`;\nb();\n');
  assert.equal(compactSource('var s = @"a\r\n// keep\r\nb";   \r\n// gone\r\nint x;\r\n', '.cs'), 'var s = @"a\r\n// keep\r\nb";\nint x;\n');
  // In JavaScript a bare CR or U+2028 ends a // comment; the code after it stays.
  assert.equal(compactSource('a(); // c\rb();', '.js'), 'a(); \rb();');
  assert.equal(compactSource('a(); // c\u2028b();', '.js'), 'a(); \u2028b();');
  // Elsewhere a bare-CR file would look like one long line: leave it alone.
  for (const ext of ['.c', '.go', '.py', '.rb']) { assert.equal(compactSource('// c\r# c\rx = 1\r', ext), '// c\r# c\rx = 1\r', ext); }
});

test('compact: the source no longer promises stable line numbers', () => {
  // Removing comment lines and collapsing blank lines moves everything below.
  const out = compactSource('a();\n\n\n\n/* one\n   two */\nb();\n', '.js');
  assert.equal(out, 'a();\n\nb();\n');
  for (const f of ['bundler.ts', 'stripper.ts']) {
    const text = fs.readFileSync(path.join(__dirname, '..', 'src', f), 'utf8');
    assert.doesNotMatch(text, /keep line numbers stable/i, f);
  }
});

test('compact: removing a comment never joins or splits tokens', () => {
  assert.equal(compactSource('return/**/x; a+/**/+b; a-/* c */-b;', '.js'), 'return x; a+ +b; a- -b;');
  // A block comment containing a newline is a line break to the parser (ASI).
  assert.equal(compactSource('const f = () => { return a /* one\n two */ + b }', '.js'), 'const f = () => { return a\n + b }');
  assert.equal(compactSource('x = y /* c */ / z /* d */ / 2;', '.js'), 'x = y  / z  / 2;');
  // A regex after `if (…)`, after a keyword, and one that contains quote or comment characters.
  const re = 'if (ok) /https?:\\/\\//.test(u) && go(); // gone\nconst r = x ? /[/"\'`]/ : /\\/\\*/g; // gone\nreturn typeof /\'/; // gone';
  assert.equal(compactSource(re, '.js'), re.replace(/ \/\/ gone/g, ''));
});

test('compact: C line splices keep their comment', () => {
  const c = '#define A 1 \\\n// spliced into the macro\nint x;\n// path C:\\dir\\\nint hidden = 1;\n// gone\nint y;\n';
  assert.equal(compactSource(c, '.c'), c.replace('// gone\n', ''));
  // "\" + spaces + newline: compilers disagree on whether that splices, so
  // the comment stays, and trimming must not turn it into a certain splice.
  assert.equal(compactSource('// note \\   \nint z;   \n', '.c'), '// note \\   \nint z;   \n');
  assert.equal(compactSource('int a = 1; \\   \nint b;   \n', '.c'), 'int a = 1; \\   \nint b;\n');
});

test('compact: Ruby stops at the first construct it cannot classify', () => {
  const src = L('# gone', 'x = 1', "list = puts %w[a b] if y /2/i =~ 'z", "# inside a string or a comment? Ruby needs to know what y is", "'", '# kept: after the stop point', '=begin', '# kept: block comment', '=end');
  assert.equal(compactSource(src, '.rb'), src.slice(src.indexOf('\n') + 1));
  const data = L('# gone', 'puts DATA.read', '__END__', '# kept: data section', '', '', '', 'x');
  assert.equal(compactSource(data, '.rb'), data.slice(data.indexOf('\n') + 1));
});

test('compact: real comments are still removed in every supported language', () => {
  const slash = (code) => L('// file header', '', '', '', code, '    // indented note   ', code + '   ', '');
  const hash = (code) => L('# file header', '', '', '', code, '    # indented note   ', code + '   ', '');
  const cases = [
    ['.js', slash, 'let a = 1;'], ['.mjs', slash, 'let a = 1;'], ['.cjs', slash, 'let a = 1;'],
    ['.jsx', slash, 'let a = <b>1</b>;'], ['.ts', slash, 'let a: number = 1;'], ['.tsx', slash, 'let a = <b>1</b>;'],
    ['.go', slash, 'var a = 1'], ['.rs', slash, 'let a = 1;'], ['.java', slash, 'int a = 1;'],
    ['.kt', slash, 'val a = 1'], ['.swift', slash, 'let a = 1'], ['.c', slash, 'int a = 1;'],
    ['.cpp', slash, 'int a = 1;'], ['.cs', slash, 'int a = 1;'],
    ['.py', hash, 'a = 1'], ['.rb', hash, 'a = 1'],
  ];
  for (const [ext, make, code] of cases) {
    assert.equal(compactSource(make(code), ext), L('', '', code, code, ''), ext);
  }
  // JS/TS also loses trailing and block comments; JSDoc goes with its line.
  assert.equal(compactSource('/**\n * Doc.\n */\nfunction f(a /* in */, b) { // why\n  return a; /* out */\n}\n', '.ts'),
    'function f(a , b) {\n  return a;\n}\n');
});

// Token sequence of a JS/TS/JSX/TSX source as the TypeScript parser sees it —
// comments are trivia and never appear.
function tokenShape(text, ext) {
  const kind = { '.tsx': ts.ScriptKind.TSX, '.jsx': ts.ScriptKind.JSX, '.ts': ts.ScriptKind.TS }[ext] ?? ts.ScriptKind.JS;
  const sf = ts.createSourceFile('x' + ext, text, ts.ScriptTarget.Latest, false, kind);
  const out = [];
  const visit = (node) => {
    let kids = 0;
    out.push(ts.SyntaxKind[node.kind]);
    ts.forEachChild(node, (c) => { kids++; visit(c); });
    if (!kids && node.kind < ts.SyntaxKind.FirstNode) { out.push(text.slice(node.getStart(sf, false), node.end)); }
  };
  visit(sf);
  return { tokens: out, errors: sf.parseDiagnostics.length };
}

// Every real comment says STRIPME; every KEEP sits in a string, template, regex or JSX text.
const TRICKY = [
  ['.js', 'if (ok) /https?:\\/\\//.test(u) && go(); // STRIPME'],
  ['.js', 'while (x) /a\\/*b/.exec(s); /* STRIPME */ for (;;) /"/.test(q);'],
  ['.js', 'const a = b[i] / 2 / c; // STRIPME\nconst d = (e) / f /* STRIPME */ / g;'],
  ['.js', 'const r = x ? /[/"\'`]/ : /\\//g; // STRIPME'],
  ['.js', 'v = typeof /re/ + void /x\\/\\//; // STRIPME\nfunction f() { return /=\\/\\*/.test(a) } // STRIPME'],
  ['.js', 'x = a++ / 2; y = b-- / /re/.source.length; // STRIPME\nz = i++ // STRIPME\n/ 2;'],
  ['.js', 'const o = { return: 1, typeof: 2 }; o.return / 2; o.typeof / 3 / 4; // STRIPME'],
  ['.js', 'const t = `a // KEEP ${ b /* KEEP */ + `n ${ "}" } // KEEP` } /* KEEP */ \\` ${ {a:1}.a }`; // STRIPME'],
  ['.js', 'const s = "// KEEP /* KEEP"; const q = \'/* KEEP */ // KEEP\'; /* STRIPME */'],
  ['.js', 'a = b /* STRIPME */\n  /c/g.d;\nlabel: for (const k of /x/[Symbol.split]("y")) continue label; // STRIPME'],
  ['.js', 'x = y /*STRIPME*//z/ 1;\nfoo(/* STRIPME */)\nvar a/* STRIPME */=/* STRIPME */1;'],
  ['.js', 'const re = /[\\]/]\\/\\//u; const n = 4 /2/ 1; // STRIPME'],
  ['.js', 'class A { static #p = /x/; get in() { return 1 } of() { return this.in / 2 /1 } } // STRIPME'],
  ['.js', 'a = {} // STRIPME\nb = function () {} // STRIPME\n;[1].map(x => x / 2 /* STRIPME */)'],
  ['.js', 'for await (const x of y) /re/.test(x); // STRIPME\nasync function g() { await /re/.exec(z); }'],
  ['.js', 'const multi = "a\\\n  // KEEP in continued string   \\\n\\\n\\\n\\\nb"; // STRIPME'],
  ['.js', 'x = a\n/* STRIPME\n   more */\n++b\ny = c /* STRIPME\n */ ++d'],
  ['.js', 'x = 1 /* STRIPME */ + /* STRIPME */ +2; y = a /* STRIPME */ - /* STRIPME */ -b; z = a+/**/+b; w = a-/**/-b;'],
  ['.js', 'if (a) {} /re/.test(b); // STRIPME\nswitch (k) { case /x/.test(k): break; default: /y/.test(k) }'],
  ['.js', '#!/usr/bin/env node\n// STRIPME\nconsole.log(1 << 2, a<<b, c <<= d);'],
  ['.js', 'const el = <div>plain .js file with JSX // KEEP</div>; // STRIPME'],
  ['.ts', 'const a = <T>(x: T) => x; // STRIPME\nconst b = <any>window; const c = a < b > (d); /* STRIPME */'],
  ['.ts', 'function f<T extends object = {}>(x: T): Array<Map<string, T>> { return [] } // STRIPME\nconst v = x! / 2 / y!.z; // STRIPME'],
  ['.ts', 'type Fn = <T>(x: T) => T; // STRIPME\ninterface I { <T>(x: T): T; new <T>(x: T): I } /* STRIPME */\nlet u: number | undefined; const w = u! / 2;'],
  ['.ts', 'enum E { A = 1 << 2, B = A / 2 } // STRIPME\nconst g = a as number / 2; declare const d: unique symbol; // STRIPME'],
  ['.ts', 'const big = 1_000n / 2n; const h = 0x1f / .5 / 1e-3; // STRIPME\nlet x = a ?? b / c; x ??= /re/.source; // STRIPME'],
  ['.tsx', 'export const A = () => (\n  <p>Docs: https://example.com/docs // KEEP</p> // STRIPME\n);'],
  ['.tsx', 'const B = () => <li>Use /* KEEP to start</li>;\nexport function important() { return 42; } // STRIPME\nconst D = () => <li>and */ to end it</li>;'],
  ['.jsx', 'const G = () => <code>src/**/*.ts # KEEP</code>; /* STRIPME */'],
  ['.tsx', 'const H = <div className="a // KEEP" title=\'/* KEEP */\' {...rest} data-x={y /* STRIPME */}>\n  {/* STRIPME */}\n  {cond && <b>it\'s // KEEP</b>}\n  {list.map(x => <i key={x}>{x / 2}</i>) /* STRIPME */}\n</div>; // STRIPME'],
  ['.tsx', 'const F = <>\n  text // KEEP\n  <A.B c:d="1" e-f />\n  <></>\n</>; // STRIPME'],
  ['.tsx', 'const g1 = <T,>(x: T) => x; // STRIPME\nconst g2 = <T extends unknown>(x: T) => <b>{x as any}</b>; // STRIPME\nconst lt = a < b ? <i/> : c > d; // STRIPME'],
  ['.tsx', 'function C() { if (x) return <a href="//KEEP">x</a>; // STRIPME\n  return y < z ? null : <Foo<Bar> render={() => <p>a {/* STRIPME */} b</p>} />; }'],
  ['.tsx', 'const J = <div\n  // STRIPME\n  a="1" /* STRIPME */\n  b={`t // KEEP ${1}`}\n>\n  don\'t "quote" // KEEP\n  <br />\n</div>;'],
  ['.tsx', 'const K = <A b=<i>x // KEEP</i> c={<u>/* KEEP */</u>} />; const m = 1 << 2; const n = x<<y; // STRIPME'],
  ['.tsx', 'const M = cond ? <p>{`a${<b>// KEEP</b>}`}</p> : <p>\n\n\n   trailing   \n\n\n</p>; // STRIPME'],
  ['.jsx', 'export default <App />; // STRIPME\nfunction r() { return <ul>{items.map((i) => (<li key={i}>{i} // KEEP</li>))}</ul>; }'],
  ['.jsx', 'const p = <p>&nbsp;&lt;// KEEP &gt; {"//KEEP"} {\'/*KEEP*/\'} {/re\\/\\//.test(a) ? 1 : 2}</p> /* STRIPME */;'],
];

test('compact property: JS/TS/JSX output has exactly the input\'s non-comment tokens', () => {
  for (const [ext, src] of TRICKY) {
    const label = `${ext} ${JSON.stringify(src)}`;
    const before = tokenShape(src, ext);
    assert.equal(before.errors, 0, `test input must parse: ${label}`);
    const out = compactSource(src, ext);
    if (out === src) { continue; }   // skipped: nothing can have gone wrong
    assert.deepEqual(tokenShape(out, ext), before, label);
    assert.equal((out.match(/KEEP/g) ?? []).length, (src.match(/KEEP/g) ?? []).length, label);
  }
});

test('compact property: the tricky inputs are stripped, not skipped', () => {
  for (const [ext, src] of TRICKY) {
    assert.doesNotMatch(compactSource(src, ext), /STRIPME/, `${ext} ${JSON.stringify(src)}`);
  }
});

test('compact property: this repository\'s own sources keep their tokens', () => {
  const root = path.join(__dirname, '..');
  const files = [
    ...fs.readdirSync(path.join(root, 'src')).map(f => path.join('src', f)),
    ...fs.readdirSync(path.join(root, 'out')).filter(f => f.endsWith('.js')).map(f => path.join('out', f)),
    path.join('media', 'panel.js'),
  ];
  let stripped = 0;
  for (const rel of files) {
    const ext = path.extname(rel);
    const src = fs.readFileSync(path.join(root, rel), 'utf8');
    const out = compactSource(src, ext);
    if (out !== src) { stripped++; }
    assert.deepEqual(tokenShape(out, ext), tokenShape(src, ext), rel);
    assert.ok(out.length <= src.length, rel);
  }
  assert.ok(stripped >= files.length - 1, 'the scanner should follow ordinary TypeScript and JavaScript');
});

test('compact: scanning is linear', () => {
  const unit = 'const a = b / c; // note\nconst s = "x//y"; /* block */ const t = `q ${a} // r`;\nif (a) /re/.test(s);\nconst e = <p>text // here {a}</p>;\n\n\n';
  const big = unit.repeat(40000);   // ≈ 6 MB
  const t0 = Date.now();
  const out = compactSource(big, '.jsx');
  const ms = Date.now() - t0;
  assert.ok(out.length < big.length && !out.includes('note') && out.includes('text // here'));
  assert.ok(ms < 5000, `took ${ms} ms`);
  // Pathological: a megabyte of spaces, a megabyte of slashes.
  const t1 = Date.now();
  compactSource('x = 1;' + ' '.repeat(1 << 20) + 'y\n' + '/ '.repeat(1 << 19) + '\n', '.js');
  compactSource('x = 1' + ' '.repeat(1 << 20) + 'y\n' + '# c\n'.repeat(1 << 17), '.py');
  assert.ok(Date.now() - t1 < 5000);
});
