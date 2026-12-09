// --- CONFIGURATION ---
const DEFAULT_GROQ_MODEL = "llama-3.1-8b-instant";
const GROQ_API_URL = "https://api.groq.com/openai/v1/chat/completions";
const GROQ_MAX_TOKENS = 2048;
const ALLOWED_ACTIONS = new Set(["click", "type", "select", "scroll", "focus", "navigate", "info"]);
const ACTIONS_ALLOWING_NULL_TARGET = new Set(["scroll", "navigate", "info"]);
const MAX_ROADMAP_STEPS = 10;

// Groq Structured Outputs support per Groq docs:
// - strict json_schema (constrained decoding): openai/gpt-oss-20b, openai/gpt-oss-120b
// - best-effort json_schema (strict: false): Llama 4 Scout/Maverick, Kimi K2
// - all other models (e.g. llama-3.1-8b-instant): fall back to json_object + validatePlanResponse
const STRICT_JSON_SCHEMA_MODELS = new Set([
    "openai/gpt-oss-20b",
    "openai/gpt-oss-120b",
    "openai/gpt-oss-safeguard-20b"
]);

const BEST_EFFORT_JSON_SCHEMA_MODELS = new Set([
    "meta-llama/llama-4-scout-17b-16e-instruct",
    "meta-llama/llama-4-maverick-17b-128e-instruct",
    "moonshotai/kimi-k2-instruct",
    "moonshotai/kimi-k2-instruct-0905"
]);

const PLAN_JSON_SCHEMA = {
    name: "navigation_plan",
    schema: {
        type: "object",
        additionalProperties: false,
        required: ["roadmap", "guidance_text", "clarification_needed"],
        properties: {
            roadmap: {
                type: "array",
                items: {
                    type: "object",
                    additionalProperties: false,
                    required: ["step_id", "action", "target_id", "target_hint", "value", "reasoning"],
                    properties: {
                        step_id: { type: "integer" },
                        action: {
                            type: "string",
                            enum: ["click", "type", "select", "scroll", "focus", "navigate", "info"]
                        },
                        target_id: { type: ["string", "null"] },
                        target_hint: { type: "string" },
                        value: { type: ["string", "null"] },
                        reasoning: { type: "string" }
                    }
                }
            },
            guidance_text: { type: "string" },
            clarification_needed: { type: "boolean" }
        }
    }
};

function getResponseFormatForModel(model) {
    const normalized = (model || "").trim().toLowerCase();
    if (STRICT_JSON_SCHEMA_MODELS.has(normalized)) {
        return {
            type: "json_schema",
            json_schema: { ...PLAN_JSON_SCHEMA, strict: true }
        };
    }
    if (BEST_EFFORT_JSON_SCHEMA_MODELS.has(normalized)) {
        return {
            type: "json_schema",
            json_schema: { ...PLAN_JSON_SCHEMA, strict: false }
        };
    }
    return { type: "json_object" };
}

async function getGroqConfig() {
    if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.local) {
        const result = await chrome.storage.local.get(['groqApiKey', 'groqModel']);
        const apiKey = typeof result.groqApiKey === 'string' ? result.groqApiKey.trim() : '';
        const model = typeof result.groqModel === 'string' && result.groqModel.trim()
            ? result.groqModel.trim()
            : DEFAULT_GROQ_MODEL;
        return { apiKey, model };
    }
    return { apiKey: '', model: DEFAULT_GROQ_MODEL };
}

// --- VOLATILE STATE STORAGE (Session Storage for MV3 Service Worker) ---
const Storage = {
    async get(keys) {
        if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.session) {
            return await chrome.storage.session.get(keys);
        }
        throw new Error("chrome.storage.session is unavailable.");
    },
    async set(items) {
        if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.session) {
            await chrome.storage.session.set(items);
            return;
        }
        throw new Error("chrome.storage.session is unavailable.");
    }
};

// --- TASK STORAGE (Persistent Multi-Step Memory) ---
const TASK_STORAGE_KEY = 'agentic_saved_tasks';
const TASK_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000; // 30 days

const TaskStorage = {
    // Save task state for an origin
    async saveTaskState(origin, taskId, state) {
        const allTasks = await this.getAllTasks();

        if (!allTasks[origin]) {
            allTasks[origin] = {};
        }

        allTasks[origin][taskId] = {
            ...state,
            savedAt: Date.now(),
            lastUpdated: Date.now()
        };

        await this.setAllTasks(allTasks);
        return { success: true, taskId };
    },

    // Get a specific task
    async getTaskState(origin, taskId) {
        const allTasks = await this.getAllTasks();
        return allTasks[origin]?.[taskId] || null;
    },

    // List all active tasks for an origin
    async listActiveTasks(origin) {
        const allTasks = await this.getAllTasks();
        const originTasks = allTasks[origin] || {};

        return Object.entries(originTasks).map(([id, task]) => ({
            id,
            goal: task.goal,
            currentStep: task.currentStep,
            totalSteps: task.roadmap?.length || 0,
            savedAt: task.savedAt
        }));
    },

    // Delete a specific task
    async deleteTask(origin, taskId) {
        const allTasks = await this.getAllTasks();
        if (allTasks[origin]?.[taskId]) {
            delete allTasks[origin][taskId];
            await this.setAllTasks(allTasks);
            return { success: true };
        }
        return { success: false, message: 'Task not found' };
    },

    // Prune tasks older than 30 days
    async pruneOldTasks() {
        const allTasks = await this.getAllTasks();
        const now = Date.now();
        let pruned = 0;

        for (const origin in allTasks) {
            for (const taskId in allTasks[origin]) {
                if (now - allTasks[origin][taskId].savedAt > TASK_MAX_AGE_MS) {
                    delete allTasks[origin][taskId];
                    pruned++;
                }
            }
            // Clean up empty origins
            if (Object.keys(allTasks[origin]).length === 0) {
                delete allTasks[origin];
            }
        }

        if (pruned > 0) {
            await this.setAllTasks(allTasks);
        }
        return { pruned };
    },

    // Internal helpers
    async getAllTasks() {
        if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.local) {
            const result = await chrome.storage.local.get([TASK_STORAGE_KEY]);
            return result[TASK_STORAGE_KEY] || {};
        }
        throw new Error("chrome.storage.local is unavailable.");
    },

    async setAllTasks(tasks) {
        if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.local) {
            await chrome.storage.local.set({ [TASK_STORAGE_KEY]: tasks });
            return;
        }
        throw new Error("chrome.storage.local is unavailable.");
    }
};
// --- ORCHESTRATOR & STATE MACHINE ---

// Initialize State
chrome.runtime.onInstalled.addListener(() => {
    Storage.set({ agentState: null }).catch((error) => {
        console.warn("Failed to initialize session state:", error);
    });
});

chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
    (async () => {
        try {
            // Ensure any storage operation never throws
            // (Storage.set already catches its own errors)

            if (request.type === "ANALYZE_REQUEST") {
                const result = await handleGoal(request.payload);
                sendResponse(result);
            } else if (request.type === "GET_STATE") {
                const result = await Storage.get(['agentState']);
                sendResponse(result.agentState);
            } else if (request.type === "UPDATE_STEP") {
                await updateStep(request.payload);
                sendResponse({ success: true });
            } else if (request.type === "RESET_TASK") {
                await Storage.set({ agentState: null });
                sendResponse({ success: true });
            }
            // --- TASK PERSISTENCE HANDLERS ---
            else if (request.type === "SAVE_TASK") {
                const { origin, taskId, state } = request.payload;
                const result = await TaskStorage.saveTaskState(origin, taskId, state);
                sendResponse(result);
            } else if (request.type === "GET_SAVED_TASK") {
                const { origin, taskId } = request.payload;
                const result = await TaskStorage.getTaskState(origin, taskId);
                sendResponse(result);
            } else if (request.type === "LIST_SAVED_TASKS") {
                const { origin } = request.payload;
                const result = await TaskStorage.listActiveTasks(origin);
                sendResponse(result);
            } else if (request.type === "DELETE_SAVED_TASK") {
                const { origin, taskId } = request.payload;
                const result = await TaskStorage.deleteTask(origin, taskId);
                sendResponse(result);
            } else if (request.type === "PRUNE_OLD_TASKS") {
                const result = await TaskStorage.pruneOldTasks();
                sendResponse(result);
            } else if (request.type === "OPEN_OPTIONS") {
                await new Promise((resolve) => {
                    chrome.runtime.openOptionsPage(() => {
                        if (chrome.runtime.lastError) {
                            sendResponse({ error: true, message: chrome.runtime.lastError.message });
                        } else {
                            sendResponse({ success: true });
                        }
                        resolve();
                    });
                });
            } else {
                // Unknown request – still reply to avoid channel closure
                sendResponse({ error: true, message: "Unsupported request type." });
            }
        } catch (error) {
            console.error("Background Message Handler Error:", error);
            // Always reply, even on unexpected failures
            sendResponse({ error: true, message: error.message || "Unknown background error" });
        }
    })();
    // Must return true to keep the channel open for async reply
    return true;
});

async function handleGoal(payload) {
    const { userQuery, domSnapshot, isRecovery, replanContext } = payload;

    const { apiKey, model } = await getGroqConfig();
    if (!apiKey) {
        return {
            error: true,
            code: "MISSING_API_KEY",
            message: "Add your API key in the extension options."
        };
    }

    const snapshotElements = Array.isArray(domSnapshot)
        ? domSnapshot
        : (Array.isArray(domSnapshot?.elements) ? domSnapshot.elements : []);
    const pageContext = typeof domSnapshot?.context === 'string' ? domSnapshot.context : '';

    // --- 1. Concise System Prompt ---
    const systemPrompt = `You are a browser navigation assistant. Given a user goal, page context, and compact interactive DOM elements (each with an "id"), return ONLY valid JSON with this exact shape:
{
  "roadmap": [
    {
      "step_id": 1,
      "action": "click" | "type" | "select" | "scroll" | "focus" | "navigate" | "info",
      "target_id": "<exact element id from snapshot, or null only for scroll/navigate/info>",
      "target_hint": "<clear human-readable description of the element>",
      "value": "<text to type or option to select, or null if not applicable>",
      "reasoning": "<short reason for this step>"
    }
  ],
  "guidance_text": "<brief friendly summary for the user>",
  "clarification_needed": false
}
Rules:
- Use only exact "id" values from the snapshot; never invent IDs.
- Maximum 10 steps per roadmap, ordered sequentially.
- For "type" or "select", provide "value" when the user specified input text or an option; otherwise set "value": null.
- Set "clarification_needed": true and "roadmap": [] only if the request is ambiguous or cannot be mapped to this page.`;

    const replanLines = [];
    if (replanContext && typeof replanContext === 'object') {
        replanLines.push(`Mode: Re-plan attempt ${replanContext.attempt || 1} — plan ONLY the remaining steps needed from the current DOM.`);
        if (Array.isArray(replanContext.completedSteps) && replanContext.completedSteps.length > 0) {
            replanLines.push(`Completed so far: ${replanContext.completedSteps.join(' -> ')}`);
        }
        if (replanContext.reason) {
            replanLines.push(`Trigger: ${replanContext.reason}`);
        }
    } else {
        replanLines.push(`Mode: ${isRecovery ? "Recovery (previous step failed)" : "Standard"}`);
    }

    const userMessage = [
        `User Goal: "${userQuery || "What can I do here?"}"`,
        ...replanLines,
        pageContext ? `Page: ${pageContext}` : "",
        `Elements (${snapshotElements.length}): ${JSON.stringify(snapshotElements)}`
    ].filter(Boolean).join("\n");

    // --- 2. Call LLM (non-streaming structured output with model-aware format) ---
    try {
        const callGroq = async (responseFormat) => fetch(GROQ_API_URL, {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                "Authorization": `Bearer ${apiKey}`
            },
            body: JSON.stringify({
                model,
                messages: [
                    { role: "system", content: systemPrompt },
                    { role: "user", content: userMessage }
                ],
                temperature: 0.2,
                max_tokens: GROQ_MAX_TOKENS,
                stream: false,
                response_format: responseFormat
            })
        });

        const preferredFormat = getResponseFormatForModel(model);
        let response = await callGroq(preferredFormat);

        if (!response.ok && response.status === 400 && preferredFormat.type === "json_schema") {
            const errorBody = await response.text();
            if (/response_format|json_schema|structured/i.test(errorBody)) {
                console.warn(`Model "${model}" rejected json_schema; falling back to json_object.`);
                response = await callGroq({ type: "json_object" });
            } else {
                console.error('Groq API Error Response:', errorBody);
                return classifyGroqHttpError(response.status, response.statusText, errorBody, model);
            }
        }

        if (!response.ok) {
            const errorBody = await response.text();
            console.error('Groq API Error Response:', errorBody);
            return classifyGroqHttpError(response.status, response.statusText, errorBody, model);
        }

        const data = await response.json();
        let content = data.choices?.[0]?.message?.content || '';

        // Sanitize Markdown if present
        content = content.replace(/```json/g, '').replace(/```/g, '').trim();

        let rawPlan;
        try {
            rawPlan = JSON.parse(content);
        } catch (parseError) {
            return {
                error: true,
                code: "INVALID_MODEL_JSON",
                message: "The model returned malformed JSON. Try rephrasing your request or switching models in extension options.",
                debug: parseError.message
            };
        }

        const plan = validatePlanResponse(rawPlan, snapshotElements);
        if (plan.error) {
            return plan;
        }

        // --- 3. Save State (via Session Storage) ---
        const newState = {
            isActive: !plan.clarification_needed && plan.roadmap.length > 0,
            goal: userQuery,
            roadmap: plan.roadmap,
            currentStep: 0,
            lastUpdated: Date.now()
        };
        await Storage.set({ agentState: newState });

        return plan;

    } catch (error) {
        console.error("Cortex Failure:", error);
        return {
            error: true,
            code: "NETWORK_OR_RUNTIME_ERROR",
            message: "Unable to reach Groq API. Check your internet connection and extension settings, then try again.",
            debug: error.message
        };
    }
}

function classifyGroqHttpError(status, statusText, errorBody, model) {
    const snippet = String(errorBody || '').substring(0, 200);
    if (status === 401 || status === 403) {
        return {
            error: true,
            code: "INVALID_API_KEY",
            message: "Groq rejected your API key. Add or update your API key in the extension options.",
            debug: `${status} ${statusText}: ${snippet}`
        };
    }
    if (status === 429) {
        return {
            error: true,
            code: "RATE_LIMITED",
            message: "Groq rate limit reached. Wait a few seconds and try again.",
            debug: `${status} ${statusText}: ${snippet}`
        };
    }
    if (status === 404 || /model/i.test(snippet)) {
        return {
            error: true,
            code: "MODEL_ERROR",
            message: `Groq could not run model "${model}". Check the model name in extension options.`,
            debug: `${status} ${statusText}: ${snippet}`
        };
    }
    return {
        error: true,
        code: "PROVIDER_HTTP_ERROR",
        message: `Groq API returned HTTP ${status}. Please try again.`,
        debug: `${status} ${statusText}: ${snippet}`
    };
}

function validatePlanResponse(rawPlan, domSnapshot) {
    if (!rawPlan || typeof rawPlan !== 'object' || Array.isArray(rawPlan)) {
        return {
            error: true,
            message: "Model returned an invalid response structure. Please try again."
        };
    }

    const snapshotElements = Array.isArray(domSnapshot)
        ? domSnapshot
        : (Array.isArray(domSnapshot?.elements) ? domSnapshot.elements : []);

    const validSnapshotIds = new Set(
        snapshotElements
            .map(el => (el && typeof el.id === 'string' ? el.id.trim() : ''))
            .filter(Boolean)
    );

    const clarificationNeeded = Boolean(rawPlan.clarification_needed);
    const guidanceText = typeof rawPlan.guidance_text === 'string' ? rawPlan.guidance_text.trim() : '';

    if (!Array.isArray(rawPlan.roadmap) && !clarificationNeeded && !guidanceText) {
        return {
            error: true,
            message: "Model response was missing required plan fields. Please try again."
        };
    }

    const sanitizeStringList = (list) => Array.isArray(list)
        ? list.filter(item => typeof item === 'string' && item.trim()).map(item => item.trim())
        : [];

    let pageDescription = null;
    if (rawPlan.page_description && typeof rawPlan.page_description === 'object' && !Array.isArray(rawPlan.page_description)) {
        pageDescription = {
            overview: typeof rawPlan.page_description.overview === 'string' ? rawPlan.page_description.overview.trim() : '',
            main_sections: sanitizeStringList(rawPlan.page_description.main_sections),
            interactive_elements: sanitizeStringList(rawPlan.page_description.interactive_elements),
            forms_available: sanitizeStringList(rawPlan.page_description.forms_available)
        };
    }

    const rawRoadmap = Array.isArray(rawPlan.roadmap) ? rawPlan.roadmap : [];
    const warnings = [];
    const validSteps = [];

    for (let i = 0; i < rawRoadmap.length; i++) {
        if (validSteps.length >= MAX_ROADMAP_STEPS) {
            warnings.push(`Truncated roadmap to maximum ${MAX_ROADMAP_STEPS} steps.`);
            break;
        }

        const step = rawRoadmap[i];
        if (!step || typeof step !== 'object' || Array.isArray(step)) {
            warnings.push(`Dropped step ${i + 1}: step must be an object.`);
            continue;
        }

        const action = typeof step.action === 'string' ? step.action.trim().toLowerCase() : '';
        if (!ALLOWED_ACTIONS.has(action)) {
            warnings.push(`Dropped step ${i + 1}: unsupported action "${String(step.action || '')}".`);
            continue;
        }

        const targetHint = typeof step.target_hint === 'string' ? step.target_hint.trim() : '';
        if (!targetHint) {
            warnings.push(`Dropped step ${i + 1}: missing target_hint.`);
            continue;
        }

        const rawTargetId = step.target_id;
        let targetId = null;
        if (rawTargetId === null || rawTargetId === undefined || rawTargetId === '') {
            if (!ACTIONS_ALLOWING_NULL_TARGET.has(action)) {
                warnings.push(`Dropped step ${i + 1}: missing target_id for "${action}" action.`);
                continue;
            }
        } else if (typeof rawTargetId === 'string' && validSnapshotIds.has(rawTargetId.trim())) {
            targetId = rawTargetId.trim();
        } else {
            warnings.push(`Dropped step ${i + 1}: target_id "${String(rawTargetId)}" not found in DOM snapshot.`);
            continue;
        }

        const reasoning = typeof step.reasoning === 'string' ? step.reasoning.trim() : '';
        const stepValue = typeof step.value === 'string' ? step.value : null;

        validSteps.push({
            step_id: validSteps.length + 1,
            action,
            target_id: targetId,
            target_hint: targetHint,
            value: stepValue,
            reasoning
        });
    }

    if (warnings.length > 0) {
        console.warn("Plan validation warnings:", warnings);
    }

    const allStepsInvalid = rawRoadmap.length > 0 && validSteps.length === 0;
    const effectiveClarification = clarificationNeeded || allStepsInvalid;
    const effectiveGuidance = allStepsInvalid
        ? (guidanceText || "I couldn't match the suggested steps to elements on this page. Please try a more specific request.")
        : guidanceText;

    return {
        roadmap: validSteps,
        guidance_text: effectiveGuidance,
        page_description: pageDescription,
        clarification_needed: effectiveClarification,
        ...(warnings.length > 0 ? { validationWarnings: warnings } : {})
    };
}

async function updateStep(index) {
    const data = await Storage.get(['agentState']);
    if (data.agentState) {
        data.agentState.currentStep = index;
        await Storage.set({ agentState: data.agentState });
    }
    return { success: true };
}
