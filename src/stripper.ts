// ── Compact / Minimal: comment stripping + whitespace tidy ───────────────────
//
// The one rule: stripping must never change what the program means. Every
// scanner below classifies the source into
//
//   • literals  — strings, template literals, heredocs, JSX text … copied to the
//                 output byte for byte (no trimming, no blank-line collapsing),
//   • comments  — candidates for removal,
//   • code      — everything else; only here is whitespace tidied.
//
// and gives up (returns null → the file is bundled unchanged) the moment the
// input stops making sense to it: an unterminated string, a bracket that does
// not match, a JSX closing tag with the wrong name. Saving fewer tokens is
// acceptable; corrupting code is not.
//
// Output line numbers are NOT stable: removed comment lines and collapsed
// blank lines shift everything below them.

const LIT = 0;    // must reach the output exactly as written
const LINE = 1;   // line comment (// … or # …), without its line terminator
const BLOCK = 2;  // block comment

type Lang = 'js' | 'py' | 'rb' | 'c' | 'go' | 'rs' | 'java' | 'kt' | 'swift' | 'cs';

const LANG_BY_EXT = new Map<string, Lang>([
  ['.ts', 'js'], ['.tsx', 'js'], ['.js', 'js'], ['.jsx', 'js'], ['.mjs', 'js'], ['.cjs', 'js'],
  ['.py', 'py'], ['.rb', 'rb'], ['.go', 'go'], ['.rs', 'rs'], ['.java', 'java'], ['.kt', 'kt'],
  ['.swift', 'swift'], ['.c', 'c'], ['.cpp', 'c'], ['.cs', 'cs'],
]);

// ── Comments that are really instructions to a compiler or tool ──────────────
//
// These survive stripping. Compiler-facing ones (@ts-expect-error, //go:build,
// frozen_string_literal, swift-tools-version …) change what the code means.
// Linter / formatter / coverage pragmas (eslint-disable, prettier-ignore,
// istanbul ignore, noqa, NOLINT …) are kept too: they cost a handful of tokens,
// they tell the model a violation is deliberate, and a reply applied back to
// disk without them fails lint or coverage gates.

const TRIPLE_SLASH = /^\/\/\/\s*<(?:reference|amd-module|amd-dependency)\b/;
// gofmt's own definition of a directive (//word:word, no space) plus the forms
// that predate it.
const GO_DIRECTIVE = /^\/\/(?:[a-z0-9]+:[a-z0-9]|(?:export|extern|line|sys|sysnb) |nolint\b|\s?\+build\b|\s?Code generated .* DO NOT EDIT\.)/;
const CODING_DECL = /coding[:=]\s*[-\w.]+/;
const ESLINT_GLOBALS = /^globals?\s+[\w$]/;   // /* global foo, bar */ — block comments only
const FALLTHROUGH = /^(?:intentional(?:ly)? )?falls?[ \t-]*thr(?:ough|u)\b/i;
const PRAGMA = new RegExp('^(?:' + [
  // TypeScript / JavaScript toolchain
  '@ts-(?:expect-error|ignore|nocheck|check)\\b',
  '@(?:jsx|jsxFrag|jsxImportSource|jsxRuntime|flow|noflow|generated|vite-ignore)\\b',
  'eslint(?:-disable|-enable|-env)?\\b', 'prettier-ignore\\b',
  'istanbul ignore\\b', '(?:c8|v8|node:coverage) ignore\\b', 'biome-ignore\\b',
  'deno-(?:lint|fmt)-ignore\\b', 'tslint:', 'jshint\\b', 'jslint\\b',
  'webpack[A-Z]\\w*:', '[#@]__(?:PURE|NO_SIDE_EFFECTS)__',
  // Python
  'type:', 'noqa\\b', 'pylint:', 'pragma:', 'fmt:', 'mypy:', 'pyright:', 'ruff:',
  'isort:', 'flake8:', 'yapf:', 'nosec\\b', 'cython:', 'distutils:',
  // Ruby magic comments and friends
  'frozen_string_literal:', 'warn_indent:', 'shareable_constant_value:', 'typed:',
  'rubocop:', ':nocov:', '-\\*-',
  // C / C++
  'NOLINT', 'clang-format\\b', 'IWYU pragma:', 'cppcheck-suppress\\b', 'coverity\\[',
  'LCOV_EXCL', 'GCOVR?_EXCL',
  // JVM, .NET, Swift
  'noinspection\\b', 'CHECKSTYLE[:.]', 'NOSONAR\\b', '\\$NON-NLS', '@formatter:',
  'spotless:', 'ktlint-', 'ReSharper\\b', '<auto-?generated',
  'swift-tools-version', 'swiftlint:', 'swiftformat:', 'sourcery:',
].join('|') + ')');

function isDirective(src: string, s: number, e: number, kind: number, lang: Lang): boolean {
  const head = src.slice(s, Math.min(e, s + 200));
  if (lang === 'js' && kind === LINE && TRIPLE_SLASH.test(head)) { return true; }
  if (lang === 'go' && GO_DIRECTIVE.test(head)) { return true; }
  if (lang === 'py' || lang === 'rb') {
    if (head.startsWith('#!') || CODING_DECL.test(head)) { return true; }
  }
  const body = head.replace(/^(?:\/\/+|\/\*+|#+)[!*]*\s*/, '');
  if (lang === 'js' && kind === BLOCK && ESLINT_GLOBALS.test(body)) { return true; }
  return PRAGMA.test(body) || FALLTHROUGH.test(body);
}

// ── Shared helpers ───────────────────────────────────────────────────────────

function eol(src: string, i: number): number {
  const e = src.indexOf('\n', i);
  return e === -1 ? src.length : e;
}

// Start of the line holding `pos` when only spaces/tabs precede `pos` on it, else -1.
function blankBefore(src: string, pos: number): number {
  let j = pos;
  while (j > 0) {
    const c = src.charCodeAt(j - 1);
    if (c !== 32 && c !== 9) { break; }
    j--;
  }
  return j === 0 || src.charCodeAt(j - 1) === 10 ? j : -1;
}

// Index just past the newline that ends the line when only whitespace follows
// `pos` on it (src.length at end of file), else -1.
function blankAfter(src: string, pos: number): number {
  const n = src.length;
  let j = pos;
  while (j < n) {
    const c = src.charCodeAt(j);
    if (c !== 32 && c !== 9 && c !== 13) { break; }
    j++;
  }
  if (j === n) { return n; }
  return src.charCodeAt(j) === 10 ? j + 1 : -1;
}

function lastNonBlank(src: string, from: number, to: number): number {
  let j = to;
  while (j > from) {
    const c = src.charCodeAt(j - 1);
    if (c !== 32 && c !== 9 && c !== 13) { return c; }
    j--;
  }
  return -1;
}

// ── Rendering: drop the removable comments, tidy the code in between ─────────

function removable(src: string, s: number, e: number, kind: number, lang: Lang): boolean {
  if (isDirective(src, s, e, kind, lang)) { return false; }
  if (lang === 'js') { return true; }
  // Everything else: only a line comment that has its line to itself. Inline
  // and block comments stay — the scanners for these languages are deliberately
  // small, and a whole-line comment is the case they can be sure about.
  if (kind !== LINE) { return false; }
  const ls = blankBefore(src, s);
  if (ls < 0) { return false; }
  // A form feed, vertical tab or Unicode line separator may end the comment
  // early in some of these languages.
  if (/[\f\v\u0085\u2028\u2029]|\r(?!$)/.test(src.slice(s, e))) { return false; }
  // Backslash-newline splices lines (C preprocessor, Python, Ruby): a comment
  // that ends in one swallows the next line, and one that follows one belongs
  // to the previous line.
  if (lastNonBlank(src, s, e) === 92) { return false; }
  if (ls > 0 && lastNonBlank(src, 0, ls - 1) === 92) { return false; }
  return true;
}

function rtrim(line: string): string {
  let j = line.length;
  while (j > 0) {
    const c = line.charCodeAt(j - 1);
    if (c !== 32 && c !== 9 && c !== 13) { break; }
    j--;
  }
  if (j === line.length) { return line; }
  // "\  " + newline is not a line splice; "\" + newline is. Leave it.
  if (j > 0 && line.charCodeAt(j - 1) === 92) { return line; }
  return line.slice(0, j);
}

// Trailing whitespace off every complete line, runs of blank lines down to one.
// `open` means the text is followed by a literal on the same line, so its last
// line is not complete and keeps its trailing whitespace.
function tidy(code: string, open: boolean): string {
  const lines = code.split('\n');
  const last = lines.length - (open ? 1 : 0);
  for (let k = 0; k < last; k++) { lines[k] = rtrim(lines[k]); }
  return lines.join('\n').replace(/\n{3,}/g, '\n\n');
}

function render(src: string, regions: number[], lang: Lang, doTidy: boolean): string {
  const out: string[] = [];
  let code = '';
  let pos = 0;
  const flush = (open: boolean): void => {
    if (code) { out.push(doTidy ? tidy(code, open) : code); code = ''; }
  };
  for (let r = 0; r < regions.length; r += 3) {
    const s = regions[r], e = regions[r + 1], kind = regions[r + 2];
    if (kind === LIT || !removable(src, s, e, kind, lang)) {
      // A kept line comment is ordinary code as far as tidying goes.
      if (kind === LINE) { continue; }
      code += src.slice(pos, s);
      flush(true);
      out.push(src.slice(s, e));
      pos = e;
      continue;
    }
    const ls = blankBefore(src, s);
    const le = ls >= pos ? blankAfter(src, e) : -1;
    if (le !== -1) {
      // The comment has its line(s) to itself: the lines go, newline included.
      code += src.slice(pos, ls);
      pos = le;
      continue;
    }
    code += src.slice(pos, s);
    if (kind === BLOCK) {
      if (/[\n\r\u2028\u2029]/.test(src.slice(s, e))) {
        // A comment containing a line break IS a line break to the parser (ASI).
        if (ls < 0) { code += '\n'; }
      } else if (s > 0 && e < src.length && src.charCodeAt(s - 1) > 32 && src.charCodeAt(e) > 32) {
        code += ' ';   // a/**/b must not become one token
      }
    }
    pos = e;
  }
  code += src.slice(pos);
  flush(false);
  return out.join('');
}

// ── JavaScript / TypeScript / JSX ────────────────────────────────────────────
//
// One pass, one stack. The stack holds every open bracket, template `${`,
// JSX element and JSX `{}` container, so the scanner always knows whether it
// is looking at code, template text, a JSX tag or JSX text.
//
// Two decisions need context:
//   • `/`  — regex literal or division?
//   • `<`  — JSX element or less-than? (never JSX in .ts, where `<T>x` is a cast)
// Both are answered by `prefix`: is an expression expected here? That is true
// after an operator, an opening bracket, a keyword like `return`, the `)` of
// `if (…)` / `while (…)` / `for (…)`, and `}`.
//
// Anything that does not add up returns null.

const PREFIX_KEYWORDS = new Set([
  'return', 'typeof', 'instanceof', 'in', 'of', 'new', 'delete', 'throw', 'case',
  'void', 'yield', 'await', 'else', 'do', 'default',
]);

const F_PAREN = 0, F_PAREN_HEAD = 1, F_BRACKET = 2, F_BRACE = 3,
  F_TPL = 4,          // ${ … } inside a template literal
  F_CHILD_EXPR = 5,   // { … } among JSX children
  F_ATTR_EXPR = 6,    // { … } inside a JSX opening tag
  F_TAG = 7,          // JSX element, still inside its opening tag
  F_CHILDREN = 8;     // JSX element, between its opening and closing tag

const M_CODE = 0, M_TPL = 1, M_TAG = 2, M_TEXT = 3;

function isIdPart(c: number): boolean {
  if (c < 128) {
    return (c >= 97 && c <= 122) || (c >= 65 && c <= 90) || (c >= 48 && c <= 57) || c === 95 || c === 36;
  }
  // Non-ASCII: identifier characters, except the Unicode spaces and line ends.
  return !(c === 0xA0 || c === 0x1680 || (c >= 0x2000 && c <= 0x200A) || c === 0x2028 || c === 0x2029 ||
           c === 0x202F || c === 0x205F || c === 0x3000 || c === 0xFEFF);
}

function isJsxNameStart(c: number): boolean {
  return (c >= 97 && c <= 122) || (c >= 65 && c <= 90) || c === 95 || c === 36 || (c >= 128 && isIdPart(c));
}

function isJsxNamePart(c: number): boolean {
  return isIdPart(c) || c === 45 || c === 46 || c === 58;   // - . :
}

function isLineEnd(c: number): boolean {
  return c === 10 || c === 13 || c === 0x2028 || c === 0x2029;
}

function scanJs(src: string, jsx: boolean): number[] | null {
  const n = src.length;
  const regions: number[] = [];
  const stack: number[] = [];
  const tags: string[] = [];
  let mode = M_CODE;
  let i = 0;
  let prefix = true;
  let lastWord = '', prevWord = '';
  let afterDot = false;
  let templates = 0, tplStart = 0;   // open template literals; start of the outermost
  let textStart = 0;                 // start of the current run of JSX text
  let angle = 0;                     // depth of <type arguments> in the current opening tag
  let tagPrev = 0;                   // previous significant character in the opening tag

  // Nothing inside a template literal is reported: the whole literal, `${}`
  // parts included, is one region.
  const emit = (s: number, e: number, kind: number): void => {
    if (templates === 0 && e > s) { regions.push(s, e, kind); }
  };
  const lineEnd = (from: number): number => {
    let j = from;
    while (j < n && !isLineEnd(src.charCodeAt(j))) { j++; }
    return j;
  };
  const top = (): number => (stack.length ? stack[stack.length - 1] : -1);

  // `<` at i, in expression position: a JSX element — or, in .tsx, the type
  // parameters of a generic arrow function (`<T,>(x: T) => x`, `<T extends U>`)?
  const jsxStartsAt = (): boolean => {
    const d = src.charCodeAt(i + 1);
    if (d === 62) { return true; }   // <>
    if (!isJsxNameStart(d)) { return false; }
    let j = i + 2;
    while (j < n && isJsxNamePart(src.charCodeAt(j))) { j++; }
    const name = src.slice(i + 1, j);
    while (j < n && src.charCodeAt(j) <= 32) { j++; }
    const e = src.charCodeAt(j);
    if (e === 44 || e === 61) { return false; }                        // <T,  <T =
    if (name === 'const' && isJsxNameStart(e)) { return false; }       // <const T
    if (src.startsWith('extends', j) && !isJsxNamePart(src.charCodeAt(j + 7))) {
      let k = j + 7;
      while (k < n && src.charCodeAt(k) <= 32) { k++; }
      const f = src.charCodeAt(k);
      return f === 61 || f === 62 || f === 47;   // an attribute called `extends`
    }
    return true;
  };
  const openElement = (): void => {   // i is at `<`
    if (src.charCodeAt(i + 1) === 62) {
      stack.push(F_CHILDREN); tags.push('');
      i += 2; mode = M_TEXT; textStart = i;
      return;
    }
    let j = i + 1;
    while (j < n && isJsxNamePart(src.charCodeAt(j))) { j++; }
    stack.push(F_TAG); tags.push(src.slice(i + 1, j));
    i = j; mode = M_TAG; angle = 0; tagPrev = 0;
  };
  const closeElement = (): void => {  // i is just past the element
    stack.pop(); tags.pop();
    const t = top();
    if (t === F_CHILDREN) { mode = M_TEXT; textStart = i; }
    else if (t === F_TAG) { mode = M_TAG; tagPrev = 0; }
    else { mode = M_CODE; prefix = false; lastWord = ''; }
  };

  if (src.charCodeAt(0) === 0xFEFF) { i = 1; }
  if (src.startsWith('#!', i)) {   // hashbang
    const e = lineEnd(i);
    regions.push(i, e, LIT);
    i = e;
  }

  while (i < n) {
    const c = src.charCodeAt(i);

    if (mode === M_CODE) {
      if (c <= 32) { i++; continue; }

      if (c >= 48 && c <= 57) {   // number
        let j = i + 1;
        while (j < n) {
          const d = src.charCodeAt(j);
          if (!isIdPart(d) && d !== 46) { break; }
          j++;
        }
        i = j; prefix = false; lastWord = ''; afterDot = false;
        continue;
      }

      if (c === 35 || isIdPart(c)) {   // identifier, keyword, #private
        let j = i + 1;
        while (j < n && isIdPart(src.charCodeAt(j))) { j++; }
        if (!afterDot && c >= 97 && c <= 122 && j - i <= 10) {
          const w = src.slice(i, j);
          prevWord = lastWord; lastWord = w;
          prefix = PREFIX_KEYWORDS.has(w);
        } else {
          lastWord = ''; prefix = false;   // a property name (a.return) is never a keyword
        }
        afterDot = false;
        i = j;
        continue;
      }

      if (c > 127) { i++; continue; }   // Unicode space or line separator

      if (c === 47) {   // /
        const d = src.charCodeAt(i + 1);
        if (d === 47) {
          const e = lineEnd(i + 2);
          emit(i, e, LINE);
          i = e;
          continue;
        }
        if (d === 42) {
          const e = src.indexOf('*/', i + 2);
          if (e === -1) { return null; }
          emit(i, e + 2, BLOCK);
          i = e + 2;
          continue;
        }
        afterDot = false; lastWord = '';
        if (!prefix) { prefix = true; i++; continue; }   // division
        // Regex literal: runs to an unescaped / outside a [class], on this line.
        let j = i + 1;
        let inClass = false;
        for (;;) {
          if (j >= n) { return null; }
          const r = src.charCodeAt(j);
          if (isLineEnd(r)) { return null; }
          if (r === 92) {
            if (j + 1 >= n || isLineEnd(src.charCodeAt(j + 1))) { return null; }
            j += 2;
            continue;
          }
          if (r === 91) { inClass = true; }
          else if (r === 93) { inClass = false; }
          else if (r === 47 && !inClass) { break; }
          j++;
        }
        i = j + 1; prefix = false;
        continue;
      }

      afterDot = false;
      const word = lastWord;
      lastWord = '';

      switch (c) {
        case 34: case 39: {   // " '
          let j = i + 1;
          let spans = false;
          for (;;) {
            if (j >= n) { return null; }
            const d = src.charCodeAt(j);
            if (d === c) { break; }
            if (d === 92) {
              const x = src.charCodeAt(j + 1);
              if (isLineEnd(x)) { spans = true; }   // line continuation
              j += x === 13 && src.charCodeAt(j + 2) === 10 ? 3 : 2;
              continue;
            }
            if (d === 10 || d === 13) { return null; }
            j++;
          }
          if (spans) { emit(i, j + 1, LIT); }
          i = j + 1; prefix = false;
          continue;
        }
        case 96:   // `
          if (templates === 0) { tplStart = i; }
          templates++;
          mode = M_TPL; i++;
          continue;
        case 40:   // (
          stack.push(word === 'if' || word === 'while' || word === 'for' || word === 'with' ||
                     (word === 'await' && prevWord === 'for') ? F_PAREN_HEAD : F_PAREN);
          prefix = true; i++;
          continue;
        case 41: {   // )
          const k = stack.pop();
          if (k !== F_PAREN && k !== F_PAREN_HEAD) { return null; }
          prefix = k === F_PAREN_HEAD;   // a statement follows `if (…)`
          i++;
          continue;
        }
        case 91:   // [
          stack.push(F_BRACKET); prefix = true; i++;
          continue;
        case 93:   // ]
          if (stack.pop() !== F_BRACKET) { return null; }
          prefix = false; i++;
          continue;
        case 123:   // {
          stack.push(F_BRACE); prefix = true; i++;
          continue;
        case 125: {   // }
          const k = stack.pop();
          i++;
          if (k === F_BRACE) { prefix = true; }
          else if (k === F_TPL) { mode = M_TPL; }
          else if (k === F_CHILD_EXPR) { mode = M_TEXT; textStart = i; }
          else if (k === F_ATTR_EXPR) { mode = M_TAG; tagPrev = 125; }
          else { return null; }
          continue;
        }
        case 60:   // <
          if (jsx && prefix && jsxStartsAt()) { openElement(); continue; }
          // Take << whole, or its second < would sit in expression position.
          i += src.charCodeAt(i + 1) === 60 ? 2 : 1;
          prefix = true;
          continue;
        case 46:   // .
          if (src.charCodeAt(i + 1) === 46 && src.charCodeAt(i + 2) === 46) { prefix = true; i += 3; continue; }
          afterDot = true; i++;
          continue;
        case 43: case 45:   // + -
          // ++ and -- are postfix after a value and prefix before one: either
          // way what follows is in the same position as what came before.
          if (src.charCodeAt(i + 1) === c) { i += 2; continue; }
          prefix = true; i++;
          continue;
        case 33:   // !
          if (src.charCodeAt(i + 1) === 61) {   // != !==
            i += src.charCodeAt(i + 2) === 61 ? 3 : 2;
            prefix = true;
            continue;
          }
          i++;   // logical not, or TypeScript's postfix non-null `x!`: position unchanged
          continue;
        default:
          prefix = true; i++;
          continue;
      }
    }

    if (mode === M_TPL) {
      if (c === 92) { i += 2; continue; }
      if (c === 96) {
        i++;
        templates--;
        if (templates === 0) { regions.push(tplStart, i, LIT); }
        mode = M_CODE; prefix = false; lastWord = ''; afterDot = false;
        continue;
      }
      if (c === 36 && src.charCodeAt(i + 1) === 123) {
        stack.push(F_TPL);
        i += 2; mode = M_CODE; prefix = true; lastWord = ''; afterDot = false;
        continue;
      }
      i++;
      continue;
    }

    if (mode === M_TAG) {   // inside <Name … >
      if (c <= 32) { i++; continue; }
      switch (c) {
        case 47: {   // /
          const d = src.charCodeAt(i + 1);
          if (d === 47) { const e = lineEnd(i + 2); emit(i, e, LINE); i = e; continue; }
          if (d === 42) {
            const e = src.indexOf('*/', i + 2);
            if (e === -1) { return null; }
            emit(i, e + 2, BLOCK);
            i = e + 2;
            continue;
          }
          if (d === 62 && angle === 0) { i += 2; closeElement(); continue; }   // />
          return null;
        }
        case 62:   // >
          if (angle > 0) { angle--; i++; tagPrev = c; continue; }
          stack[stack.length - 1] = F_CHILDREN;
          i++; mode = M_TEXT; textStart = i;
          continue;
        case 60:   // <  — an element as attribute value, or type arguments
          if (tagPrev === 61) {
            if (angle > 0 || !(src.charCodeAt(i + 1) === 62 || isJsxNameStart(src.charCodeAt(i + 1)))) { return null; }
            openElement();
            continue;
          }
          angle++; i++; tagPrev = c;
          continue;
        case 61:   // =
          if (src.charCodeAt(i + 1) === 62) { i += 2; tagPrev = 62; continue; }   // => in a type argument
          i++; tagPrev = c;
          continue;
        case 34: case 39: {   // attribute string: no escapes, may span lines
          const e = src.indexOf(src[i], i + 1);
          if (e === -1) { return null; }
          emit(i, e + 1, LIT);
          i = e + 1; tagPrev = c;
          continue;
        }
        case 123:   // {
          stack.push(F_ATTR_EXPR);
          i++; mode = M_CODE; prefix = true; lastWord = ''; afterDot = false;
          continue;
        case 125: case 96:
          return null;
        default:
          i++; tagPrev = c;
          continue;
      }
    }

    // M_TEXT: JSX children. Text runs to the next `<` or `{` and is literal —
    // `//`, `/*` and `#` mean nothing here.
    if (c === 60) {
      emit(textStart, i, LIT);
      const d = src.charCodeAt(i + 1);
      if (d === 47) {   // </name>
        let j = i + 2;
        while (j < n && src.charCodeAt(j) <= 32) { j++; }
        const s0 = j;
        while (j < n && isJsxNamePart(src.charCodeAt(j))) { j++; }
        const name = src.slice(s0, j);
        while (j < n && src.charCodeAt(j) <= 32) { j++; }
        if (src.charCodeAt(j) !== 62 || tags[tags.length - 1] !== name) { return null; }
        i = j + 1;
        closeElement();
        continue;
      }
      if (d === 62 || isJsxNameStart(d)) { openElement(); continue; }
      return null;
    }
    if (c === 123) {
      emit(textStart, i, LIT);
      stack.push(F_CHILD_EXPR);
      i++; mode = M_CODE; prefix = true; lastWord = ''; afterDot = false;
      continue;
    }
    // A bare > or } is an error in JSX text. Seeing one means this was never
    // JSX (a generic signature in a .tsx type, say), so nothing can be trusted.
    if (c === 62 || c === 125) { return null; }
    i++;
  }

  if (mode !== M_CODE || stack.length > 0 || templates > 0) { return null; }
  return regions;
}

// ── Python ───────────────────────────────────────────────────────────────────

const PEP723_OPEN = /^# \/\/\/ [a-zA-Z0-9-]+[ \t]*\r?$/;

function scanPython(src: string): number[] | null {
  const n = src.length;
  const regions: number[] = [];
  let i = 0;
  while (i < n) {
    const c = src.charCodeAt(i);
    if (c === 35) {   // #
      const e = eol(src, i);
      // PEP 723 inline script metadata (`# /// script` … `# ///`) is data.
      if ((i === 0 || src.charCodeAt(i - 1) === 10) && e - i < 80 && PEP723_OPEN.test(src.slice(i, e))) {
        let p = e + 1;
        let end = -1;
        while (p < n && src.charCodeAt(p) === 35) {
          const le = eol(src, p);
          if (le - p <= 6 && src.slice(p, le).trimEnd() === '# ///') { end = le; break; }
          p = le + 1;
        }
        if (end !== -1) { regions.push(i, end, LIT); i = end; continue; }
      }
      regions.push(i, e, LINE);
      i = e;
      continue;
    }
    if (c === 34 || c === 39) {
      // A prefix (r, b, f, u) changes nothing here: even in a raw string a
      // backslash keeps the next quote from closing it.
      const triple = src.charCodeAt(i + 1) === c && src.charCodeAt(i + 2) === c;
      let j = i + (triple ? 3 : 1);
      let spans = false;
      let closed = false;
      while (j < n) {
        const d = src.charCodeAt(j);
        if (d === 92) {
          const x = src.charCodeAt(j + 1);
          if (x === 10 || x === 13) { spans = true; }
          j += x === 13 && src.charCodeAt(j + 2) === 10 ? 3 : 2;
          continue;
        }
        if (d === c) {
          if (!triple) { j++; closed = true; break; }
          if (src.charCodeAt(j + 1) === c && src.charCodeAt(j + 2) === c) { j += 3; closed = true; break; }
        } else if (d === 10) {
          if (!triple) { return null; }
          spans = true;
        }
        j++;
      }
      if (!closed) { return null; }
      if (spans) { regions.push(i, j, LIT); }
      i = j;
      continue;
    }
    i++;
  }
  return regions;
}

// ── C, C++, C#, Go, Java, Kotlin, Rust, Swift ────────────────────────────────
//
// Enough of each lexer to know, at the start of every line, whether that line
// is code: comments (nested where the language nests them), every string form
// that can span lines, and the character literals that could hide a quote.

function isWordChar(c: number): boolean {
  return (c >= 97 && c <= 122) || (c >= 65 && c <= 90) || (c >= 48 && c <= 57) || c === 95 || c >= 128;
}

function scanCLike(src: string, lang: Lang): number[] | null {
  const n = src.length;
  const regions: number[] = [];
  const nests = lang === 'rs' || lang === 'kt' || lang === 'swift';
  let i = 0;
  let first = true;    // nothing but whitespace so far on this line
  let spans = false;   // set by the string helpers: the literal crossed a line

  // Quoted literal opening at `from`. Returns the index past its closing quote, or -1.
  const quoted = (from: number, q: number, multiline: boolean): number => {
    let j = from + 1;
    while (j < n) {
      const d = src.charCodeAt(j);
      if (d === q) { return j + 1; }
      if (d === 92) {
        const x = src.charCodeAt(j + 1);
        if (x === 10 || x === 13) {
          if (!multiline && lang !== 'c') { return -1; }   // C splices lines inside a string
          spans = true;
        }
        j += x === 13 && src.charCodeAt(j + 2) === 10 ? 3 : 2;
        continue;
      }
      if (d === 10) {
        if (!multiline) { return -1; }
        spans = true;
      }
      j++;
    }
    return -1;
  };
  // Literal that ends at the first occurrence of `close`, no escapes.
  const until = (from: number, close: string): number => {
    const e = src.indexOf(close, from);
    spans = true;
    return e === -1 ? -1 : e + close.length;
  };
  // Swift: "…", """…""", and both with any number of # around them.
  const swiftString = (q: number, hashes: number): number => {
    const triple = src.startsWith('"""', q);
    const pounds = '#'.repeat(hashes);
    const close = (triple ? '"""' : '"') + pounds;
    let j = q + (triple ? 3 : 1);
    while (j < n) {
      const d = src.charCodeAt(j);
      if (d === 92 && src.startsWith(pounds, j + 1)) { j += hashes + 2; continue; }
      if (d === 34 && src.startsWith(close, j)) { return j + close.length; }
      if (d === 10) {
        if (!triple) { return -1; }
        spans = true;
      }
      j++;
    }
    return -1;
  };
  // C#: regular, verbatim (@"…""…"), and raw ("""…""") strings.
  const csString = (q: number, verbatim: boolean): number => {
    let k = q;
    while (src.charCodeAt(k) === 34) { k++; }
    const count = k - q;
    if (verbatim) {
      let j = q + 1;
      while (j < n) {
        const d = src.charCodeAt(j);
        if (d === 34) {
          if (src.charCodeAt(j + 1) === 34) { j += 2; continue; }
          return j + 1;
        }
        if (d === 10) { spans = true; }
        j++;
      }
      return -1;
    }
    if (count === 2) { return k; }   // ""
    if (count >= 3) {
      let e = src.indexOf('"'.repeat(count), k);
      if (e === -1) { return -1; }
      e += count;
      while (src.charCodeAt(e) === 34) { e++; }
      spans = true;
      return e;
    }
    return quoted(q, 34, false);
  };

  while (i < n) {
    const c = src.charCodeAt(i);
    if (c === 10) { first = true; i++; continue; }
    if (c === 32 || c === 9 || c === 13) { i++; continue; }
    const lineStart = first;
    first = false;

    if (c === 47) {   // /
      const d = src.charCodeAt(i + 1);
      if (d === 47) {
        let e = eol(src, i);
        let kind = LINE;
        // In C a trailing backslash continues the comment onto the next line.
        // Compilers disagree when spaces follow the backslash, so such a
        // comment is followed here but never removed.
        if (lang === 'c') {
          while (e < n && lastNonBlank(src, i, e) === 92) { e = eol(src, e + 1); kind = LIT; }
        }
        regions.push(i, e, kind);
        i = e;
        continue;
      }
      if (d === 42) {
        let e: number;
        if (nests) {
          let depth = 1;
          e = i + 2;
          while (e < n && depth > 0) {
            const x = src.charCodeAt(e);
            if (x === 47 && src.charCodeAt(e + 1) === 42) { depth++; e += 2; }
            else if (x === 42 && src.charCodeAt(e + 1) === 47) { depth--; e += 2; }
            else { e++; }
          }
          if (depth > 0) { return null; }
        } else {
          e = src.indexOf('*/', i + 2);
          if (e === -1) { return null; }
          e += 2;
        }
        regions.push(i, e, BLOCK);
        i = e;
        continue;
      }
      i++;
      continue;
    }

    if (c === 34 || ((c === 36 || c === 64) && lang === 'cs')) {   // "  (C#: $" @" $@" …)
      let q = i;
      let verbatim = false;
      if (lang === 'cs') {
        while (src.charCodeAt(q) === 36 || src.charCodeAt(q) === 64) {
          if (src.charCodeAt(q) === 64) { verbatim = true; }
          q++;
        }
        if (src.charCodeAt(q) !== 34) { i = q; continue; }   // @identifier
      }
      spans = false;
      let e: number;
      if (lang === 'cs') { e = csString(q, verbatim); }
      else if (lang === 'swift') { e = swiftString(q, 0); }
      else if (lang === 'java' && src.startsWith('"""', q)) {
        // Text block: backslash escapes, closes at the first unescaped """.
        e = -1;
        let j = q + 3;
        while (j < n) {
          const d = src.charCodeAt(j);
          if (d === 92) { j += 2; continue; }
          if (d === 34 && src.startsWith('"""', j)) { e = j + 3; break; }
          j++;
        }
        spans = true;
      } else if (lang === 'kt' && src.startsWith('"""', q)) {
        e = until(q + 3, '"""');
        while (e !== -1 && src.charCodeAt(e) === 34) { e++; }   // """…"""" ends in a quote
      } else {
        e = quoted(q, 34, lang === 'rs');
      }
      if (e === -1) { return null; }
      if (spans) { regions.push(i, e, LIT); }
      i = e;
      continue;
    }

    if (c === 39) {   // '
      if (lang === 'swift') { i++; continue; }
      if (lang === 'rs') {
        // 'x' and '\n' are characters; 'a and 'label are lifetimes.
        const d = src.charCodeAt(i + 1);
        if (d === 92) {
          const e = quoted(i, 39, false);
          if (e === -1) { return null; }
          i = e;
          continue;
        }
        const w = d >= 0xD800 && d <= 0xDBFF ? 2 : 1;
        i += d !== 10 && src.charCodeAt(i + 1 + w) === 39 ? w + 2 : 1;
        continue;
      }
      const e = quoted(i, 39, false);
      if (e === -1) { return null; }
      i = e;
      continue;
    }

    if (c === 96) {   // `
      if (lang === 'go') {   // raw string
        const e = until(i + 1, '`');
        if (e === -1) { return null; }
        regions.push(i, e, LIT);
        i = e;
        continue;
      }
      if (lang === 'kt' || lang === 'swift') {   // `quoted identifier`
        const e = src.indexOf('`', i + 1);
        if (e === -1 || e > eol(src, i)) { return null; }
        i = e + 1;
        continue;
      }
      i++;
      continue;
    }

    if (c === 35) {   // #
      if (lang === 'cs' && lineStart) { i = eol(src, i); continue; }   // #region It's free text
      if (lang === 'c' && lineStart && /^#\s*(?:error|warning)\b/.test(src.slice(i, i + 24))) {
        i = eol(src, i);
        continue;
      }
      if (lang === 'swift') {
        let q = i;
        while (src.charCodeAt(q) === 35) { q++; }
        if (src.charCodeAt(q) === 47) { return null; }   // #/regex/# is not modelled
        if (src.charCodeAt(q) === 34) {
          spans = false;
          const e = swiftString(q, q - i);
          if (e === -1) { return null; }
          if (spans) { regions.push(i, e, LIT); }
          i = e;
          continue;
        }
        i = q;
        continue;
      }
      i++;
      continue;
    }

    if (c >= 48 && c <= 57) {   // number; C++ allows 1'000'000
      let j = i + 1;
      while (j < n) {
        const d = src.charCodeAt(j);
        if (isWordChar(d) || d === 46) { j++; continue; }
        if (d === 39 && lang === 'c' && isWordChar(src.charCodeAt(j + 1))) { j += 2; continue; }
        break;
      }
      i = j;
      continue;
    }

    if (isWordChar(c)) {
      let j = i + 1;
      while (j < n && isWordChar(src.charCodeAt(j))) { j++; }
      const len = j - i;
      if (lang === 'c' && len <= 3 && src.charCodeAt(j) === 34 && src.charCodeAt(j - 1) === 82 &&
          /^(?:u8|u|U|L)?R$/.test(src.slice(i, j))) {
        // C++ raw string: R"delim( … )delim"
        const open = src.indexOf('(', j + 1);
        if (open === -1 || open - j > 17) { return null; }
        const e = until(open + 1, ')' + src.slice(j + 1, open) + '"');
        if (e === -1) { return null; }
        regions.push(i, e, LIT);
        i = e;
        continue;
      }
      if (lang === 'rs' && len <= 2 && (src.charCodeAt(j) === 34 || src.charCodeAt(j) === 35) &&
          /^(?:r|br|cr)$/.test(src.slice(i, j))) {
        // Rust raw string: r"…", r#"…"#, br##"…"##
        let q = j;
        while (src.charCodeAt(q) === 35) { q++; }
        if (src.charCodeAt(q) === 34) {
          const e = until(q + 1, '"' + '#'.repeat(q - j));
          if (e === -1) { return null; }
          regions.push(i, e, LIT);
          i = e;
          continue;
        }
      }
      if (lang === 'go' && len === 6 && src.startsWith('import', i)) {
        let k = j;
        while (src.charCodeAt(k) === 32 || src.charCodeAt(k) === 9) { k++; }
        if (src.startsWith('"C"', k)) { keepCgoPreamble(src, regions, i); }
      }
      i = j;
      continue;
    }

    i++;
  }
  return regions;
}

// cgo compiles the comment that sits directly above `import "C"`.
function keepCgoPreamble(src: string, regions: number[], importAt: number): void {
  let at = importAt;
  for (let r = regions.length - 3; r >= 0; r -= 3) {
    if (regions[r + 2] !== LINE || at - regions[r + 1] > 200) { break; }
    if (!/^\r?\n[ \t]*$/.test(src.slice(regions[r + 1], at))) { break; }
    regions[r + 2] = LIT;
    at = blankBefore(src, regions[r]);
    if (at < 0) { break; }
  }
}

// ── Ruby ─────────────────────────────────────────────────────────────────────
//
// Ruby cannot be lexed without knowing which names are local variables:
// `x /2` is a division if x is a variable and the start of a regex if x is a
// method. The scanner follows Ruby's own rules where they are decidable and,
// at the first `/`, `%`, `?` or `:` it cannot classify, stops: everything from
// that point to the end of the file is left exactly as it is.

const RB_PREFIX_KEYWORDS = new Set([
  'if', 'unless', 'while', 'until', 'elsif', 'when', 'case', 'and', 'or', 'not', 'return',
  'then', 'else', 'do', 'begin', 'in', 'rescue', 'ensure', 'break', 'next',
]);
const RB_VALUE_KEYWORDS = new Set(['end', 'self', 'nil', 'true', 'false', '__FILE__', '__LINE__']);
const RB_CLOSERS: Record<string, string> = { '(': ')', '[': ']', '{': '}', '<': '>' };

function isRubyOpChar(c: number): boolean {
  // / % ` < > = ! ~ ^ & | * + - [ ]
  return c === 47 || c === 37 || c === 96 || c === 60 || c === 62 || c === 61 || c === 33 || c === 126 ||
         c === 94 || c === 38 || c === 124 || c === 42 || c === 43 || c === 45 || c === 91 || c === 93;
}

function scanRuby(src: string): number[] | null {
  const n = src.length;
  const regions: number[] = [];
  let bail = false;   // the input stopped making sense: leave the whole file alone
  let stop = -1;      // first position that could not be classified
  let quiet = 0;      // > 0 while scanning code nested in a literal's #{ }
  const pending: { id: string; indented: boolean }[] = [];   // heredocs opened on this line

  // Body of a delimited literal, from just past its opening delimiter.
  // Returns the index past the closing delimiter, or -1 (bail or stop is set).
  const delimited = (from: number, open: number, close: number, interpolates: boolean): number => {
    let j = from;
    let depth = 1;
    let sawNewline = false;
    while (j < n) {
      const d = src.charCodeAt(j);
      if (d === 92) { j += 2; continue; }
      if (d === 10) { sawNewline = true; }
      if (interpolates && d === 35 && src.charCodeAt(j + 1) === 123) {
        quiet++;
        j = code(j + 2, true);
        quiet--;
        if (bail || stop >= 0) { return -1; }
        continue;
      }
      if (d === close) {
        if (--depth === 0) {
          // A heredoc body would start in the middle of this literal.
          if (sawNewline && pending.length) { stop = from; return -1; }
          return j + 1;
        }
      } else if (d === open) {
        depth++;
      }
      j++;
    }
    bail = true;
    return -1;
  };

  // Bodies of the heredocs opened on the line that just ended.
  const heredocs = (from: number): number => {
    let p = from;
    for (const h of pending) {
      for (;;) {
        if (p >= n) { p = n; break; }
        const e = eol(src, p);
        let line = src.slice(p, e);
        if (line.endsWith('\r')) { line = line.slice(0, -1); }
        if (h.indented) { line = line.replace(/^[ \t]+/, ''); }
        p = Math.min(e + 1, n);
        if (line === h.id) { break; }
      }
    }
    pending.length = 0;
    if (p > from) { regions.push(from, p, LIT); }
    return p;
  };

  // Code, from `from`. Nested: returns the index past the } that closes the
  // interpolation. Top level: runs to the end of the file.
  function code(from: number, nested: boolean): number {
    let i = from;
    let prefix = true;        // an expression is expected (Ruby's EXPR_BEG)
    let ident = false;        // previous token was an identifier (method or variable — unknown)
    let afterDot = false;
    let depth = 0;
    let bol = !nested;        // at column 0
    let lastWord = '';

    while (i < n) {
      if (bol) {
        bol = false;
        if (src.startsWith('=begin', i) && (i + 6 >= n || src.charCodeAt(i + 6) <= 32)) {
          const e = src.indexOf('\n=end', i);
          if (e === -1) { bail = true; return n; }
          const end = eol(src, e + 1);
          regions.push(i, end, BLOCK);
          i = end;
          continue;
        }
        if (src.startsWith('__END__', i) && (i + 7 >= n || src.charCodeAt(i + 7) === 10 || src.charCodeAt(i + 7) === 13)) {
          stop = i;
          return n;
        }
      }
      const c = src.charCodeAt(i);
      if (c === 10) {
        if (pending.length) {
          if (nested) { stop = i; return n; }
          i = heredocs(i + 1);
        } else {
          i++;
        }
        prefix = true; ident = false; afterDot = false; lastWord = '';
        bol = !nested;
        continue;
      }
      if (c === 32 || c === 9 || c === 13) { i++; continue; }
      if (c === 35) {   // #
        const e = eol(src, i);
        if (quiet === 0) { regions.push(i, e, LINE); }
        i = e;
        continue;
      }
      if (c === 92) {   // line continuation
        if (pending.length) { stop = i; return n; }
        i += 2;
        continue;
      }
      const spaced = i === 0 || src.charCodeAt(i - 1) === 32 || src.charCodeAt(i - 1) === 9;
      const d = src.charCodeAt(i + 1);
      const wasDot = afterDot;
      afterDot = false;
      const word = lastWord;
      lastWord = '';

      if (c >= 48 && c <= 57) {   // number
        let j = i + 1;
        while (j < n) {
          const x = src.charCodeAt(j);
          if (isWordChar(x) || (x === 46 && src.charCodeAt(j + 1) >= 48 && src.charCodeAt(j + 1) <= 57)) { j++; continue; }
          break;
        }
        i = j; prefix = false; ident = false;
        continue;
      }

      if (isWordChar(c)) {
        let j = i + 1;
        while (j < n && isWordChar(src.charCodeAt(j))) { j++; }
        // empty? and save! are part of the name — but not the ! of != or the ? of ?=
        const t = src.charCodeAt(j);
        if ((t === 63 || t === 33) && src.charCodeAt(j + 1) !== 61) { j++; }
        const w = src.slice(i, Math.min(j, i + 12));
        i = j;
        if (wasDot) { prefix = false; ident = true; continue; }   // a.then, a.class: method names
        if (w === 'def') {
          // def /(other), def self.%(x), def `(cmd): operator method names
          let k = i;
          while (src.charCodeAt(k) === 32 || src.charCodeAt(k) === 9) { k++; }
          const s0 = k;
          while (k < n && isRubyOpChar(src.charCodeAt(k))) { k++; }
          if (k > s0) { i = k; }
          prefix = false; ident = false;
          continue;
        }
        if (w === 'alias' || w === 'undef') {
          let k = i;
          while (src.charCodeAt(k) === 32 || src.charCodeAt(k) === 9) { k++; }
          if (isRubyOpChar(src.charCodeAt(k))) { stop = i; return n; }
        }
        if (RB_PREFIX_KEYWORDS.has(w)) { prefix = true; ident = false; }
        else if (RB_VALUE_KEYWORDS.has(w)) { prefix = false; ident = false; }
        else { prefix = false; ident = true; lastWord = w; }
        continue;
      }

      switch (c) {
        case 34: case 96: case 39: {   // " ` '
          const e = delimited(i + 1, c, c, c !== 39);
          if (e === -1) { if (!bail) { stop = i; } return n; }
          if (quiet === 0) { regions.push(i, e, LIT); }
          i = e; prefix = false; ident = false;
          continue;
        }
        case 47: {   // /
          if (!prefix) {
            // Value position. After a name, `x /re/` may be a call with a regex argument.
            if (ident && spaced && d > 32 && d !== 61) { stop = i; return n; }
            prefix = true; ident = false; i++;
            continue;
          }
          const e = delimited(i + 1, 47, 47, true);
          if (e === -1) { if (!bail) { stop = i; } return n; }
          if (quiet === 0) { regions.push(i, e, LIT); }
          i = e;
          while (i < n && src.charCodeAt(i) >= 97 && src.charCodeAt(i) <= 122) { i++; }   // flags
          prefix = false; ident = false;
          continue;
        }
        case 37: {   // %
          let k = i + 1;
          const letter = /[qQwWiIrsx]/.test(src[k] ?? '');
          if (letter) { k++; }
          const dl = src.charCodeAt(k);
          const literalLike = k < n && dl > 32 && dl < 127 && !isWordChar(dl) && !(dl === 61 && !letter);
          if (!literalLike || (!prefix && !spaced) || (!prefix && !ident)) {
            prefix = true; ident = false; i++;   // modulo, %=
            continue;
          }
          if (!prefix) { stop = i; return n; }   // `x %w[…]`: argument or modulo?
          const opener = src[k];
          const closer = RB_CLOSERS[opener] ?? opener;
          const plain = letter && /[qwis]/.test(src[i + 1]);
          const e = delimited(k + 1, opener.charCodeAt(0), closer.charCodeAt(0), !plain);
          if (e === -1) { if (!bail) { stop = i; } return n; }
          if (quiet === 0) { regions.push(i, e, LIT); }
          i = e; prefix = false; ident = false;
          continue;
        }
        case 60: {   // <
          if (d !== 60) { prefix = true; ident = false; i++; continue; }
          let k = i + 2;
          const indented = src.charCodeAt(k) === 126 || src.charCodeAt(k) === 45;   // <<~ <<-
          if (indented) { k++; }
          const q = src.charCodeAt(k);
          let id: string | null = null;
          let after = k;
          if (q === 34 || q === 39 || q === 96) {
            const e = src.indexOf(src[k], k + 1);
            if (e > k + 1 && e < eol(src, k)) { id = src.slice(k + 1, e); after = e + 1; }
          } else if (isWordChar(q) && !(q >= 48 && q <= 57)) {
            let j = k + 1;
            while (j < n && isWordChar(src.charCodeAt(j))) { j++; }
            id = src.slice(k, j); after = j;
          }
          // Ruby reads << as a heredoc at the start of an expression, or after a
          // name when a space precedes it. After a name it might still be a
          // shift (`x <<FOO` with x a variable); treating that as a heredoc
          // only ever protects more text.
          if (id !== null && word !== 'class' && (prefix || (ident && spaced))) {
            if (nested) { stop = i; return n; }
            pending.push({ id, indented });
            i = after; prefix = false; ident = false;
            continue;
          }
          prefix = true; ident = false; i += 2;
          continue;
        }
        case 63: {   // ?
          if (prefix) {
            // ?x character literal
            if (d === 92) { i += 3; }
            else if (d > 32 && !(isWordChar(d) && isWordChar(src.charCodeAt(i + 2)))) { i += 2; }
            else { i++; }
            prefix = false; ident = false;
            continue;
          }
          // After a name `x ?'` is a ternary if x is a variable, a character if x is a method.
          if (ident && (d === 34 || d === 39 || d === 96 || d === 35 || d === 47 || d === 37)) { stop = i; return n; }
          prefix = true; ident = false; i++;
          continue;
        }
        case 58: {   // :
          if (d === 58) { i += 2; continue; }   // ::
          const p = i > 0 ? src.charCodeAt(i - 1) : 32;
          if (isWordChar(p) || p === 34 || p === 39 || d === 34 || d === 39 || !(d === 47 || d === 37 || d === 96 || d === 60)) {
            prefix = true; ident = false; i++;   // label, ternary, :name, :"name"
            continue;
          }
          // :/  :%  :<<  :`  — an operator symbol, if that is all it can be
          let k = i + 1;
          while (k < n && isRubyOpChar(src.charCodeAt(k))) { k++; }
          const x = k < n ? src.charCodeAt(k) : 10;
          if (!(x <= 32 || x === 41 || x === 44 || x === 93 || x === 125 || x === 46 || x === 59) || k - i > 4) {
            stop = i;
            return n;
          }
          i = k; prefix = false; ident = false;
          continue;
        }
        case 36:   // $ — $' $" $` $/ are globals
          i += d > 32 && !isWordChar(d) ? 2 : 1;
          prefix = false; ident = false;
          continue;
        case 46: {   // .
          if (d === 46) {   // .. and ...
            while (src.charCodeAt(i) === 46) { i++; }
            prefix = true; ident = false;
            continue;
          }
          i++;
          // a./(b), a.<<(b), a.`(cmd): operator sent as a method
          let k = i;
          while (k < n && isRubyOpChar(src.charCodeAt(k))) { k++; }
          if (k > i && (d === 47 || d === 37 || d === 96 || d === 60)) { i = k; prefix = false; ident = false; }
          else { afterDot = true; }
          continue;
        }
        case 123:   // {
          depth++; prefix = true; ident = false; i++;
          continue;
        case 125:   // }
          if (nested && depth === 0) { return i + 1; }
          depth--; prefix = false; ident = false; i++;
          continue;
        case 41: case 93:   // ) ]
          prefix = false; ident = false; i++;
          continue;
        case 64:   // @ivar, @@cvar
          i++;
          continue;
        default:
          prefix = true; ident = false; i++;
          continue;
      }
    }
    return n;
  }

  code(0, false);
  if (bail) { return null; }
  if (stop >= 0) {
    // Drop anything recorded past the stop point, then seal the rest of the file.
    while (regions.length && regions[regions.length - 2] > stop) { regions.length -= 3; }
    regions.push(stop, n, LIT);
  } else if (pending.length) {
    return null;
  }
  return regions;
}

// ── Entry points ─────────────────────────────────────────────────────────────

function scan(text: string, lang: Lang, ext: string): number[] | null {
  try {
    if (lang === 'js') { return scanJs(text, ext !== '.ts'); }
    // A file with bare-CR line endings would look like one long line.
    if (/\r(?!\n)/.test(text)) { return null; }
    if (lang === 'py') { return scanPython(text); }
    if (lang === 'rb') { return scanRuby(text); }
    return scanCLike(text, lang);
  } catch {
    return null;   // a scanner bug must cost tokens, never the file
  }
}

/**
 * Strip comments from JavaScript / TypeScript source, JSX included. Returns the
 * input unchanged when it cannot be scanned with certainty. Pass '.ts' as the
 * extension for a file where `<T>x` is a type assertion, not JSX.
 */
export function stripJSComments(src: string, ext = '.js'): string {
  const regions = scan(src, 'js', ext);
  return regions ? render(src, regions, 'js', false) : src;
}

/**
 * Compact / Minimal formats: remove comments and tidy whitespace without
 * changing what the code means. Unknown extensions, and files the scanner for
 * their language cannot follow, come back untouched.
 */
export function compactSource(text: string, ext: string): string {
  const lang = LANG_BY_EXT.get(ext);
  if (!lang) { return text; }
  const regions = scan(text, lang, ext);
  return regions ? render(text, regions, lang, true) : text;
}
