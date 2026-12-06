# 🚀 Send to AI — Copy Codebase to ChatGPT, Claude & Gemini

[![Version](https://img.shields.io/visual-studio-marketplace/v/oxainz.sendtoai?label=marketplace&color=e07b39)](https://marketplace.visualstudio.com/items?itemName=oxainz.sendtoai)
[![Open VSX](https://img.shields.io/open-vsx/v/oxainz/sendtoai?label=open%20vsx&color=5b4bdb)](https://open-vsx.org/extension/oxainz/sendtoai)
[![MIT License](https://img.shields.io/badge/license-MIT-green)](LICENSE)
<!-- Uncomment once the numbers are worth showing (they render live from the marketplace):
[![Installs](https://img.shields.io/visual-studio-marketplace/i/oxainz.sendtoai)](https://marketplace.visualstudio.com/items?itemName=oxainz.sendtoai)
[![Rating](https://img.shields.io/visual-studio-marketplace/stars/oxainz.sendtoai)](https://marketplace.visualstudio.com/items?itemName=oxainz.sendtoai&ssr=false#review-details)
-->

**Copy your codebase into ChatGPT, Claude or Gemini in one paste, then apply the AI's reply back to your files, with a diff preview and undo.** No API key. No telemetry. Works with the chat you already use.

<img src="images/demo.gif" alt="Send to AI in 30 seconds: pick files and type a prompt, Bundle copies them with a token count, paste into any AI chat, then Apply AI Reply writes the answer back to your files after a diff preview" width="960">

<details><summary>Panel at a glance</summary>

<img src="images/panel.png" alt="SendToAI panel: pick bundle mode, check files with live token estimates, choose prompt and output format, bundle to clipboard" width="480">

</details>


- **Copy**: bundle the whole project, your open tabs, or only the files with errors from the Problems panel, with the exact error messages attached.
- **Paste**: into ChatGPT, Claude, Gemini or any other chat. A token count and context-window bars show whether it fits before you paste.
- **Apply**: copy the AI's whole reply and click **📥 Apply AI Reply**. Pick the files, preview the diff, write the edits. Ctrl+Z undoes each file.

Web bundlers can't see your Problems panel or write to your files. This runs in your editor, so it can.

**Install:** click **Install** above, or search "Send to AI" in the Extensions view (Cursor, Windsurf, VSCodium: [Open VSX](https://open-vsx.org/extension/oxainz/sendtoai)). Then press `Ctrl+Alt+B` (`Cmd+Alt+B`) to open the panel. Free for the 50 most relevant files; [Pro is $14.99 once](https://sendtoai.dev#pricing) for the whole project.

---

## ✨ What makes it different

### 🐛 Bundle Errors — task-aware by construction
One click bundles **only the files VS Code is reporting errors/warnings on**, with the exact diagnostics (`src/api.ts:42:7 [ERROR] Property 'id' does not exist…`) and a ready-to-paste *"please fix these"* prompt. Web bundlers can't read your Problems panel. This can.

> It captures a **snapshot of the Problems panel** as it is right now. If the errors look stale or wrong, save the file or run *"Developer: Reload Window"* / *"Restart Language Server"* so the diagnostics refresh first.

### 📥 Apply AI Reply — the round trip
Copy the AI's response (code blocks labelled with file paths), run the command, and **pick which edits to apply**. Every write is:
- ✅ **Reviewable** — shows up in the editor and in `git diff`
- ✅ **Undoable** — a single `Ctrl+Z`
- ✅ **Safe** — you choose each file; it creates new ones or replaces existing ones

No more hand-copying snippets back block by block.

> **Tip:** copy the AI's *whole* reply, not the chat's per-block "copy code" button — the file path and the ` ``` ` fences must be on the clipboard for the edits to be detected.

### 🎯 Relevance ranking — keep what matters *(Pro · part of Fit to AI Window)*
When a bundle must be trimmed to fit a token window, files are ranked by **relevance to your actual task** — filename/path/content overlap with your prompt, plus structural priors that keep entry points, READMEs and config and demote tests, generated code and lockfiles. Dumb bundlers cut the biggest files; this cuts the *least relevant* ones.

### 🔗 Dependency-graph awareness — connected, not orphaned *(Pro · part of Fit to AI Window)*
A file imported by a relevant file inherits part of that relevance, so the **local dependencies of what you're working on survive the cut alongside it**. Follows relative `import`/`require`/`from` edges in JS/TS and Python. You get complete, connected context — not orphaned snippets.

---

## 💰 Free + Pro ($14.99 one-time)

Works with **any** AI you already use — it's a companion to your existing chat subscription (or a free one), not a replacement for it. No monthly fee, no API key.

| | Copy-pasting by hand | Web bundler tools | **Send to AI** |
|---|---|---|---|
| **Bundle errors straight from the Problems panel** | ❌ | ❌ can't see your editor | ✅ |
| **Apply the AI's reply back to your files** | hand-copy each block | ❌ | ✅ one command, undoable |
| **Task-aware relevance ranking on trim** | — | biggest-file-first cuts | ✅ keeps what matters |
| **Dependency-graph aware selection** | ❌ | ❌ | ✅ |
| **Your code leaves your machine** | to your AI only | uploaded to their server | to your AI only |
| **Price** | free (your time) | varies | **free · Pro $14.99 once** |

### 🆓 Free tier
- Project bundling — bundles the **50 most relevant files** of any project (never a paywall: you always get a usable bundle, ranked by relevance to your task)
- **🐛 Bundle Errors + 📥 Apply AI Reply** — the full round-trip loop
- All **4 output formats** (Standard, Claude XML, Compact, Minimal)
- Visual file picker with live per-file token estimates
- Open Tabs mode, Project Notes (persistent context), token + cost estimator
- Context-window bars for ChatGPT / Claude / Gemini
- `.gitignore` + `.sendtoaiignore` aware auto-ignore

### 💎 Pro tier ($14.99 lifetime)
- **Unlimited** files per bundle
- **🔀 Git Changes mode** — bundle only modified, staged and new files for AI code review
- **🎯 Fit to AI Window** — auto-trim to your AI's context using relevance
  ranking + dependency-graph awareness (keeps what matters, not the biggest files)
- **📋 Named presets** (up to 10) — one-click reload of "backend only" etc.
- Use it on up to **5 machines** — run *Deactivate License on This Machine* to move a slot
- All future Pro features included

**[🚀 Upgrade — $14.99 lifetime](https://sendtoai.dev)** · plus VAT where applicable · No subscription. 30-day money-back guarantee.

Working in a team? The **Team pack** ($39 once, 5 developers, 25 activations on one key) is on [sendtoai.dev](https://sendtoai.dev#pricing).

---

## 📦 Quick start

1. **Install** the extension from the [VS Code Marketplace](https://marketplace.visualstudio.com/items?itemName=oxainz.sendtoai) or, for Cursor, Windsurf and VSCodium, from [Open VSX](https://open-vsx.org/extension/oxainz/sendtoai) — the **SendToAI** icon appears in the activity bar.
2. Open the panel, tick the files and click **Bundle to Clipboard**. Or right-click a folder → **Bundle Project for AI**, or a file → **Copy File or Selection for AI**.
3. Paste into your favourite AI chat — then copy its reply and hit **📥 Apply AI Reply**.

### Typical loop
```
🐛 Bundle Errors  →  paste into Claude/ChatGPT  →  copy reply  →  📥 Apply AI Reply  →  Ctrl+Z if you don't like it
```

---

## 🎮 Usage

### Sidebar panel
The fastest path — open the **SendToAI** view and click:
- **🐛 Bundle Errors** — bundle everything with a problem + the messages
- **📥 Apply AI Reply** — apply the AI's code blocks back to your files
- Bundle project, pick output format, set a token window, estimate cost

### Keyboard shortcuts
- `Ctrl+Alt+B` (`Cmd+Alt+B`): open the Send to AI panel; with the panel open, it presses **Bundle to Clipboard**
- `Ctrl+Alt+A` (`Cmd+Alt+A`): copy the current file (or selection) to the clipboard with its path, unsaved edits included

### Command Palette
`Ctrl+Shift+P` → type **"Send to AI"** → pick any command (including Bundle Errors / Apply AI Reply).

After buying, the confirmation page activates Pro in one click; **Enter License Key** is the manual route. Pro license commands: **Enter License Key**, **Deactivate License on This Machine** (frees one of your 5 slots before moving to a new PC), and **Show License Activity** (a timestamped activation log to send support if anything goes wrong).

---

## ⚙️ Configuration

`File > Preferences > Settings` → search **"Send to AI"**:

```json
{
    "sendtoai.licenseKey": "XXXXXXXX-XXXX-XXXX-XXXX-XXXXXXXXXXXX",
    "sendtoai.autoOpenAI": false
}
```

### Custom ignore patterns
Create a `.sendtoaiignore` in your project root, or in any subfolder — same syntax and scoping as `.gitignore`:

```
# .sendtoaiignore
secrets/**
*.generated.ts
docs/
```

Every `.gitignore` inside the folder you opened is honoured the way git does it: one per folder, each applying to its own folder and below, deeper files winning over shallower ones, plus the repository's `info/exclude`. (Ignore files above the opened folder and your global git ignore file are not read.) In a folder that has both files, `.sendtoaiignore` is read last, so it has the final word there. The built-in credential rules (`.env` files, keys, cloud credentials…) apply on top and cannot be switched off with a `!` pattern.

---

## 🤝 Works with every AI

- **ChatGPT** (GPT-5 family and newer)
- **Claude** (Haiku, Sonnet, Opus)
- **Google Gemini** (Pro, Ultra)
- **Local models** (Ollama, LM Studio)

Output formats include an **XML** mode tuned for Claude and structured analysis, plus **Compact**/**Minimal** for tight token budgets.

---

## 🔒 Privacy & security

- ✅ **Your code stays on your machine** — bundling is 100% local; the only place it goes is the clipboard, and from there to whichever AI *you* paste it into
- ✅ **No telemetry, no analytics** — the free tier makes zero network calls
- ✅ **Pro license check is the one exception** — with a key set, the extension verifies it with the Send to AI license service (sendtoai-refund-hook.oxainz.workers.dev, a Cloudflare Worker run by the developer). Keys bought through Lemon Squeezy before 2027 may also be checked with api.lemonsqueezy.com until it shuts down on 31 March 2027. What is sent: the key plus an activation name made of your computer's hostname and a random per-install id, cached for 24 hours. Nothing about your code is included. Once verified, Pro keeps working offline with no time limit
- ✅ **Secrets are never bundled** — `.env*`, private keys and certificates (`.pem`, `.key`, `.p12`…), `.npmrc`/`.netrc`, cloud credential files and Terraform state are always skipped, symlinks are never followed, and files over 1 MB are left out
- ✅ **0 known vulnerabilities** — dependencies patched and pinned (`npm audit` clean)
- ✅ **Open source** — audit it yourself

---

## 🎯 Perfect for

- 🐛 Fixing a wall of compiler/linter errors in one paste
- 📊 AI code reviews across multiple connected files
- 🔄 Refactoring with full, dependency-aware context
- 🧪 Generating tests from existing code
- 💡 Architecture discussions grounded in the real codebase

---

## 📞 Support

- 🌐 **Website**: [sendtoai.dev](https://sendtoai.dev)
- 📝 **How it compares**: [Send to AI vs Repomix vs gitingest](https://dev.to/oxainz/pasting-a-whole-repo-into-chatgpt-or-claude-from-vs-code-send-to-ai-vs-repomix-vs-gitingest-1b9e) (dev.to)
- 🐛 **Found a bug?** [Open an issue](https://github.com/OxainZ/sendtoai-vscode/issues)
- 💬 **Need help?** support@sendtoai.dev
- 💳 **Billing & refunds**: 30-day no-questions refund — email support@sendtoai.dev with your order number. Purchases are processed by Stripe as merchant of record (Stripe handles tax and VAT), so your receipt and card statement show **Link**, Stripe's checkout. After payment you get one-click **Activate in VS Code / Cursor / Windsurf** buttons, and the key is e-mailed to you
- ⭐ **Useful?** [Leave an honest review](https://marketplace.visualstudio.com/items?itemName=oxainz.sendtoai&ssr=false#review-details)

## 📄 License

MIT — see [LICENSE](LICENSE).

---

**Bundle your errors + connected code for any AI, paste the answer back, apply it — no API key. Free tier, Pro is $14.99 once.** 🔧
