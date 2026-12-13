<div align="center">

# SAAB — Autonomous Academic Assistant & Operations Console

**Multi-portal browser automation, curriculum benchmarking, and live operations console for Scaler Academy and BITS Pilani (Coursera BSc CS).**

[![SAAB CI](https://github.com/Ujjwaljain16/SAAB/actions/workflows/ci.yml/badge.svg)](https://github.com/Ujjwaljain16/SAAB/actions/workflows/ci.yml)
[![Node.js](https://img.shields.io/badge/Node.js-20.x%20%7C%2022.x-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![Tests](https://img.shields.io/badge/Tests-133%20TAP%20%2B%2013%20DOM%20Suites-10b981)](./test)
[![Lint](https://img.shields.io/badge/ESLint-0%20Errors-3b82f6)](./eslint.config.js)
[![Playwright](https://img.shields.io/badge/Browser-Playwright%20Chromium-2ead33?logo=playwright&logoColor=white)](https://playwright.dev/)

<br />

<img src="./docs/screenshots/console-desktop.png" alt="SAAB V2 Operations Console showing Scaler Learning Hub, pre-flight readiness strip, and compact live Workers dock" width="100%" />

</div>

---

## What SAAB Actually Does

SAAB connects headless or visible Chromium sessions (via Playwright Persistent Profiles) with a local multi-provider LLM cascade (`Gemini → Groq → Grok`), an offline study-notes retrieval engine (`AnswerStore`), and an operations console (`http://127.0.0.1:3000`):

- **Safe-by-Default Execution:** Both CLI runners (`main.js`, `bits_main.js`) and the V2 Operations Console launch in **Practice & Dry-Run** mode by default—scanning curricula, parsing questions, verifying SQL/DSA/MCQ candidates, and printing previews locally without clicking portal submission buttons unless `--submit` / confirmed Live mode is explicitly selected.
- **Scaler Academy Automation Engine ([`main.js`](./main.js)):**
  - Crawls term subjects and assignment tables ([`crawler.js`](./crawler.js)), skips locked classes (*"Problems will open in..."*), and tracks solved state atomically in `run-state.json`.
  - Runs a concurrent Playwright worker page pool (`SOLVE_CONCURRENCY=1..8`) with a **coalesced re-auth lock** (one leader worker refreshes expired Google OAuth cookies while sibling workers wait and reload cleanly) and **per-problem execution deadlines** (`PROBLEM_TIMEOUT_MS`) that recycle hung pages ([`concurrency_utils.js`](./concurrency_utils.js)).
  - **Dynamic Runtime Adaptation:** Automatically locks single-language coding questions (e.g., `MySQL 5.6`, `PySpark`) to the editor's available runtime while respecting user `PREFERRED_LANGUAGE` on multi-language DSA problems ([`scaler_page.js`](./scaler_page.js)).
  - **ReAct Retries & Multi-Select MCQs:** Captures judge error output, evicts failed cache entries, excludes confirmed wrong options (or exact wrong multi-select sets for checkbox questions via `MCQ_MAX_TRIES`), and crawls specific terms via `--term="SEM 5"` (`TARGET_TERM`).
  - **Container Labs & VS Code Workspaces:** Acquires an exclusive `AsyncMutex` for Maxwell xterm labs ([`lab_handler.js`](./lab_handler.js)) with command safety filtering ([`lab_guard.js`](./lab_guard.js)) and VS Code IDE workspaces ([`workspace_manager.js`](./workspace_manager.js)).
- **BITS Pilani Coursera Engine ([`bits_main.js`](./bits_main.js), [`bits_handler.js`](./bits_handler.js), [`bits_crawler.js`](./bits_crawler.js)):**
  - Syncs live enrolled courses and deadline feeds from the Coursera BSc CS dashboard.
  - Explicitly isolates **Staff-Graded / Peer-Graded / Group Submissions** (`MANUAL ONLY`) so manual work is never touched.
  - Matches questions against local lecture notes & JSON/PDF/TXT/MD study sheets ([`answer_indexer.js`](./answer_indexer.js)), enforces DOM radio/checkbox states via CDP verification, and runs a pre-submission completeness audit.
- **Multi-Provider AI Pool & Rate Governance ([`solver.js`](./solver.js), [`rate_limiter.js`](./rate_limiter.js)):**
  - Uses Google's `@google/genai` SDK with comma-separated API key rotation (`GEMINI_API_KEYS`) and **model waterfall pooling** (`GEMINI_MODELS`), rolling high-quota Flash-Lite models (`gemini-3.5-flash-lite`, `gemini-3.1-flash-lite`) ahead of lower daily-cap models (`gemini-2.5-flash`).
  - Falls back automatically to Groq (`llama-3.3-70b-versatile`, `qwen/qwen3-32b`) and xAI Grok (`grok-beta`) with sliding-window RPM/RPD limiters, persisted `.quota/` budgets, circuit breakers, and SHA-256 disk caching (`.solver-cache/`).
- **V2 Operations Console ([`ui_server.js`](./ui_server.js), [`ui/`](./ui)):**
  - Localhost-bound monochrome operations console with collapsible navigation rail, keyboard Command Palette (`Ctrl+K`), resizable/repositionable Bottom & Right Live Monitor dock (`Ctrl+J`), real-time **Workers** & **Execution Trace** panels over Node IPC + SSE sequence replay, **Study Notes** uploader, searchable **Run History** audit, and 3-tab **Settings & Keys** modal.
- **Companion Browser Extension ([`./extension`](./extension)):**
  - Manifest V3 Chrome extension built with Vite + TypeScript (see [`extension/README.md`](./extension/README.md)).

---

## Interface Tour

<table>
  <tr>
    <td width="50%" valign="top">
      <strong>Right-Docked Split + Execution Trace</strong><br />
      Authoritative Node IPC events stream directly into a compact chronological timeline (deduplicated per <code>eventKey</code>, zero stdout race conditions).<br /><br />
      <img src="./docs/screenshots/execution-trace-dock.png" alt="Right-docked Execution Trace view" />
    </td>
    <td width="50%" valign="top">
      <strong>BITS Pilani Degree &amp; Deadlines Queue</strong><br />
      Synced enrollment metrics, course cards, and deadline classification table with manual project isolation.<br /><br />
      <img src="./docs/screenshots/bits-degree-view.png" alt="BITS Pilani Degree view" />
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <strong>Settings Modal &amp; Model Waterfall Pool</strong><br />
      Manage masked BYOK keys, one-click <code>GEMINI_MODELS</code> high-quota presets, live connectivity tests, and solver cache pruning.<br /><br />
      <img src="./docs/screenshots/settings-waterfall.png" alt="Settings modal AI and Model Waterfall configuration" />
    </td>
    <td width="50%" valign="top" align="center">
      <strong>Responsive Mobile Console (390&times;844)</strong><br />
      Zero-overflow mobile shell with slide-over navigation drawer and stacked terminal/monitor controls.<br /><br />
      <img src="./docs/screenshots/console-mobile.png" alt="Responsive mobile layout" width="280" />
    </td>
  </tr>
</table>

---

## Architecture & Security Guarantees

For the full technical specification, see [`ARCHITECTURE.md`](./ARCHITECTURE.md).

<div align="center">
  <img src="./arch.png" alt="SAAB system architecture diagram" width="85%" />
</div>

### Production Hardening Built Into the Server & Runners

| Layer | Implementation |
|---|---|
| **Localhost & Origin Security** | [`ui_server.js`](./ui_server.js) binds strictly to `127.0.0.1` and validates `Host` and mutating `Origin` / `Referer` headers via `isLocalhostOrigin` ([`ui_server_utils.js`](./ui_server_utils.js)). |
| **Command Injection Prevention** | `/api/run` validates every field against strict allowlists (`validateRunRequest`) and spawns child processes with `shell: false`. |
| **Secret Masking & Redaction** | `GET /api/settings` returns masked previews only; `redactSecrets()` scrubs API keys (`AIza...`, `gsk_...`, `xai-...`), `.env` secrets, and bearer tokens from SSE logs, errors, and `/api/runs/:runId` exports. |
| **Authoritative 9-State Lifecycle** | Tracks `IDLE → PREFLIGHT → STARTING → RUNNING → STOPPING → COMPLETED / STOPPED / FAILED / STARTUP_ERROR`, blocks duplicate runs (`409 Conflict`), and kills child process trees cleanly on server shutdown (`SIGINT`/`SIGTERM`/`exit`) to prevent orphan Chrome processes. |
| **IPC Telemetry & SSE Replay** | Children spawn with `SAAB_IPC_TRACE=1` as a single authoritative trace source, enforce strictly increasing per-worker sequence IDs (`incoming.seq > current.seq`), sweep non-terminal workers cleanly on termination, and replay missed SSE events (`Last-Event-ID` / `?sinceSeq=`) from a 500-event ring buffer. |

---

## Quick Start

### Option A: Turnkey Launcher (Zero Manual Setup)
[`scripts/bootstrap.js`](./scripts/bootstrap.js) checks dependencies, initializes `.env`, and runs automatically on `npm start`:

```powershell
# Windows (PowerShell)
npm start
# or .\run.ps1  /  run.bat
```

```bash
# Linux / macOS
./run.sh
```

Then open **`http://127.0.0.1:3000`** (`http://localhost:3000`).

### Option B: Manual Setup
```bash
git clone https://github.com/Ujjwaljain16/SAAB.git
cd SAAB
npm install
npx playwright install chromium
cp .env.example .env
```

Edit `.env` (or configure everything directly inside **Settings & Keys** in the web console):
```env
GEMINI_API_KEYS=AIzaSy...
GEMINI_MODELS=gemini-3.5-flash-lite,gemini-3.1-flash-lite,gemini-2.5-flash
GROQ_API_KEY=gsk_...
SOLVE_CONCURRENCY=4
```

### Authenticate Portal Sessions (One-Time)
```bash
npm run auth        # Opens Chrome for Scaler Academy login (saves temp_chrome_profile / session.json)
npm run auth:bits   # Opens Chrome for BITS Pilani Coursera SSO (saves temp_chrome_profile_bits / session_bits.json)
```

---

## Keyboard Shortcuts (Operations Console)

| Shortcut | Action |
|---|---|
| `Ctrl+K` / `Cmd+K` | Open **Command Palette** (view switching, dock toggles, SSE reconnect) |
| `Ctrl+B` / `Cmd+B` | Collapse / expand left navigation rail |
| `Ctrl+J` / `Cmd+J` | Collapse / expand Live Monitor dock |
| `Arrow` / `Shift+Arrow` | Resize Bottom or Right monitor split when focus is on the dock separator (`role="separator"`) |
| `Escape` | Close Command Palette, Settings Modal, Confirm Dialog, or Mobile Navigation Drawer |

---

## CLI & NPM Scripts Reference

### Safe Diagnostic & Dry-Run Workflows (No Submissions)
```bash
npm run dry-run             # Scaler full dry-run preview across pending classes
npm run dry-run:mcq         # Scaler MCQ-only dry-run preview
npm run start:bits:dry-run  # BITS Coursera dry-run preview across pending quizzes
npm run start:bits:one      # BITS Coursera single-assessment dry-run (--limit=1)
```

### Targeted Live Runs
```bash
node main.js --submit --only-mcq                 # Scaler MCQ live run
node main.js --submit --skip-labs                # Scaler MCQ + Coding (skip terminal containers)
node main.js --submit --only-labs                # Scaler terminal/VS Code labs only
node main.js --submit --class=594119 --lang=mysql
node main.js --submit --subject="Data Engineering" --term="SEM 5" --max-submissions=3
npm run start:bits                               # BITS Coursera live run (--bits --submit)
```

### Utility & Cache Scripts
```bash
npm run cache:prune         # Remove stale (>30d) or corrupt entries from .solver-cache/
npm run cache:clear         # Empty entire solver cache
npm run build:extension     # Build Chrome extension in ./extension
npm run test:extension      # Run Chrome extension Vitest suite
```

---

## Testing & Verification

All checks run automatically in [`.github/workflows/ci.yml`](./.github/workflows/ci.yml) on **Ubuntu (Node `20.x` & `22.x`)**:

```bash
npm run lint          # ESLint quality gate (0 errors / 0 warnings)
npm test              # 133 TAP unit, concurrency, security, and Playwright E2E/UI tests
node test_bits_dom.js # 13 offline BITS Coursera DOM & AnswerStore workflow suites
```

---

## Repository Structure

```text
SAAB/
├── main.js                   # Scaler worker pool, cross-pass skip logic, ReAct loops & checkpoints
├── concurrency_utils.js      # Coalesced session re-auth lock & per-problem timeout deadline
├── crawler.js                # Scaler subject & class curriculum crawler
├── scaler_page.js / _login.js / _url.js
├── mcq_handler.js / injector.js / lab_handler.js / lab_guard.js / workspace_manager.js
├── bits_main.js              # BITS Pilani Coursera orchestrator
├── bits_handler.js           # Coursera ReAct checkbox enforcer, Study Notes lookup & audit gate
├── bits_crawler.js / bits_auth.js / bits_config.js / sync_degree_status.js
├── solver.js / rate_limiter.js / code_utils.js / answer_indexer.js / run_state.js / paths.js
├── ui_server.js              # Localhost Express + IPC child bridge + SSE replay server
├── ui_server_utils.js        # Origin checks, allowlist validation, secret redaction, lifecycle FSM
├── ui/                       # V2 Operations Console (ES modules, tokens/components/shell CSS)
│   ├── index.html & app.js
│   ├── components/           # ConfirmDialog, CommandPalette, LogViewer, ResizableDock, InlineFeedback
│   ├── state/                # Reactive store (saab.workspace.v2) & SSE reconnection FSM
│   ├── views/                # Scaler Hub, BITS Degree, Study Notes, Run History, Settings Modal
│   └── styles/               # tokens.css, components.css, shell.css
├── extension/                # Manifest V3 Chrome companion extension (Vite + TypeScript)
├── docs/screenshots/         # README console & mobile screenshots
├── scripts/                  # bootstrap.js, prune_cache.js, run_tests.js
└── test/                     # 133 TAP unit/server/Playwright E2E tests + test_bits_dom.js
```

---

## Contributing

Contributions, bug reports, and platform adapter improvements are welcome via issues and pull requests.
