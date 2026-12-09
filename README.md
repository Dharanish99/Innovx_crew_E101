# AI Web Guide — Agentic UX Assistant

A zero-dependency **Chrome Extension (Manifest V3)** that turns complex web interfaces into guided, context-aware workflows. It scans visible interactive DOM elements into a compact snapshot, asks a Groq-hosted LLM for an element-grounded JSON plan, and renders a Shadow DOM assistant (`AI Web Guide`) with three modes: **Steps**, **Guide**, and **Auto**.

For architectural notes and reviewer guidance, see [docs/PROJECT_GUIDE.md](docs/PROJECT_GUIDE.md).

---

## Problem & Solution

Users frequently get stuck in multi-step forms, nested settings menus, and dynamically updating SPAs. Standard chatbots cannot see the live page or point to exact controls, while unrestricted browser automation risks submitting forms or touching sensitive inputs.

**AI Web Guide** bridges the live DOM and LLM planning with strict client- and background-side guardrails:
- **Grounded DOM perception**: Extracts up to 80 visible interactive elements (`a[href]`, `button`, `input`, `select`, `textarea`, ARIA controls), prioritizing in-viewport controls with accessible names, state flags, and landmark/form context ([`getCleanSnapshot`](src/content.js)).
- **Three UX modes**:
  - **Steps**: Interactive progress stepper, visual element highlighting, and automatic step advancement on `click`/`change`.
  - **Guide**: Numbered text instructions when you prefer reading the whole plan upfront.
  - **Auto**: Tiered execution with explicit confirmation previews for multi-step or input actions, native prototype value setters (`input`/`change` events for React/Vue), and manual fallback.
- **Bounded re-planning**: Observes DOM mutations (`MutationObserver`) and SPA route changes (`popstate`, `hashchange`, `history.pushState`/`replaceState`) to re-snapshot stale targets and re-plan remaining steps (hard-capped at 3 re-plans per goal).
- **Safety & sanitization**: Blocks interaction with `password`, `hidden`, `submit`, and sensitive fields (`otp`, `captcha`, `cvv`, `credit-card`, `card-number`, `ssn`, `pin`), validates LLM JSON responses against snapshot element IDs, scopes form validation strictly to the currently guided form, and escapes page/LLM strings via `escapeHtml()` before rendering.

---

## Architecture

```
Webpage / demo/index.html
   │
   ▼  (Content script on <all_urls>)
src/content.js  +  src/sidebar.css (Shadow DOM widget)
   │  • Scans ≤ 80 visible interactive elements (getCleanSnapshot)
   │  • Tracks DOM/URL staleness + enforces safety checks
   │  • Sends ANALYZE_REQUEST / GET_STATE / UPDATE_STEP / SAVE_TASK
   ▼
src/background.js (MV3 Service Worker)
   │  • Reads API key & model from chrome.storage.local (src/options.html)
   │  • Persists active session state in chrome.storage.session
   │  • Persists saved task roadmaps in chrome.storage.local
   │  • Validates response schema, action allowlist, and snapshot IDs
   ▼
Groq Cloud Chat Completions API (https://api.groq.com/openai/v1/chat/completions)
```

### Data & Permissions
- `storage`: Stores local configuration (`groqApiKey`, `groqModel`) and saved tasks in `chrome.storage.local`, and active roadmap state across service-worker sleeps in `chrome.storage.session`.
- `activeTab` and `<all_urls>` content script: Injects the Shadow DOM assistant and reads visible interactive element metadata when the user interacts with a page.
- `https://api.groq.com/*`: Sends the user goal, one-line page context (`Title`, `H1`, `Path`), and compact element snapshot from [src/background.js](src/background.js) to Groq. Password field values are never sent or automated.

---

## Tech Stack & Repository Layout

- **Runtime**: Vanilla JavaScript, HTML, CSS (Chrome Extension Manifest V3 — zero runtime dependencies, no bundler).
- **AI Provider**: Groq Cloud OpenAI-compatible Chat Completions API (defaults to `llama-3.1-8b-instant`; configurable via Extension Options).
- **Verification**: Node.js built-in test runner script ([tests/run-tests.js](tests/run-tests.js)) and GitHub Actions CI ([.github/workflows/ci.yml](.github/workflows/ci.yml)).

```text
Innovx_crew_E101/
├── manifest.json              # MV3 extension manifest
├── src/
│   ├── background.js          # Service worker, Groq API client, schema/ID validator
│   ├── content.js             # Shadow DOM UI, DOM snapshotter, 3 modes, re-plan loop
│   ├── options.html           # Extension options UI (API key & model)
│   ├── options.js             # chrome.storage.local config persistence
│   └── sidebar.css            # Earth-tone Shadow DOM stylesheet
├── demo/
│   └── index.html             # Self-contained synthetic demo page for evaluation
├── tests/
│   └── run-tests.js           # Zero-dependency syntax, manifest, and unit test suite
├── docs/
│   └── PROJECT_GUIDE.md       # Architecture, privacy, and review notes
└── .github/workflows/ci.yml   # Automated CI verification workflow
```

---

## Prerequisites

- **Chromium / Google Chrome** (Manifest V3 support) with an isolated browser profile recommended for testing.
- **Node.js 18+** (for running local syntax checks and automated tests; not required at browser runtime).
- **Groq API Key** (free or paid key from Groq Console) stored locally in Chrome extension options — never committed to source control.

---

## Run from a Fresh Checkout

### 1. Clone and verify locally

```bash
git clone https://github.com/Dharanish99/Innovx_crew_E101.git
cd Innovx_crew_E101
node tests/run-tests.js
```

### 2. Load the unpacked extension in Chrome

1. Open `chrome://extensions` in Chrome.
2. Enable **Developer mode** (top right).
3. Click **Load unpacked** and select the cloned `Innovx_crew_E101` repository root (the folder containing [manifest.json](manifest.json)).
4. Confirm **AI Web Guide** loads with zero errors.

### 3. Configure local model & API key

Example configuration values entered in the Extension Options UI (stored in `chrome.storage.local` only):

```json
{
  "groqApiKey": "gsk_your_local_key_here",
  "groqModel": "llama-3.1-8b-instant"
}
```

1. In `chrome://extensions`, click **Details → Extension options** on **AI Web Guide** (or trigger a query in the sidebar and click **Open Extension Options** when prompted).
2. Enter your Groq API key and keep `llama-3.1-8b-instant` (or set another Groq model such as `openai/gpt-oss-120b` or `meta-llama/llama-4-scout-17b-16e-instruct`).
3. Click **Save Settings**.

### 4. Serve and open the synthetic demo page

No hosted live demo exists; the repository includes a self-contained synthetic web app at [demo/index.html](demo/index.html):

```bash
python -m http.server 8000
```

Then open `http://localhost:8000/demo/index.html` in the browser profile where the extension is loaded.

---

## Demo Workflow & Sample Output

1. Click the floating assistant icon in the bottom-right corner of [demo/index.html](demo/index.html) (or press `Alt+S` for an instant local Quick Scan).
2. **Steps mode**: Ask `"Open Profile Form and focus Display Name"`. The planner highlights each control in order, auto-advances on click/input, and detects the dynamic DOM/URL switch (`#profile`) via `MutationObserver` + History hooks.
3. **Guide mode**: Switch the header tab to **Guide** and submit `"Filter catalog to Laptops"` to view the full numbered instruction list.
4. **Auto mode**: Switch to **Auto**, ask `"Search for laptops and select Laptops category"`, review the Tier 2 confirmation card, click **Proceed**, and verify in the demo page's **Live Interaction Log** that native `input` and `change` events updated both controls.
5. **Safety verification**: Switch to the **Safety Checks** tab in the demo page and confirm password inputs are blocked and the literal `<img src=x onerror=...>` label renders as harmless text.

### Example validated planner JSON ([src/background.js](src/background.js))

```json
{
  "roadmap": [
    {
      "step_id": 1,
      "action": "type",
      "target_id": "a1b2c3d4",
      "target_hint": "Search products",
      "value": "laptops",
      "reasoning": "Filter the catalog by keyword"
    },
    {
      "step_id": 2,
      "action": "select",
      "target_id": "e5f6g7h8",
      "target_hint": "Category",
      "value": "Laptops",
      "reasoning": "Narrow results to the Laptops category"
    }
  ],
  "guidance_text": "I'll type laptops into the search box and select the Laptops category.",
  "clarification_needed": false
}
```

### Keyboard Shortcuts

- `Alt+S`: Open assistant and run local **Quick Scan** page overview.
- `Alt+G`: Repeat the current guided step in chat.
- `Esc`: Collapse assistant and clear page highlights.

---

## Validation Commands

Run syntax checks and all unit/integration tests from the repository root:

```bash
node --check src/background.js
node --check src/content.js
node --check src/options.js
node --check tests/run-tests.js
node tests/run-tests.js
```

All 14 automated test groups run offline in Node with zero external dependencies and match [.github/workflows/ci.yml](.github/workflows/ci.yml).

---

## Model & Deployment Notes

- **Structured Output behavior**: [src/background.js](src/background.js) sets `stream: false` and `max_tokens: 2048`. It sends `response_format: { type: "json_schema", ... }` with `strict: true` for `openai/gpt-oss-20b`, `openai/gpt-oss-120b`, and `openai/gpt-oss-safeguard-20b`, `strict: false` for `meta-llama/llama-4-scout-17b-16e-instruct`, `meta-llama/llama-4-maverick-17b-128e-instruct`, and `moonshotai/kimi-k2-instruct` (`-0905`), and `{ type: "json_object" }` for `llama-3.1-8b-instant` and all other models (plus automatic fallback to `json_object` on HTTP 400 schema rejection).
- **Production deployment note**: This build is intended for local unpacked evaluation using a user-supplied Groq key in `chrome.storage.local`. Before Chrome Web Store or public distribution, route Groq calls through an authenticated backend proxy so API keys and rate limits are managed server-side.
