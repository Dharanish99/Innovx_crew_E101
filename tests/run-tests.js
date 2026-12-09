#!/usr/bin/env node
/**
 * Zero-dependency verification suite for AI Web Guide (MV3 Chrome Extension).
 * Run: node tests/run-tests.js
 */

const fs = require("fs");
const path = require("path");
const vm = require("vm");
const assert = require("assert");
const { execFileSync } = require("child_process");

const ROOT = path.resolve(__dirname, "..");
let passed = 0;
let failed = 0;

async function runTest(name, fn) {
    try {
        await fn();
        passed++;
        console.log(`PASS: ${name}`);
    } catch (err) {
        failed++;
        console.error(`FAIL: ${name}\n  ${err.stack || err.message}`);
    }
}

function loadBackground(overrides = {}) {
    const code = fs.readFileSync(path.join(ROOT, "src", "background.js"), "utf8");
    const sessionStore = overrides.sessionStore || {};
    const localStore = overrides.localStore || { groqApiKey: "test-key", groqModel: "llama-3.1-8b-instant" };
    let messageHandler = null;

    const ctx = {
        console: overrides.console || { log: () => {}, warn: () => {}, error: () => {} },
        Set, Array, Object, String, Boolean, Date, RegExp, JSON, Promise, Error,
        fetch: overrides.fetch || (async () => ({ ok: true, json: async () => ({ choices: [{ message: { content: "{}" } }] }) })),
        chrome: {
            runtime: {
                lastError: null,
                onInstalled: { addListener: () => {} },
                onMessage: { addListener: (fn) => { messageHandler = fn; } },
                openOptionsPage: (cb) => cb && cb()
            },
            storage: {
                local: {
                    get: async (keys) => {
                        const out = {};
                        (Array.isArray(keys) ? keys : [keys]).forEach(k => {
                            if (localStore[k] !== undefined) out[k] = localStore[k];
                        });
                        return out;
                    },
                    set: async (items) => Object.assign(localStore, items)
                },
                session: {
                    get: async (keys) => {
                        const out = {};
                        (Array.isArray(keys) ? keys : [keys]).forEach(k => {
                            if (sessionStore[k] !== undefined) out[k] = sessionStore[k];
                        });
                        return out;
                    },
                    set: async (items) => Object.assign(sessionStore, items)
                }
            }
        }
    };
    vm.runInNewContext(code, ctx);
    const dispatchMessage = (request) => new Promise((resolve) => {
        messageHandler(request, {}, resolve);
    });
    return { ctx, sessionStore, localStore, dispatchMessage };
}

function loadContentContext(customDom = {}) {
    const code = fs.readFileSync(path.join(ROOT, "src", "content.js"), "utf8");
    const sentMessages = [];

    function FakeHTMLInputElement() {}
    Object.defineProperty(FakeHTMLInputElement.prototype, "value", {
        set(v) { this._nativeVal = v; },
        get() { return this._nativeVal || ""; }
    });
    function FakeHTMLSelectElement() {}
    Object.defineProperty(FakeHTMLSelectElement.prototype, "value", {
        set(v) { this._nativeSelectVal = v; },
        get() { return this._nativeSelectVal || ""; }
    });

    const ctx = {
        console: { log: () => {}, warn: () => {}, error: () => {} },
        Math, JSON, Date, Set, Array, Object, String, Boolean, RegExp, Map, Promise, Error,
        CSS: { escape: (x) => String(x).replace(/["\\]/g, "\\$&") },
        Event: function (type, opts) { this.type = type; this.opts = opts; },
        HTMLInputElement: FakeHTMLInputElement,
        HTMLTextAreaElement: FakeHTMLInputElement,
        HTMLSelectElement: FakeHTMLSelectElement,
        setTimeout: () => 0,
        clearTimeout: () => {},
        sessionStorage: { getItem: () => null, setItem: () => {} },
        localStorage: { getItem: () => null, setItem: () => {} },
        chrome: {
            runtime: {
                getURL: (p) => `chrome-extension://test/${p}`,
                sendMessage: (msg, cb) => {
                    sentMessages.push(msg);
                    if (typeof cb === "function" && customDom.onSendMessage) {
                        customDom.onSendMessage(msg, cb);
                    }
                }
            }
        },
        window: {
            location: {
                origin: "https://example.com",
                href: customDom.href || "https://example.com/demo",
                pathname: customDom.pathname || "/demo"
            },
            addEventListener: () => {},
            removeEventListener: () => {},
            getComputedStyle: () => ({ display: "block", visibility: "visible", opacity: "1", position: "static" }),
            scrollY: 0,
            scrollX: 0,
            innerHeight: 800,
            innerWidth: 1200
        },
        document: {
            readyState: "loading",
            title: customDom.title || "Demo Page",
            body: customDom.body || { innerText: "" },
            querySelector: customDom.querySelector || (() => null),
            querySelectorAll: customDom.querySelectorAll || (() => []),
            getElementById: customDom.getElementById || (() => null),
            addEventListener: () => {},
            createElement: customDom.createElement || (() => ({
                style: {},
                classList: { add: () => {}, remove: () => {}, toggle: () => {} },
                setAttribute: () => {},
                appendChild: () => {}
            }))
        }
    };

    vm.runInNewContext(code + "\nthis.__AgentSidebar = AgentSidebar; this.__getCleanSnapshot = getCleanSnapshot;", ctx);
    return { ctx, sentMessages, FakeHTMLInputElement, FakeHTMLSelectElement };
}

(async () => {
    await runTest("JS syntax checks pass across src/", () => {
        for (const rel of ["src/background.js", "src/content.js", "src/options.js"]) {
            execFileSync(process.execPath, ["--check", path.join(ROOT, rel)], { stdio: "pipe" });
        }
    });

    await runTest("manifest.json is valid MV3 and every referenced file exists", () => {
        const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, "manifest.json"), "utf8"));
        assert.strictEqual(manifest.manifest_version, 3);
        assert.ok(manifest.permissions.includes("storage"));
        assert.ok(manifest.permissions.includes("activeTab"));
        assert.ok(manifest.host_permissions.includes("https://api.groq.com/*"));
        assert.ok(fs.existsSync(path.join(ROOT, manifest.background.service_worker)));
        assert.ok(fs.existsSync(path.join(ROOT, manifest.options_page)));
        for (const cs of manifest.content_scripts) {
            for (const jsPath of cs.js) {
                assert.ok(fs.existsSync(path.join(ROOT, jsPath)), `Missing ${jsPath}`);
            }
        }
        for (const war of manifest.web_accessible_resources) {
            for (const resPath of war.resources) {
                assert.ok(fs.existsSync(path.join(ROOT, resPath)), `Missing ${resPath}`);
            }
        }
    });

    await runTest("No hardcoded API keys exist in source files", () => {
        for (const rel of ["src/background.js", "src/content.js", "src/options.js", "src/options.html"]) {
            const text = fs.readFileSync(path.join(ROOT, rel), "utf8");
            assert.ok(!text.includes("YourGroqAPIKey"), `Placeholder key found in ${rel}`);
            assert.ok(!/gsk_[A-Za-z0-9]{20,}/.test(text), `Possible real key found in ${rel}`);
        }
    });

    await runTest("Missing API key returns MISSING_API_KEY error", async () => {
        const { ctx } = loadBackground({ localStore: { groqApiKey: "" } });
        const res = await ctx.handleGoal({ userQuery: "Click login", domSnapshot: { elements: [] } });
        assert.strictEqual(res.error, true);
        assert.strictEqual(res.code, "MISSING_API_KEY");
    });

    await runTest("Groq 401 returns INVALID_API_KEY error", async () => {
        const { ctx } = loadBackground({
            fetch: async () => ({ ok: false, status: 401, statusText: "Unauthorized", text: async () => "invalid_api_key" })
        });
        const res = await ctx.handleGoal({ userQuery: "Click login", domSnapshot: { elements: [] } });
        assert.strictEqual(res.error, true);
        assert.strictEqual(res.code, "INVALID_API_KEY");
    });

    await runTest("Model-aware response_format selection (json_schema vs json_object)", () => {
        const { ctx } = loadBackground();
        assert.strictEqual(ctx.getResponseFormatForModel("llama-3.1-8b-instant").type, "json_object");
        const gptOss = ctx.getResponseFormatForModel("openai/gpt-oss-120b");
        assert.strictEqual(gptOss.type, "json_schema");
        assert.strictEqual(gptOss.json_schema.strict, true);
        const llama4 = ctx.getResponseFormatForModel("meta-llama/llama-4-scout-17b-16e-instruct");
        assert.strictEqual(llama4.type, "json_schema");
        assert.strictEqual(llama4.json_schema.strict, false);
    });

    await runTest("validatePlanResponse enforces allowed actions, snapshot target_id, and max 10 steps", () => {
        const { ctx } = loadBackground();
        const snap = [{ id: "btn1" }, { id: "inp1" }];
        assert.strictEqual(ctx.validatePlanResponse(null, snap).error, true);
        const mixed = ctx.validatePlanResponse({
            roadmap: [
                { action: "click", target_id: "btn1", target_hint: "Submit", reasoning: "ok" },
                { action: "eval", target_id: "btn1", target_hint: "Bad", reasoning: "drop" },
                { action: "click", target_id: "unknown", target_hint: "Hallucinated", reasoning: "drop" },
                { action: "type", target_id: null, target_hint: "Null id type", reasoning: "drop" },
                { action: "info", target_id: null, target_hint: "Summary", reasoning: "ok" }
            ],
            guidance_text: "Ready"
        }, snap);
        assert.strictEqual(mixed.roadmap.length, 2);
        assert.strictEqual(mixed.roadmap[0].step_id, 1);
        assert.strictEqual(mixed.roadmap[1].step_id, 2);

        const oversized = Array.from({ length: 15 }, (_, i) => ({
            action: "click", target_id: "btn1", target_hint: `Step ${i}`, reasoning: "r"
        }));
        const capped = ctx.validatePlanResponse({ roadmap: oversized, guidance_text: "ok" }, snap);
        assert.strictEqual(capped.roadmap.length, 10);
    });

    await runTest("Session state survives service-worker restart via GET_STATE and UPDATE_STEP", async () => {
        const sharedSession = {};
        const sharedLocal = { groqApiKey: "key", groqModel: "llama-3.1-8b-instant" };
        const bg1 = loadBackground({
            sessionStore: sharedSession,
            localStore: sharedLocal,
            fetch: async () => ({
                ok: true,
                json: async () => ({
                    choices: [{
                        message: {
                            content: JSON.stringify({
                                roadmap: [
                                    { step_id: 1, action: "click", target_id: "b1", target_hint: "Start", value: null, reasoning: "go" },
                                    { step_id: 2, action: "click", target_id: "b2", target_hint: "Next", value: null, reasoning: "next" }
                                ],
                                guidance_text: "Click Start then Next",
                                clarification_needed: false
                            })
                        }
                    }]
                })
            })
        });
        await bg1.dispatchMessage({
            type: "ANALYZE_REQUEST",
            payload: { userQuery: "Start flow", domSnapshot: { elements: [{ id: "b1" }, { id: "b2" }] } }
        });
        await bg1.dispatchMessage({ type: "UPDATE_STEP", payload: 1 });

        // Simulate fresh service worker startup reading same session storage
        const bg2 = loadBackground({ sessionStore: sharedSession, localStore: sharedLocal });
        const restored = await bg2.dispatchMessage({ type: "GET_STATE" });
        assert.strictEqual(restored.isActive, true);
        assert.strictEqual(restored.goal, "Start flow");
        assert.strictEqual(restored.currentStep, 1);
        assert.strictEqual(restored.roadmap.length, 2);
    });

    await runTest("options.js saves, defaults model, and clears API key in chrome.storage.local", () => {
        const optCode = fs.readFileSync(path.join(ROOT, "src", "options.js"), "utf8");
        const localStore = {};
        const elements = {
            "options-form": { listeners: {}, addEventListener(t, fn) { this.listeners[t] = fn; } },
            "groq-api-key": { value: "", type: "password" },
            "groq-model": { value: "" },
            "toggle-key-visibility": { textContent: "Show", addEventListener(t, fn) { this[t] = fn; } },
            "clear-key-btn": { addEventListener(t, fn) { this[t] = fn; } },
            "status-message": { textContent: "", className: "" }
        };
        let domReadyCb = null;
        const optCtx = {
            document: {
                addEventListener: (t, fn) => { if (t === "DOMContentLoaded") domReadyCb = fn; },
                getElementById: (id) => elements[id]
            },
            chrome: {
                runtime: { lastError: null },
                storage: {
                    local: {
                        get: (_keys, cb) => cb({ ...localStore }),
                        set: (items, cb) => { Object.assign(localStore, items); cb && cb(); },
                        remove: (key, cb) => { delete localStore[key]; cb && cb(); }
                    }
                }
            }
        };
        vm.runInNewContext(optCode, optCtx);
        domReadyCb();
        assert.strictEqual(elements["groq-model"].value, "llama-3.1-8b-instant");
        elements["groq-api-key"].value = "  test_local_key  ";
        elements["groq-model"].value = "";
        elements["options-form"].listeners.submit({ preventDefault: () => {} });
        assert.strictEqual(localStore.groqApiKey, "test_local_key");
        assert.strictEqual(localStore.groqModel, "llama-3.1-8b-instant");
        elements["clear-key-btn"].click();
        assert.strictEqual(localStore.groqApiKey, undefined);
    });

    await runTest("escapeHtml and addMessage protect against XSS in user/page strings", () => {
        const { ctx } = loadContentContext();
        const proto = ctx.__AgentSidebar.prototype;
        assert.strictEqual(proto.escapeHtml("<img src=x onerror=alert(1)>"), "&lt;img src=x onerror=alert(1)&gt;");

        let lastBubble = null;
        ctx.document.createElement = () => ({
            className: "",
            _tc: "",
            set innerHTML(_) { throw new Error("Plain user message must not use innerHTML"); },
            set textContent(v) { this._tc = v; },
            get textContent() { return this._tc; }
        });
        const inst = Object.create(proto);
        inst.mode = "steps";
        inst.getActiveModeChat = () => ({ appendChild: (b) => { lastBubble = b; }, scrollTop: 0, scrollHeight: 0 });
        inst.addMessage("user", "<img src=x onerror=alert(1)>");
        assert.strictEqual(lastBubble.textContent, "<img src=x onerror=alert(1)>");
    });

    await runTest("validateForm leaves unrelated forms untouched", () => {
        const { ctx } = loadContentContext();
        const inst = Object.create(ctx.__AgentSidebar.prototype);
        inst.currentRoadmap = null;
        let prevented = false;
        inst.validateForm(
            { querySelectorAll: () => [{ value: "", type: "text" }] },
            { preventDefault: () => { prevented = true; } }
        );
        assert.strictEqual(prevented, false);
    });

    await runTest("detectLoginRequired and detectPermissionIssues ignore loose body.innerText", () => {
        const { ctx } = loadContentContext({
            body: { innerText: "admin locked disabled login required access denied" }
        });
        const inst = Object.create(ctx.__AgentSidebar.prototype);
        assert.strictEqual(inst.detectLoginRequired(), false);
        assert.strictEqual(inst.detectPermissionIssues(), null);
    });

    await runTest("getCleanSnapshot prioritizes in-viewport elements and caps at 80", () => {
        const makeEl = (i, inVp) => {
            const attrs = { "data-agent-id": `el${i}` };
            return {
                tagName: "BUTTON",
                type: "button",
                disabled: false,
                required: false,
                checked: false,
                readOnly: false,
                innerText: `Button ${i}`,
                closest: () => null,
                querySelector: () => null,
                getBoundingClientRect: () => ({ width: 60, height: 24, top: inVp ? 40 : 1200, bottom: inVp ? 64 : 1224, left: 10, right: 70 }),
                getAttribute: (k) => attrs[k] || null,
                setAttribute: (k, v) => { attrs[k] = v; }
            };
        };
        const fakeEls = Array.from({ length: 100 }, (_, i) => makeEl(i, i >= 75));
        const { ctx } = loadContentContext({
            title: "Catalog",
            querySelector: (sel) => sel === "h1" ? { innerText: "Products" } : null,
            querySelectorAll: () => fakeEls
        });
        const snap = ctx.__getCleanSnapshot();
        assert.strictEqual(snap.elements.length, 80);
        assert.ok(snap.context.includes('Title: "Catalog"'));
        assert.ok(snap.elements.slice(0, 25).every(e => e.inViewport === true));
        assert.ok(snap.elements.slice(25).every(e => e.inViewport === false));
    });

    await runTest("Auto mode sets native input/select values, blocks passwords, and enforces 3-replan cap", () => {
        const fired = [];
        let fakeInput;
        let fakeSelect;
        let fakePassword;

        const { ctx, sentMessages, FakeHTMLInputElement, FakeHTMLSelectElement } = loadContentContext({
            querySelector: (sel) => {
                if (sel.includes("inp1")) return fakeInput;
                if (sel.includes("pw1")) return fakePassword;
                return null;
            },
            querySelectorAll: () => [fakeInput, fakePassword]
        });

        const box = () => ({ width: 80, height: 24, top: 20, bottom: 44, left: 10, right: 90 });
        fakeInput = Object.create(FakeHTMLInputElement.prototype);
        fakeInput.tagName = "INPUT"; fakeInput.type = "search"; fakeInput.id = "search"; fakeInput.name = "query";
        fakeInput.offsetParent = {}; fakeInput.closest = () => null; fakeInput.querySelector = () => null;
        fakeInput.getBoundingClientRect = box;
        fakeInput.getAttribute = (k) => k === "placeholder" ? "Search products" : (k === "data-agent-id" ? "inp1" : null);
        fakeInput.focus = () => fired.push("focus");
        fakeInput.dispatchEvent = (ev) => fired.push(ev.type);
        Object.defineProperty(fakeInput, "value", {
            set() { throw new Error("Must use native prototype setter"); },
            get() { return this._nativeVal || ""; }
        });

        fakePassword = Object.create(FakeHTMLInputElement.prototype);
        fakePassword.tagName = "INPUT"; fakePassword.type = "password"; fakePassword.offsetParent = {};
        fakePassword.closest = () => null; fakePassword.querySelector = () => null;
        fakePassword.getBoundingClientRect = box;
        fakePassword.getAttribute = (k) => k === "data-agent-id" ? "pw1" : null;

        fakeSelect = Object.create(FakeHTMLSelectElement.prototype);
        fakeSelect.tagName = "SELECT";
        fakeSelect.options = [{ value: "all", text: "All" }, { value: "laptops", text: "Laptops" }];
        fakeSelect.dispatchEvent = (ev) => fired.push(`select:${ev.type}`);

        const inst = Object.create(ctx.__AgentSidebar.prototype);
        inst.mode = "auto";
        inst.host = null;
        inst.autoModeSensitiveFields = ["password", "otp", "captcha", "cvv", "credit-card", "card-number", "ssn", "pin"];
        inst.autoModeBlockedActions = ["submit", "delete", "remove", "cancel", "revoke", "logout", "signout"];
        inst.replanCount = 0;
        inst.maxReplansPerGoal = 3;
        inst.completedStepHistory = [];
        inst.isReplanning = false;
        inst.currentGoal = "Search laptops";
        const msgs = [];
        inst.addMessage = (_r, t) => msgs.push(t);
        inst.clearHighlight = () => {};
        inst.setStatus = () => {};

        const targetRes = inst.resolveAutoActionTarget({ action: "type", target: "Search", originalStep: { target_id: "inp1" } });
        assert.strictEqual(targetRes.element, fakeInput);

        const typeOutcome = inst.performAutoElementAction(fakeInput, { action: "type", target: "Search", value: "laptops" });
        assert.strictEqual(typeOutcome.executed, true);
        assert.strictEqual(fakeInput._nativeVal, "laptops");
        assert.deepStrictEqual(fired, ["focus", "input", "change"]);

        const selOutcome = inst.performAutoElementAction(fakeSelect, { action: "select", target: "Category", value: "Laptops" });
        assert.strictEqual(selOutcome.executed, true);
        assert.strictEqual(fakeSelect._nativeSelectVal, "laptops");

        const pwRes = inst.resolveAutoActionTarget({ action: "type", target: "Password", originalStep: { target_id: "pw1" } });
        assert.strictEqual(pwRes.blocked, true);
        assert.strictEqual(pwRes.element, null);

        assert.strictEqual(inst.triggerReplan({ reason: "r1" }), true); inst.isReplanning = false;
        assert.strictEqual(inst.triggerReplan({ reason: "r2" }), true); inst.isReplanning = false;
        assert.strictEqual(inst.triggerReplan({ reason: "r3" }), true); inst.isReplanning = false;
        assert.strictEqual(inst.triggerReplan({ reason: "r4" }), false);
        assert.strictEqual(sentMessages.length, 3);
        assert.ok(msgs.some(m => m.includes("maximum of 3 re-plans")));
    });

    console.log(`\nSummary: ${passed} passed, ${failed} failed.`);
    if (failed > 0) process.exit(1);
})();
