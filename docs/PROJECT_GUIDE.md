# AI Web Guide — Project & Reviewer Guide

**AI Web Guide** (Agentic UX Assistant) is a Manifest V3 Chromium extension that runs a Shadow DOM assistant ([src/content.js](../src/content.js)) on matching pages and routes planning and persistence requests through an MV3 background service worker ([src/background.js](../src/background.js)).

**Repository files**: [manifest.json](../manifest.json) | [src/content.js](../src/content.js) | [src/background.js](../src/background.js) | [src/options.html](../src/options.html) | [demo/index.html](../demo/index.html) | [tests/run-tests.js](../tests/run-tests.js)

## Architecture & Security Review Checklist

1. **Manifest & Permissions** ([manifest.json](../manifest.json)):
   - Declares `storage`, `activeTab`, and `host_permissions` limited to `https://api.groq.com/*`.
   - Registers `src/background.js` as the MV3 `service_worker`, `src/options.html` as the `options_page`, `src/content.js` on `<all_urls>`, and exposes `src/sidebar.css` via `web_accessible_resources`.
2. **Data Sent Outside the Browser**:
   - Requests are sent only from [src/background.js](../src/background.js) when the user submits a goal (or an automatic re-plan runs, capped at 3 per goal).
   - Payload includes the user query, a one-line context (`Title`, `H1`, `Path`), and up to 80 compact interactive element descriptors (`id`, `tag`, `role`, accessible `name`, `type`, `state`, `group`, `inViewport`). Full page HTML bodies and password values are never collected or sent.
3. **Provider Failure & Error Behavior**:
   - Missing key (`MISSING_API_KEY`) or rejected key (`401`/`403` -> `INVALID_API_KEY`): surfaces an inline prompt with an **Open Extension Options** button.
   - Rate limit (`429`), model error (`404`/model mismatch), malformed JSON, or network error: returns a structured error object without crashing the service worker or sidebar.
4. **Local Demonstration**:
   - Follow [the README](../README.md) using a separate Chrome profile, a local Groq key saved via [src/options.html](../src/options.html), and the self-contained synthetic page at [demo/index.html](../demo/index.html).
