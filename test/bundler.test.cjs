require('./vscode-stub.cjs');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
  compilePattern, matchesGitignore, shouldIgnore, isUnderIgnoredDir,
  compactSource, stripJSComments, estimateTokens,
} = require('../out/bundler.js');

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

test('gitignore compilation refuses patterns that would backtrack', () => {
  assert.equal(compilePattern('**/'.repeat(12) + 'x') !== null, true, 'runs of **/ collapse to one');
  assert.equal(compilePattern('a*a*a*a*a*a*a*a*a*a*b'), null, 'too many wildcards');
  assert.equal(compilePattern('x'.repeat(300)), null, 'too long');
  const r = compilePattern('**/'.repeat(12) + 'x');
  const deep = Array(80).fill('d').join('/') + '/x';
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

// ── Compact / Minimal: stripping must never change what the code means ───────

const ts = require('typescript');
const fs = require('node:fs');
const path = require('node:path');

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
