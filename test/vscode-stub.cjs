// Minimal stand-in for the `vscode` module so the compiled extension code can
// be loaded under plain Node for unit tests.
// `workspace.fs` is backed by the real file system (node:fs), so a test can
// build a temp directory and run the real directory walk against it. Like VS
// Code, it reports a symlink as SymbolicLink | <type of its target>.
const Module = require('module');
const fs = require('node:fs');
const nodePath = require('node:path');

class Uri {
  constructor(fsPath) { this.fsPath = fsPath; this.path = fsPath.replace(/\\/g, '/'); this.scheme = 'file'; }
  static file(p) { return new Uri(p); }
  static parse(p) { return new Uri(p); }
  static joinPath(base, ...parts) { return new Uri([base.fsPath, ...parts].join('/')); }
  toString() { return this.fsPath; }
}

const FileType = { Unknown: 0, File: 1, Directory: 2, SymbolicLink: 64 };

function typeOf(full, lst) {
  if (lst.isSymbolicLink()) {
    let target = FileType.Unknown;
    try {
      const st = fs.statSync(full);
      target = st.isDirectory() ? FileType.Directory : st.isFile() ? FileType.File : FileType.Unknown;
    } catch { /* dangling link */ }
    return FileType.SymbolicLink | target;
  }
  return lst.isDirectory() ? FileType.Directory : lst.isFile() ? FileType.File : FileType.Unknown;
}

const realFs = {
  async readDirectory(uri) {
    const entries = await fs.promises.readdir(uri.fsPath, { withFileTypes: true });
    return entries.map(d => [d.name, typeOf(nodePath.join(uri.fsPath, d.name), d)]);
  },
  async readFile(uri) { return new Uint8Array(await fs.promises.readFile(uri.fsPath)); },
  async stat(uri) {
    const lst = await fs.promises.lstat(uri.fsPath);
    const st = lst.isSymbolicLink() ? await fs.promises.stat(uri.fsPath) : lst;
    return { type: typeOf(uri.fsPath, lst), size: st.size, ctime: st.ctimeMs, mtime: st.mtimeMs };
  },
};

const stub = {
  Uri,
  FileType,
  Position: class { constructor(l, c) { this.line = l; this.character = c; } },
  Range: class { constructor(a, b, c, d) { this.start = [a, b]; this.end = [c, d]; } },
  WorkspaceEdit: class {},
  TabInputText: class { constructor(uri) { this.uri = uri; } },
  ConfigurationTarget: { Global: 1, Workspace: 2 },
  window: { tabGroups: { all: [] } },
  workspace: {
    workspaceFolders: undefined,
    textDocuments: [],
    getConfiguration: () => ({ get: () => undefined }),
    fs: realFs,
  },
  commands: {},
  env: { machineId: 'test-machine', clipboard: {} },
  extensions: { getExtension: () => undefined },
};

const origLoad = Module._load;
Module._load = function (request, ...rest) {
  if (request === 'vscode') { return stub; }
  return origLoad.call(this, request, ...rest);
};

module.exports = stub;
