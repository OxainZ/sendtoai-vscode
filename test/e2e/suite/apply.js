// Apply AI Reply, in a real VS Code: which file a reply would write, what is
// pre-ticked, and what ends up on disk. Everything lives in a scratch folder
// inside the fixture workspace and is removed afterwards.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vscode = require('vscode');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const DIR = 'e2e-apply';

/** Run the real command and press Enter on each prompt, i.e. accept exactly what is pre-ticked. */
async function applyReply(reply) {
  await vscode.env.clipboard.writeText(reply);
  let done = false;
  const run = Promise.resolve(vscode.commands.executeCommand('sendtoai.applyResponse')).finally(() => { done = true; });
  for (let i = 0; i < 60 && !done; i++) {
    await sleep(400);
    if (!done) { await vscode.commands.executeCommand('workbench.action.acceptSelectedQuickOpenItem'); }
  }
  assert.ok(done, 'Apply AI Reply did not finish');
  await run;
}

exports.run = async function run(api) {
  const ws = vscode.workspace.workspaceFolders[0].uri.fsPath;
  const dir = path.join(ws, DIR);
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'sendtoai-outside-'));
  const at = (...p) => path.join(dir, ...p);
  const read = (...p) => fs.readFileSync(at(...p), 'utf8');
  const write = (rel, text) => { fs.mkdirSync(path.dirname(at(rel)), { recursive: true }); fs.writeFileSync(at(rel), text); };
  const plan = async (reply) => {
    const r = await api._test.planReply(reply);
    return { ...r, byLabel: new Map(r.items.map((it) => [it.label, it])) };
  };

  fs.rmSync(dir, { recursive: true, force: true });
  try {
    write('app/blog/[slug]/page.tsx', 'export default function Old() { return null }\n');
    write('page.tsx', 'export const ROOT_PAGE = true;\n');
    write('.github/workflows/ci.yml', 'name: CI\non: [push]\n');
    write('src/app.ts', 'export const port = 3000;\nexport const host = "localhost";\n');
    write('src/crlf.txt', 'one\r\ntwo\r\nthree\r\n');
    fs.mkdirSync(at('src'), { recursive: true });
    fs.writeFileSync(at('src/Bom.cs'), Buffer.concat([Buffer.from([0xEF, 0xBB, 0xBF]), Buffer.from('using System;\r\nclass A { }\r\n')]));
    fs.writeFileSync(path.join(outside, 'linked.md'), 'OUTSIDE\n');
    // Windows lets only an account with the symlink privilege (administrator
    // or Developer Mode) create a file link. A junction needs none, so the
    // folder case runs everywhere; the file case is left out where the link
    // cannot be made.
    fs.symlinkSync(outside, at('linkdir'), process.platform === 'win32' ? 'junction' : 'dir');
    let fileLink = true;
    try {
      fs.symlinkSync(path.join(outside, 'linked.md'), at('notes.md'), 'file');
    } catch (e) {
      if (e.code !== 'EPERM') { throw e; }
      fileLink = false;
    }
    const notesBlock = fileLink ? '```md ' + DIR + '/notes.md\nWRITTEN THROUGH FILE SYMLINK\n```\n\n' : '';
    const linkdirBlock = '```txt ' + DIR + '/linkdir/target.txt\nWRITTEN THROUGH DIR SYMLINK\n```\n';

    // 1. The file a reply names is the file that is offered: dynamic-route
    //    folders and dot-directories used to be cut down to page.tsx and
    //    github/workflows/ci.yml.
    let p = await plan(
      '```tsx ' + DIR + '/app/blog/[slug]/page.tsx\nexport default function New() { return null }\n```\n\n'
      + '```tsx ' + DIR + '/app/users/[id]/page.tsx\nexport default function User() { return null }\n```\n\n'
      + '```yaml ' + DIR + '/.github/workflows/ci.yml\nname: CI-from-AI\n```\n');
    assert.deepEqual([...p.byLabel.keys()], [`${DIR}/app/blog/[slug]/page.tsx`, `${DIR}/app/users/[id]/page.tsx`, `${DIR}/.github/workflows/ci.yml`]);
    assert.equal(p.byLabel.get(`${DIR}/app/blog/[slug]/page.tsx`).picked, true);
    assert.match(p.byLabel.get(`${DIR}/app/users/[id]/page.tsx`).description, /new file/);
    assert.equal(p.byLabel.get(`${DIR}/.github/workflows/ci.yml`).picked, false, 'a workflow file is never pre-ticked');

    // 2. A sentence that mentions a file, followed by a snippet, is not a pre-ticked whole-file replacement.
    p = await plan('In `' + DIR + '/src/app.ts`, change the port:\n\n```ts\nexport const port = 8080;\n```\n');
    assert.equal(p.items.length, 1);
    assert.equal(p.items[0].picked, false, p.items[0].description);
    assert.match(p.items[0].description, /read from a sentence/);

    // 3. Symlinks that lead out of the workspace are refused, for an existing target and for a new file under a linked folder.
    p = await plan(notesBlock + linkdirBlock);
    assert.deepEqual(p.items, []);
    assert.deepEqual(p.outside.sort(), [`${DIR}/linkdir/target.txt`, ...(fileLink ? [`${DIR}/notes.md`] : [])]);

    // 4. On a case-sensitive file system Utils.ts and utils.ts are two files.
    if (process.platform === 'linux') {
      p = await plan('```ts ' + DIR + '/src/Utils.ts\nexport const UPPER = 2;\n```\n\n```ts ' + DIR + '/src/utils.ts\nexport const lower = 2;\n```\n');
      assert.deepEqual([...p.byLabel.keys()], [`${DIR}/src/Utils.ts`, `${DIR}/src/utils.ts`]);
    }

    // 5. A file with unsaved edits is not pre-ticked for a whole-file replacement.
    write('src/dirty.ts', 'export const saved = 1;\n');
    const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(at('src/dirty.ts')));
    const editor = await vscode.window.showTextDocument(doc);
    await editor.edit((b) => b.insert(new vscode.Position(1, 0), 'export const UNSAVED_WORK = 123;\n'));
    assert.equal(doc.isDirty, true);
    p = await plan('```ts ' + DIR + '/src/dirty.ts\nexport const saved = 2;\n```\n');
    assert.equal(p.items[0].picked, false, p.items[0].description);
    assert.match(p.items[0].description, /unsaved edits/);
    await vscode.commands.executeCommand('workbench.action.files.revert');
    await vscode.commands.executeCommand('workbench.action.closeActiveEditor');

    // 6. The real command, accepting what is pre-ticked: right files, intact
    //    encoding and line endings, nothing written through a link or into a
    //    sensitive file.
    await applyReply(
      '```tsx ' + DIR + '/app/blog/[slug]/page.tsx\nexport default function New() { return null }\n```\n\n'
      + '```tsx ' + DIR + '/app/users/[id]/page.tsx\nexport default function User() { return null }\n```\n\n'
      + '```txt ' + DIR + '/src/crlf.txt\none\n2\nthree\n```\n\n'
      + DIR + '/src/Bom.cs\n<<<<<<< SEARCH\nclass A { }\n=======\nclass B { }\n>>>>>>> REPLACE\n\n'
      + '```yaml ' + DIR + '/.github/workflows/ci.yml\nname: CI-from-AI\n```\n\n'
      + notesBlock + linkdirBlock);
    assert.equal(read('app/blog/[slug]/page.tsx'), 'export default function New() { return null }\n', 'the [slug] file is the one replaced, final newline kept');
    // A new file gets the editor's default line ending, which is CRLF on Windows.
    assert.equal(read('app/users/[id]/page.tsx'), 'export default function User() { return null }' + os.EOL, 'new file under [id], with a final newline');
    assert.equal(read('page.tsx'), 'export const ROOT_PAGE = true;\n', 'a page.tsx elsewhere is untouched');
    assert.equal(read('src/crlf.txt'), 'one\r\n2\r\nthree\r\n', 'CRLF and the final line break survive a whole-file replacement');
    const bom = fs.readFileSync(at('src/Bom.cs'));
    assert.equal(bom.subarray(0, 7).toString('hex'), 'efbbbf7573696e', 'exactly one byte-order mark');
    assert.equal(bom.subarray(3).toString('utf8'), 'using System;\r\nclass B { }\r\n');
    assert.equal(read('.github/workflows/ci.yml'), 'name: CI\non: [push]\n', 'the unticked workflow file is not written');
    assert.equal(fs.readFileSync(path.join(outside, 'linked.md'), 'utf8'), 'OUTSIDE\n', 'nothing is written through the symlink');
    assert.deepEqual(fs.readdirSync(outside), ['linked.md'], 'nothing is written through the linked folder');
  } finally {
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
};
