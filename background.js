// --- CONFIGURATION ---
const DEFAULT_GROQ_MODEL = "llama-3.1-8b-instant";
const GROQ_API_URL = "https://api.groq.com/openai/v1/chat/completions";
const ALLOWED_ACTIONS = new Set(["click", "type", "select", "scroll", "focus", "navigate", "info"]);
const ACTIONS_ALLOWING_NULL_TARGET = new Set(["scroll", "navigate", "info"]);
const MAX_ROADMAP_STEPS = 10;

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
    const { userQuery, domSnapshot, isRecovery } = payload;

    const { apiKey, model } = await getGroqConfig();
    if (!apiKey) {
        return {
            error: true,
            code: "MISSING_API_KEY",
            message: "Add your API key in the extension options."
        };
    }

    // --- 1. Predictive Engine (Heuristic Layer) ---
    // If query is empty/generic, check for domain shortcuts
    let quickActions = [];
    const url = domSnapshot && domSnapshot.length > 0 ? "current_page" : "";
    // Ideally snapshot should include URL, but we'll use heuristics on the content if needed
    // For now, let's assume we rely on the LLM to deduce context or add URL to snapshot in content.js later.
    // We will inject common patterns into the prompt context.

    // --- 2. Smart Guidance Prompt ---
    const systemPrompt = `
You are a helpful browser assistant that guides users step-by-step to complete tasks on websites.

### YOUR JOB:
1. Understand what the user wants to accomplish.
2. Analyze the DOM SNAPSHOT - each element has a unique "id" field.
3. Create steps that reference SPECIFIC elements from the snapshot.
4. For EACH step, include the element's "id" so we can highlight it.

### OUTPUT FORMAT (JSON):
{
  "roadmap": [
    {
      "step_id": 1,
      "action": "click" | "type" | "select" | "scroll" | "focus" | "navigate" | "info",
      "target_id": "THE EXACT 'id' VALUE FROM THE SNAPSHOT",
      "target_hint": "Human-readable description (e.g., 'the First Name input field')",
      "reasoning": "Brief explanation of why this step is needed"
    }
  ],
  "guidance_text": "Friendly message explaining the plan to the user",
  "page_description": {
    "overview": "1-2 sentences describing the purpose of the page",
    "main_sections": ["Section 1: description", "Section 2: description"],
    "interactive_elements": ["Button/control 1", "Button/control 2"],
    "forms_available": ["Form 1: purpose", "Form 2: purpose"]
  },
  "clarification_needed": false
}

### PAGE DESCRIPTION RULES:
When describing a page, ALWAYS use this structure:
- Page Overview: 1-2 sentences about the page purpose
- Main Sections: Numbered list of major areas
- Interactive Elements: Bulleted list of buttons, controls
- Forms Available: Bulleted list of forms with purpose

NEVER include:
- Element IDs or technical identifiers
- Raw HTML or code
- DOM, CSS, or technical terms
- Developer jargon

ALWAYS use:
- Plain, user-friendly language
- "appears to be" or "likely" for uncertain information
- Clear, helpful descriptions

### CRITICAL RULES:
- target_id MUST match an "id" from the DOM snapshot exactly
- If you can't find a matching element, set target_id to null
- Be specific in target_hint (describe by text, position, or appearance)
- Maximum 10 steps per roadmap
`;

    const userMessage = `
--- CONTEXT ---
User Goal: "${userQuery || "What can I do here?"}"
Status: ${isRecovery ? "⚠️ RECOVERY MODE (Previous step failed)" : "Standard Mode"}

--- DOM SNAPSHOT (Interactive Elements) ---
${JSON.stringify(domSnapshot).substring(0, 10000)} 
// Truncated to safe token limit
`;

    // --- 3. Call LLM ---
    try {
        const response = await fetch(GROQ_API_URL, {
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
                temperature: 0.2, // Low temp for precision
                max_tokens: 1024,
                response_format: { type: "json_object" } // Force JSON mode if supported or rely on prompt
            })
        });

        if (!response.ok) {
            const errorBody = await response.text();
            console.error('Groq API Error Response:', errorBody);
            throw new Error(`Groq API Error: ${response.status} - ${response.statusText || 'Request failed'} - ${errorBody.substring(0, 200)}`);
        }

        const data = await response.json();
        let content = data.choices[0].message.content;

        // Sanitize Markdown if present
        content = content.replace(/```json/g, '').replace(/```/g, '').trim();

        const rawPlan = JSON.parse(content);
        const plan = validatePlanResponse(rawPlan, domSnapshot);
        if (plan.error) {
            return plan;
        }

        // --- 4. Save State (via Session Storage) ---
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
            message: "I encountered a cognitive error. Please try again.",
            debug: error.message
        };
    }
}

function validatePlanResponse(rawPlan, domSnapshot) {
    if (!rawPlan || typeof rawPlan !== 'object' || Array.isArray(rawPlan)) {
        return {
            error: true,
            message: "Model returned an invalid response structure. Please try again."
        };
    }

    const validSnapshotIds = new Set(
        Array.isArray(domSnapshot)
            ? domSnapshot
                .map(el => (el && typeof el.id === 'string' ? el.id.trim() : ''))
                .filter(Boolean)
            : []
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

        validSteps.push({
            step_id: validSteps.length + 1,
            action,
            target_id: targetId,
            target_hint: targetHint,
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
