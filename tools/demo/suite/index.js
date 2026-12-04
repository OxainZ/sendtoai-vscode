// Runs inside the VS Code extension host: the scripted demo for the README GIF.
// A pointer overlay in the sidebar clicks the real buttons; an "AI chat" page
// (tools/demo/chat.html, served from localhost) shows the paste and the reply.
// Each step records a caption with absolute timestamps for build-gif.cjs.
const vscode = require('vscode');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const PROMPT = 'Make add() reject non-finite numbers and move clamp into its own file';
const REPLY = [
  'Two changes. `clamp` moves to its own module, and `add` now validates its inputs.',
  '',
  '```ts src/utils/clamp.ts',
  'export const clamp = (n: number, lo: number, hi: number) =>',
  '  Math.min(hi, Math.max(lo, n));',
  '```',
  '',
  '```ts src/math.ts',
  '/**',
  ' * Numeric helpers shared by the API routes.',
  ' * Keep these pure: no I/O and no globals.',
  ' */',
  'export function add(x: number, y: number): number {',
  '  if (!Number.isFinite(x) || !Number.isFinite(y)) {',
  '    throw new TypeError(\'add() expects finite numbers\');',
  '  }',
  '  return x + y;',
  '}',
  '```',
].join('\n');

const framesDir = path.resolve(__dirname, '..', 'frames');
const captions = [];
let current = null;
function caption(step, title, sub) {
  const now = Date.now();
  if (current) { current.to = now; }
  current = { step, title, sub, from: now, to: null };
  captions.push(current);
}
function endCaptions() { if (current) { current.to = Date.now(); } fs.writeFileSync(path.join(framesDir, 'captions.json'), JSON.stringify(captions, null, 2)); }

// ── tiny state server for the chat page ─────────────────────────────────────
const state = { phase: 'empty', chipName: '', chipMeta: '', prompt: PROMPT, reply: REPLY, upto: 0, copyHot: false };
const html = fs.readFileSync(path.join(__dirname, '..', 'chat.html'), 'utf8');
const server = http.createServer((req, res) => {
  if (req.url.startsWith('/state')) { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(state)); return; }
  res.writeHead(200, { 'Content-Type': 'text/html' }); res.end(html);
});

exports.run = async function run() {
  const ext = vscode.extensions.getExtension('oxainz.sendtoai');
  const api = await ext.activate();
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${server.address().port}/`;
  const root = vscode.workspace.workspaceFolders[0].uri;
  const file = (...p) => vscode.Uri.joinPath(root, ...p);
  const clear = () => vscode.commands.executeCommand('notifications.clearAll');
  const demo = (a) => api._test.panelDemo(a);
  // Cursor on the empty last line: on a word it greys out every other occurrence of that word.
  const showAtEnd = async (uri) => {
    const doc = await vscode.workspace.openTextDocument(uri);
    const end = doc.lineAt(doc.lineCount - 1).range.end;
    await vscode.window.showTextDocument(doc, { preview: false, selection: new vscode.Range(end, end) });
  };

  await vscode.commands.executeCommand('workbench.action.closeAllEditors');
  await vscode.commands.executeCommand('workbench.action.closeAuxiliaryBar');
  await vscode.commands.executeCommand('workbench.action.closePanel');
  await vscode.commands.executeCommand('workbench.action.zoomIn');
  await vscode.commands.executeCommand('workbench.action.zoomIn');
  await sleep(1200);
  await clear();

  // ── 1. Pick files, type the prompt, bundle ──────────────────────────────────
  await vscode.commands.executeCommand('sendtoai.panel.focus');
  await showAtEnd(file('src', 'math.ts'));
  await sleep(900);
  await clear();
  caption(1, 'Copy: pick files, add your prompt', 'skips node_modules, lock files, secrets and anything in .gitignore');
  await sleep(2200);
  await demo({ type: 'prompt', text: PROMPT });
  await sleep(2400);
  await demo({ type: 'click', selector: '#bundleBtn' });
  await sleep(2600);                                                    // "Copied! N files · ~T tokens"
  const clip = await vscode.env.clipboard.readText();
  const files = (clip.match(/FILES INCLUDED: (\d+)/) || [])[1] || '7';
  const tokens = (clip.match(/ESTIMATED TOKENS: ([\d,]+)/) || [])[1] || '';

  // ── 2. Paste into any AI chat, get the reply ────────────────────────────────
  await clear();                                                        // a toast pauses the embedded browser
  await sleep(300);
  caption(2, 'Paste into any AI chat', 'ChatGPT, Claude, Gemini… your files and prompt arrive as one message');
  const sweep = setInterval(clear, 200);                                // a late toast would pause it mid-reply
  await vscode.commands.executeCommand('simpleBrowser.show', url);
  await sleep(1000);
  Object.assign(state, { phase: 'pasted', chipName: 'sample-api-bundle.txt', chipMeta: `${files} files · ~${tokens} tokens · pasted from clipboard` });
  await sleep(1700);
  state.phase = 'sent'; await sleep(600);
  state.phase = 'streaming';
  for (let i = 0; i <= REPLY.length; i += 9) { state.upto = i; await sleep(50); }
  state.phase = 'done'; await sleep(500);
  state.copyHot = true;
  await vscode.env.clipboard.writeText(REPLY);
  await sleep(1400);
  clearInterval(sweep);

  // ── 3. Apply the reply, preview the diff ────────────────────────────────────
  caption(3, 'Apply the reply back to your files', 'every file block becomes an edit · preview the diff first');
  await vscode.commands.executeCommand('sendtoai.panel.focus');
  await sleep(300);
  await demo({ type: 'click', selector: '[data-arg="applyResponse"]' });
  await sleep(2000);                                                    // file picker
  await vscode.commands.executeCommand('workbench.action.acceptSelectedQuickOpenItem');
  await sleep(900);                                                     // Apply / Preview / Cancel
  await vscode.commands.executeCommand('workbench.action.quickOpenSelectNext');
  await sleep(500);
  await vscode.commands.executeCommand('workbench.action.acceptSelectedQuickOpenItem');
  await sleep(3000);                                                    // diff previews
  await vscode.commands.executeCommand('workbench.action.acceptSelectedQuickOpenItem');
  await sleep(600);
  await showAtEnd(file('src', 'math.ts'));
  await sleep(2800);                                                    // edited file + "Applied 2 files"

  // ── End card ─────────────────────────────────────────────────────────────────
  await clear();
  caption('✓', 'Send to AI', 'free on the VS Code Marketplace · no API key, no telemetry · Pro is $14.99 once');
  await sleep(3200);
  endCaptions();

  // restore the fixture
  await vscode.commands.executeCommand('workbench.action.closeAllEditors');
  server.close();
};
