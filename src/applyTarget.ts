// Where a write from Apply AI Reply would really land.
//
// The path check in groupReplyEdits is lexical: it rejects "../x" but cannot
// see that <workspace>/notes.md is a symlink to ~/.bashrc, or that
// <workspace>/vendor is a symlink to another checkout. VS Code follows
// symlinks when it saves, so a reply naming such a path would write outside
// the workspace. This resolves the target on disk first. Node fs only (no
// vscode import), so it is unit-tested against real symlinks.

import * as fs from 'fs';
import * as path from 'path';

export type WriteTarget =
  /** `realRel`: the real file, relative to the real workspace folder, with forward slashes. */
  | { ok: true; realRel: string; viaSymlink: boolean }
  /** outside: resolves out of the workspace. dangling: a symlink whose target is missing, so a write would create whatever it points to. */
  | { ok: false; reason: 'outside' | 'dangling' };

/**
 * Resolve `rel` (a relative path that lexically stays inside `rootFs`) through
 * every symlink on the way. For a file that does not exist yet, the deepest
 * existing ancestor is resolved and the missing part appended.
 */
export async function resolveWriteTarget(rootFs: string, rel: string): Promise<WriteTarget> {
  const realRoot = await fs.promises.realpath(rootFs);
  const lexical = path.resolve(rootFs, rel);
  const missing: string[] = [];
  let cur = lexical;
  for (;;) {
    let real: string | undefined;
    try { real = await fs.promises.realpath(cur); } catch { /* does not exist, or a broken link */ }
    if (real !== undefined) {
      const inside = path.relative(realRoot, path.join(real, ...missing));
      if (inside === '' || inside === '..' || inside.startsWith('..' + path.sep) || path.isAbsolute(inside)) {
        return { ok: false, reason: 'outside' };
      }
      const realRel = inside.split(path.sep).join('/');
      const asWritten = path.relative(rootFs, lexical).split(path.sep).join('/');
      // Compared without case: on Windows and macOS "SRC/a.ts" is src/a.ts, not a link.
      return { ok: true, realRel, viaSymlink: realRel.toLowerCase() !== asWritten.toLowerCase() };
    }
    let isLink = false;
    try { isLink = (await fs.promises.lstat(cur)).isSymbolicLink(); } catch { /* really absent */ }
    if (isLink) { return { ok: false, reason: 'dangling' }; }
    const parent = path.dirname(cur);
    if (parent === cur) { return { ok: false, reason: 'outside' }; }
    missing.unshift(path.basename(cur));
    cur = parent;
  }
}
