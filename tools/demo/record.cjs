// Records the README demo GIF: launches a real VS Code on a copy of the fixture
// project, drives the extension through its demo sequence (tools/demo/suite),
// captures the window with capture.ps1, then assembles images/demo.gif.
// Usage: node tools/demo/record.cjs      (Windows only; needs a visible desktop)
const path = require('node:path');
const fs = require('node:fs');
const { spawn } = require('node:child_process');
const { runTests } = require('@vscode/test-electron');

delete process.env.ELECTRON_RUN_AS_NODE;

// Upper-case drive letter: launched with "c:\..." paths the test window comes up
// in the blue Abyss theme instead of the configured one (seen on 1.144 and 1.149).
const here = __dirname.replace(/^[a-z]:/, (d) => d.toUpperCase());
const repo = path.resolve(here, '..', '..');
const frames = path.join(here, 'frames');
const fixture = path.resolve(repo, 'test', 'fixtures', 'sample');
const work = path.join(here, 'work');                 // gitignored scratch: workspace copy + editor profile
const workspace = path.join(work, 'sample');          // the folder name is what the title bar and panel show
const userData = path.join(work, 'user-data');

fs.rmSync(frames, { recursive: true, force: true });
fs.mkdirSync(frames, { recursive: true });
fs.rmSync(work, { recursive: true, force: true });

// A throwaway copy of the fixture, so the demo can edit files freely and the
// tests' fixture is never touched.
const SKIP = new Set(['big.csv', 'dist', 'node_modules']);
fs.cpSync(fixture, workspace, { recursive: true, filter: (src) => !SKIP.has(path.basename(src)) && !/\.js(\.map)?$/.test(src) });
fs.mkdirSync(path.join(workspace, 'node_modules', 'leftpad'), { recursive: true });
fs.writeFileSync(path.join(workspace, 'node_modules', 'leftpad', 'index.js'), 'module.exports = s => s;\n');
// A short header pushes the changed lines below VS Code's "write the edits?"
// prompt, so the diff preview is actually visible in the recording.
fs.writeFileSync(path.join(workspace, 'src', 'math.ts'), [
  '/**',
  ' * Numeric helpers shared by the API routes.',
  ' * Keep these pure: no I/O and no globals.',
  ' */',
  'export function add(x: number, y: number) { return x + y; }',
  '',
  'export function clamp(n: number, lo: number, hi: number) {',
  '  return Math.min(hi, Math.max(lo, n));',
  '}',
  '',
].join('\n'));

// The editor as most people have it: the stock dark theme, no sign-in or chat
// chrome, no pop-ups. A fresh test build otherwise opens in its newest theme.
fs.mkdirSync(path.join(userData, 'User'), { recursive: true });
fs.writeFileSync(path.join(userData, 'User', 'settings.json'), JSON.stringify({
  'workbench.colorTheme': 'Dark Modern',
  'workbench.preferredDarkColorTheme': 'Dark Modern',
  'window.autoDetectColorScheme': false,
  'workbench.startupEditor': 'none',
  'workbench.tips.enabled': false,
  'workbench.secondarySideBar.defaultVisibility': 'hidden',
  'chat.commandCenter.enabled': false,
  'chat.disableAIFeatures': true,
  'editor.minimap.enabled': false,
  'editor.occurrencesHighlight': 'off',
  'editor.lightbulb.enabled': 'off',
  'editor.fontSize': 14,
  'security.workspace.trust.enabled': false,
  'telemetry.telemetryLevel': 'off',
  'update.mode': 'none',
  'extensions.ignoreRecommendations': true,
  'git.enabled': false,
}, null, 2));

const ps = spawn('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(here, 'capture.ps1'), frames, 'Visual Studio Code'], { stdio: 'inherit' });

(async () => {
  let code = 0;
  try {
    await runTests({
      extensionDevelopmentPath: repo,
      extensionTestsEnv: { SENDTOAI_TEST_HOOKS: '1' },   // activate() only exposes _test with this set
      extensionTestsPath: path.join(here, 'suite'),
      launchArgs: [workspace, `--user-data-dir=${userData}`, '--disable-extensions', '--disable-workspace-trust', '--disable-gpu'],
    });
  } catch (e) {
    console.error('demo run failed:', e.message);
    code = 1;
  } finally {
    fs.writeFileSync(path.join(frames, 'STOP'), '');
    await new Promise(r => ps.on('exit', r));
  }
  if (code) { process.exit(code); }
  const n = fs.readdirSync(frames).filter(f => f.endsWith('.png')).length;
  console.log(`frames captured: ${n}`);
  require('./build-gif.cjs');
})();
