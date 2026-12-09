/**
 * =============================================================================
 * SECURITY ARCHITECTURE NOTE
 * =============================================================================
 *
 * API keys and model selection are stored locally via the extension options
 * page (chrome.storage.local) and read exclusively by background.js.
 *
 * Safety measures implemented:
 * - No auto form submission
 * - Password fields blocked
 * - User confirmation required for critical/multi-step actions
 * =============================================================================
 */

// --- AGENT INTERFACE V4 (Elite UX) ---

class AgentSidebar {
    constructor() {
        this.host = null;
        this.shadow = null;
        this.sidebar = null;
        this.isTyping = false;
        this.demoMode = false;
        this.messageQueue = [];
        // Mode tracking: 'steps', 'instructions', or 'auto'
        this.mode = 'steps';
        this.currentGoal = '';
        this.instanceId = Math.random().toString(36).substring(2, 8);
        this.buttonCounter = 0;

        // --- ORIGIN TRACKING (for site-specific chat) ---
        this.currentOrigin = window.location.origin;

        // --- SNAPSHOT & MUTATION TRACKING ---
        this.snapshotStale = false;
        this.lastSnapshotUrl = window.location.href;
        this.latestSnapshot = null;
        this._staleDebounceTimer = null;
        this._domObserver = null;

        // --- RE-PLANNING STATE ---
        this.replanCount = 0;
        this.maxReplansPerGoal = 3;
        this.completedStepHistory = [];
        this.isReplanning = false;
        this.planBaselineSignature = null;

        // --- AUTO MODE STATE ---
        this.autoModeEnabled = false;
        this.autoExecutor = {
            isRunning: false,
            isPaused: false,
            currentActionIndex: 0,
            pendingActions: [],
            executedActions: [],
            consentGiven: false,
            stepByStep: false
        };
        this.autoModeConfidenceThreshold = 0.7;
        this.autoModeSensitiveFields = ['password', 'otp', 'captcha', 'cvv', 'credit-card', 'card-number', 'ssn', 'pin'];
        this.autoModeBlockedActions = ['submit', 'delete', 'remove', 'cancel', 'revoke', 'logout', 'signout'];

        this.init();
    }

    init() {
        // 1. Create Shadow Host
        this.host = document.createElement('div');
        this.host.id = 'agent-shadow-host';
        document.body.appendChild(this.host);

        // 2. Attach Shadow Root
        this.shadow = this.host.attachShadow({ mode: 'open' });

        // 3. Inject Styles
        const linkElem = document.createElement('link');
        linkElem.setAttribute('rel', 'stylesheet');
        linkElem.setAttribute('href', chrome.runtime.getURL('src/sidebar.css'));
        this.shadow.appendChild(linkElem);

        // 4. Build Structure
        this.render();

        // 5. Bind Events
        this.bindEvents();
        this.bindHotkeys();

        // 6. Check for origin change and clear old chat if needed
        this.checkOriginAndClearIfNeeded();

        // 7. Check Persistence
        this.restoreState();

        // 8. Start Form Engine
        this.initFormEngine();

        // 9. Observe DOM & URL changes to invalidate stale snapshots
        this.initDomAndUrlObservers();
    }

    isExtensionNode(node) {
        if (!node) return false;
        if (node === this.host) return true;
        if (this.host && typeof this.host.contains === 'function' && this.host.contains(node)) return true;
        const el = node.nodeType === 1 ? node : node.parentElement;
        if (!el) return false;
        if (this.host && this.host.contains(el)) return true;
        if (['agent-highlight-overlay', 'agent-auto-highlight', 'agent-tooltip-el'].includes(el.id)) return true;
        if (el.classList && el.classList.contains('agent-auto-badge')) return true;
        return false;
    }

    markSnapshotStale(reason = 'dom') {
        this.snapshotStale = true;
        this.lastStaleReason = reason;
    }

    takeFreshSnapshot() {
        const snapshot = getCleanSnapshot();
        this.latestSnapshot = snapshot;
        this.snapshotStale = false;
        this.lastSnapshotUrl = window.location.href;
        return snapshot;
    }

    ensureFreshSnapshotBeforeStep() {
        if (this.snapshotStale || window.location.href !== this.lastSnapshotUrl) {
            this.takeFreshSnapshot();
            return true;
        }
        return false;
    }

    initDomAndUrlObservers() {
        const onUrlChange = () => {
            if (window.location.href !== this.lastSnapshotUrl) {
                this.markSnapshotStale('url');
            }
        };

        window.addEventListener('popstate', onUrlChange);
        window.addEventListener('hashchange', onUrlChange);
        window.addEventListener('agent:urlchange', onUrlChange);

        if (typeof history !== 'undefined' && !window.__agentHistoryPatched) {
            window.__agentHistoryPatched = true;
            ['pushState', 'replaceState'].forEach(method => {
                if (typeof history[method] === 'function') {
                    const original = history[method];
                    history[method] = function (...args) {
                        const result = original.apply(this, args);
                        window.dispatchEvent(new Event('agent:urlchange'));
                        return result;
                    };
                }
            });
        }

        if (typeof MutationObserver === 'function' && document.body) {
            this._domObserver = new MutationObserver((mutations) => {
                let relevantChange = false;
                for (const mutation of mutations) {
                    if (mutation.type === 'attributes' && mutation.attributeName === 'data-agent-id') {
                        continue;
                    }
                    if (this.isExtensionNode(mutation.target)) {
                        continue;
                    }
                    if (mutation.type === 'childList') {
                        const changedNodes = [...mutation.addedNodes, ...mutation.removedNodes];
                        if (changedNodes.length > 0 && changedNodes.every(n => this.isExtensionNode(n))) {
                            continue;
                        }
                    }
                    relevantChange = true;
                    break;
                }

                if (relevantChange) {
                    clearTimeout(this._staleDebounceTimer);
                    this._staleDebounceTimer = setTimeout(() => {
                        this.markSnapshotStale('dom');
                    }, 250);
                }
            });

            this._domObserver.observe(document.body, {
                childList: true,
                subtree: true,
                attributes: true,
                attributeFilter: ['disabled', 'hidden', 'aria-hidden', 'aria-expanded', 'aria-disabled', 'class', 'style']
            });
        }
    }

    checkOriginAndClearIfNeeded() {
        // Get stored origin from sessionStorage
        const storedOrigin = sessionStorage.getItem('agent_last_origin');
        const currentOrigin = window.location.origin;

        if (storedOrigin && storedOrigin !== currentOrigin) {
            // Origin changed - clear chat messages
            this.clearChatMessages();
            // Reset roadmap state
            this.currentRoadmap = null;
            this.currentStepIndex = 0;
            this.currentGoal = '';
            this.replanCount = 0;
            this.completedStepHistory = [];
            this.isReplanning = false;
            this.planBaselineSignature = null;
        }

        // Update stored origin
        sessionStorage.setItem('agent_last_origin', currentOrigin);
    }

    clearChatMessages() {
        const chatBodies = this.shadow?.querySelectorAll('.mode-chat') || [];
        chatBodies.forEach(chatBody => {
            const messages = chatBody.querySelectorAll('.chat-bubble');
            const welcomeCount = chatBody.id === 'chat-auto' ? 2 : 1;
            messages.forEach((msg, index) => {
                if (index >= welcomeCount) {
                    msg.remove();
                }
            });
        });
        // Clear stepper if present
        const stepper = this.shadow?.querySelector('.stepper-container');
        if (stepper) stepper.remove();
    }

    render() {
        const container = document.createElement('div');
        container.className = 'sidebar-root collapsed';

        // SVGs
        const logoIcon = `<svg class="logo-icon" viewBox="0 0 24 24"><path d="M12 2a2 2 0 0 1 2 2c0 .74-.4 1.39-1 1.73V11h3.5c2.2 0 4 1.8 4 4v5a2 2 0 0 1-2 2H5.5a2 2 0 0 1-2-2v-5c0-2.2 1.8-4 4-4H11V5.73c-.6-.34-1-.99-1-1.73a2 2 0 0 1 2-2z" fill="currentColor"/></svg>`;
        const closeIcon = `<svg class="icon" viewBox="0 0 24 24"><path d="M18 6L6 18M6 6l12 12" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>`;
        const scanIcon = `<svg class="icon" viewBox="0 0 24 24"><path d="M12 4.5C7 4.5 2.73 7.61 1 12c1.73 4.39 6 7.5 11 7.5s9.27-3.11 11-7.5c-1.73-4.39-6-7.5-11-7.5zM12 17c-2.76 0-5-2.24-5-5s2.24-5 5-5 5 2.24 5 5-2.24 5-5 5zm0-8c-1.66 0-3 1.34-3 3s1.34 3 3 3 3-1.34 3-3-1.34-3-3-3z" fill="currentColor"/></svg>`;
        const sendIcon = `<svg class="icon" viewBox="0 0 24 24"><path d="M2.01 21L23 12 2.01 3 2 10l15 2-15 2z" fill="currentColor"/></svg>`;
        const resetIcon = `<svg class="icon" viewBox="0 0 24 24" style="width: 14px; height: 14px;"><path d="M17.65 6.35A7.958 7.958 0 0012 4c-4.42 0-7.99 3.58-7.99 8s3.57 8 7.99 8c3.73 0 6.84-2.55 7.73-6h-2.08A5.99 5.99 0 0112 18c-3.31 0-6-2.69-6-6s2.69-6 6-6c1.66 0 3.14.69 4.22 1.78L13 11h7V4l-2.35 2.35z" fill="currentColor"/></svg>`;

        container.innerHTML = `
            <!-- Collapsed State Icon -->
            <div class="collapsed-icon">${logoIcon}</div>

            <!-- Header -->
            <div class="sidebar-header">
                <div class="header-left">
                    ${logoIcon}
                    <div class="header-info">
                        <span class="agent-title">AI Web Guide</span>
                        <div class="mode-selector" style="display: flex; gap: 2px; margin-top: 2px;">
                            <button class="mode-btn active" id="mode-steps" data-mode="steps" style="padding: 2px 6px; font-size: 10px; border: none; border-radius: 3px; cursor: pointer; background: #4E342E; color: white;">Steps</button>
                            <button class="mode-btn" id="mode-instructions" data-mode="instructions" style="padding: 2px 6px; font-size: 10px; border: none; border-radius: 3px; cursor: pointer; background: transparent; color: #6D4C41;">Guide</button>
                            <button class="mode-btn" id="mode-auto" data-mode="auto" style="padding: 2px 6px; font-size: 10px; border: none; border-radius: 3px; cursor: pointer; background: transparent; color: #6D4C41;">Auto</button>
                        </div>
                    </div>
                </div>
                <div class="controls">
                    <button class="reset-btn" id="reset-chat-btn" title="Clear chat" style="background: transparent; border: none; cursor: pointer; padding: 4px; color: #6D4C41; opacity: 0.7;">${resetIcon}</button>
                    <div class="status-dot" id="status-dot" title="Status"></div>
                    <button class="close-btn" id="toggle-btn">${closeIcon}</button>
                </div>
            </div>

            <!-- Auto Mode Controls -->
            <div class="auto-controls" id="auto-controls" style="display: none;">
                <button type="button" class="auto-ctrl-btn" id="auto-pause" disabled>⏸ Pause</button>
                <button type="button" class="auto-ctrl-btn stop" id="auto-stop" disabled>⏹ Stop</button>
            </div>

            <!-- Mode-Specific Chat Streams -->
            <div class="sidebar-content" id="chat-stream">
                <!-- Steps Mode Chat -->
                <div class="chat-body mode-chat active" id="chat-steps">
                    <div class="chat-bubble agent">
                        <b>Steps Mode</b> - I'll guide you step-by-step with visual highlights.
                    </div>
                </div>
                <!-- Guide Mode Chat -->
                <div class="chat-body mode-chat" id="chat-instructions" style="display: none;">
                    <div class="chat-bubble agent">
                        <b>Guide Mode</b> - I'll give you detailed written instructions.
                    </div>
                </div>
                <!-- Auto Mode Chat -->
                <div class="chat-body mode-chat" id="chat-auto" style="display: none;">
                    <div class="chat-bubble agent">
                        <b>Auto Mode</b> - I'll perform safe actions with your permission.
                    </div>
                    <div class="chat-bubble agent" style="border-left: 2px solid #C9A24D;">
                        <b>Your safety first:</b> I will never submit forms or interact with sensitive fields.
                    </div>
                </div>
            </div>

            <!-- Footer -->
            <div class="sidebar-footer">
                <div style="display: flex; gap: 4px; margin-bottom: 8px;">
                    <button class="scan-btn" id="scan-trigger" title="Quick Scan">${scanIcon}</button>
                    <button class="scan-btn" id="perception-toggle" title="How I see this page" style="font-size: 14px;">👁️</button>
                    <button class="scan-btn" id="resume-tasks" title="Saved Tasks" style="font-size: 14px;">📋</button>
                </div>
                <div class="input-group">
                    <input type="text" class="chat-input" id="agent-input" placeholder="Ask or Alt+S...">
                    <span class="send-icon" id="send-btn">${sendIcon}</span>
                </div>
            </div>
        `;
        this.shadow.appendChild(container); // Add container first
        this.sidebar = container;

        // Add Toast Container to Shadow Root
        const toast = document.createElement('div');
        toast.className = 'toast-notification';
        toast.id = 'agent-toast';
        toast.innerText = 'Success!';
        this.shadow.appendChild(toast);
    }

    bindEvents() {
        this.sidebar.addEventListener('click', (e) => {
            if (this.sidebar.classList.contains('collapsed')) this.toggle(true);
        });

        const toggleBtn = this.shadow.getElementById('toggle-btn');
        toggleBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            this.toggle(false);
        });

        // Mode toggle handlers
        const modeStepsBtn = this.shadow.getElementById('mode-steps');
        const modeInstructionsBtn = this.shadow.getElementById('mode-instructions');
        const modeAutoBtn = this.shadow.getElementById('mode-auto');

        // Reset button handler
        this.shadow.getElementById('reset-chat-btn').addEventListener('click', (e) => {
            e.stopPropagation();
            this.resetCurrentModeChat();
        });

        modeStepsBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            this.switchMode('steps');
        });

        modeInstructionsBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            this.switchMode('instructions');
        });

        modeAutoBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            this.switchMode('auto');
        });

        const autoPauseBtn = this.shadow.getElementById('auto-pause');
        if (autoPauseBtn) {
            autoPauseBtn.addEventListener('click', (e) => {
                e.stopPropagation();
                this.toggleAutoPause();
            });
        }

        const autoStopBtn = this.shadow.getElementById('auto-stop');
        if (autoStopBtn) {
            autoStopBtn.addEventListener('click', (e) => {
                e.stopPropagation();
                if (this.autoExecutor.isRunning) {
                    this.stopAutoExecution();
                }
            });
        }

        const input = this.shadow.getElementById('agent-input');
        input.addEventListener('keypress', (e) => { if (e.key === 'Enter') this.handleInput(); });

        this.shadow.getElementById('send-btn').addEventListener('click', () => this.handleInput());

        this.shadow.getElementById('scan-trigger').addEventListener('click', () => {
            this.analyzePageCapabilities();
        });

        this.shadow.getElementById('perception-toggle').addEventListener('click', () => {
            this.showPerceptionPanel();
        });

        this.shadow.getElementById('resume-tasks').addEventListener('click', () => {
            this.loadSavedTasks();
        });
    }

    bindHotkeys() {
        document.addEventListener('keydown', (e) => {
            // Alt+S: Capability Discovery
            if (e.altKey && e.key.toLowerCase() === 's') {
                e.preventDefault();
                this.toggle(true);
                this.analyzePageCapabilities();
            }
            // Alt+G: Guide (Highlight Next Step)
            if (e.altKey && e.key.toLowerCase() === 'g') {
                e.preventDefault();
                this.guideNextStep();
            }
            // Esc: Close
            if (e.key === 'Escape') {
                this.toggle(false);
                this.clearHighlight();
            }
        });
    }

    initFormEngine() {
        // Simple delegator for focus events
        document.addEventListener('focus', (e) => {
            const el = e.target;
            if (['INPUT', 'TEXTAREA'].includes(el.tagName)) {
                this.checkFieldAssist(el);
            }
        }, true);

        // Validation check on navigation/submit
        document.addEventListener('submit', (e) => {
            this.validateForm(e.target, e);
        });
    }

    checkFieldAssist(el) {
        // Security Check
        if (el.type === 'password' || el.type === 'hidden') return;

        // Label heuristic
        let label = el.placeholder || el.getAttribute('aria-label') || '';
        if (!label && el.id) {
            const labelEl = document.querySelector(`label[for="${el.id}"]`);
            if (labelEl) label = labelEl.innerText;
        }

        // Suggestion Logic
        if (label.toLowerCase().includes('date')) {
            this.showTooltip(el, "Insert Today's Date?");
        }
    }

    showTooltip(targetEl, text) {
        let tooltip = document.getElementById('agent-tooltip-el');
        if (!tooltip) {
            tooltip = document.createElement('div');
            tooltip.id = 'agent-tooltip-el';
            tooltip.className = 'agent-tooltip';
            // Style needs to be global since it's attaching to body
            Object.assign(tooltip.style, {
                position: 'absolute', background: '#333', color: '#fff',
                padding: '6px 12px', borderRadius: '6px', fontSize: '12px',
                zIndex: '2147483647', pointerEvents: 'none', transition: 'opacity 0.2s', opacity: '0'
            });
            document.body.appendChild(tooltip);
        }

        const rect = targetEl.getBoundingClientRect();
        tooltip.innerText = `💡 ${text}`;
        tooltip.style.top = (window.scrollY + rect.top - 30) + 'px';
        tooltip.style.left = (window.scrollX + rect.left) + 'px';
        tooltip.style.opacity = '1';

        setTimeout(() => { tooltip.style.opacity = '0'; }, 3000);
    }

    validateForm(form, event) {
        if (!form || typeof form.querySelectorAll !== 'function') return;
        if (!this.currentRoadmap || this.currentStepIndex >= this.currentRoadmap.length) return;

        const currentStep = this.currentRoadmap[this.currentStepIndex];
        const resolved = this.resolveTargetElement(currentStep);
        if (!resolved || !resolved.element || !form.contains(resolved.element)) {
            return;
        }

        const required = form.querySelectorAll('[required], [aria-required="true"]');
        const missingLabels = [];
        const missingElements = [];
        required.forEach(el => {
            const isMissing = (el.type === 'checkbox' || el.type === 'radio')
                ? !el.checked
                : !String(el.value || '').trim();
            if (isMissing) {
                missingLabels.push(el.name || el.placeholder || el.getAttribute('aria-label') || 'Unknown Field');
                missingElements.push(el);
            }
        });

        if (missingLabels.length > 0) {
            event.preventDefault();
            this.toggle(true);
            const escapedLabels = missingLabels.map(label => this.escapeHtml(label)).join(', ');
            this.addMessage('agent', `⚠️ Hold on! You missed required fields: <b>${escapedLabels}</b>.`, true);

            // Highlight them directly without selector interpolation
            missingElements.forEach(el => {
                el.style.border = '2px solid red';
            });
        }
    }

    toggle(expand) {
        if (expand) this.sidebar.classList.remove('collapsed');
        else this.sidebar.classList.add('collapsed');
    }

    // --- MODE CHAT MANAGEMENT ---

    switchMode(mode) {
        if (!['steps', 'instructions', 'auto'].includes(mode)) return;
        this.mode = mode;

        const modeBtns = [
            this.shadow.getElementById('mode-steps'),
            this.shadow.getElementById('mode-instructions'),
            this.shadow.getElementById('mode-auto')
        ].filter(Boolean);

        modeBtns.forEach(btn => {
            const isActive = btn.dataset.mode === mode;
            btn.classList.toggle('active', isActive);
            btn.style.background = isActive ? '#4E342E' : 'transparent';
            btn.style.color = isActive ? 'white' : '#2E2E2E';
        });

        const autoControls = this.shadow.getElementById('auto-controls');
        if (autoControls) {
            autoControls.style.display = mode === 'auto' ? 'flex' : 'none';
        }

        this.autoModeEnabled = (mode === 'auto');
        this.switchModeChat(mode);
    }

    switchModeChat(mode) {
        // Hide all mode chats
        const allChats = this.shadow.querySelectorAll('.mode-chat');
        allChats.forEach(chat => {
            chat.style.display = 'none';
            chat.classList.remove('active');
        });

        // Show the selected mode chat
        const modeMap = {
            'steps': 'chat-steps',
            'instructions': 'chat-instructions',
            'auto': 'chat-auto'
        };
        const activeChat = this.shadow.getElementById(modeMap[mode]);
        if (activeChat) {
            activeChat.style.display = 'block';
            activeChat.classList.add('active');
            activeChat.scrollTop = activeChat.scrollHeight;
        }
    }

    resetCurrentModeChat() {
        const modeMap = {
            'steps': 'chat-steps',
            'instructions': 'chat-instructions',
            'auto': 'chat-auto'
        };
        const activeChat = this.shadow.getElementById(modeMap[this.mode]);
        if (activeChat) {
            // Keep only the first welcome message
            const messages = activeChat.querySelectorAll('.chat-bubble');
            messages.forEach((msg, index) => {
                if (index > 0) msg.remove();
            });
        }
        // Clear stepper
        const stepper = this.shadow.querySelector('.stepper-container');
        if (stepper) stepper.remove();
        // Reset roadmap
        this.currentRoadmap = null;
        this.currentStepIndex = 0;
        this.currentGoal = '';
        this.replanCount = 0;
        this.completedStepHistory = [];
        this.isReplanning = false;
        this.planBaselineSignature = null;
    }

    getActiveModeChat() {
        return this.shadow.querySelector('.mode-chat.active') || this.shadow.getElementById('chat-steps');
    }

    // --- HALLUCINATION GUARD (Phase 1) ---
    hallucinationGuard(text) {
        if (this.mode !== 'auto') return text; // Only strict for Auto mode

        // Forbidden speculative phrases
        const forbiddenPhrases = [
            'look for',
            'you can find',
            'might be',
            'usually',
            'could be at',
            'check if there is',
            'try checking'
        ];

        const lowerText = text.toLowerCase();
        // Checked against raw text to catch phrases
        // We strip HTML tags roughly to avoid matching attributes
        const contentOnly = lowerText.replace(/<[^>]*>/g, ' ');

        for (const phrase of forbiddenPhrases) {
            if (contentOnly.includes(phrase)) {
                console.warn(`[Auto Mode Guard] Blocked hallucination: "${phrase}"`);
                return "I can’t confidently find that element on this page.";
            }
        }
        return text;
    }

    // --- MESSAGING SYSTEM (Typewriter) ---

    escapeHtml(value) {
        if (value === null || value === undefined) return '';
        return String(value)
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#39;');
    }

    addMessage(role, text, isHtml = false) {
        // Apply Hallucination Guard for Agent in Auto Mode
        if (role === 'agent') {
            text = this.hallucinationGuard(text);
        }

        const stream = this.getActiveModeChat();
        if (!stream) return;

        const bubble = document.createElement('div');
        bubble.className = `chat-bubble ${role}`;

        if (isHtml) {
            // Only render HTML when caller explicitly passes sanitized HTML
            bubble.innerHTML = text;
            stream.appendChild(bubble);
            stream.scrollTop = stream.scrollHeight;
        } else if (role === 'user') {
            // Render user input strictly as plain text
            bubble.textContent = text;
            stream.appendChild(bubble);
            stream.scrollTop = stream.scrollHeight;
        } else {
            // Typewriter for Agent plain text
            bubble.classList.add('typewriter-cursor');
            stream.appendChild(bubble);
            this.typewriter(bubble, text);
        }
    }

    typewriter(element, text, index = 0) {
        if (index < text.length) {
            element.textContent += text.charAt(index);
            element.scrollTop = element.scrollHeight;
            this.shadow.getElementById('chat-stream').scrollTop = this.shadow.getElementById('chat-stream').scrollHeight;

            // Randomize typing speed for human feel (10-30ms)
            setTimeout(() => this.typewriter(element, text, index + 1), Math.random() * 20 + 10);
        } else {
            element.classList.remove('typewriter-cursor');
        }
    }

    showToast(message) {
        const toast = this.shadow.getElementById('agent-toast');
        if (!toast) return;
        toast.textContent = `✅ ${message}`;
        toast.classList.add('visible');
        clearTimeout(this._toastTimeout);
        this._toastTimeout = setTimeout(() => toast.classList.remove('visible'), 3000);
    }

    // --- LOGIC ---

    async scanAndAnalyze(query) {
        this.setStatus('scanning');
        this.addMessage('agent', "Scanning page structure...");

        const snapshot = this.takeFreshSnapshot();
        this.handleInput(query, snapshot);
    }

    async handleInput(forceQuery = null, snapshotDef = null) {
        const input = this.shadow.getElementById('agent-input');
        const query = forceQuery || input.value.trim();
        if (!query) return;

        if (!forceQuery) input.value = '';
        if (!forceQuery) this.addMessage('user', query); // Don't verify own auto-messages
        this.currentGoal = query;
        this.replanCount = 0;
        this.completedStepHistory = [];
        this.isReplanning = false;

        this.setStatus('thinking');

        const snapshot = snapshotDef || this.takeFreshSnapshot();
        this.capturePlanBaseline(snapshot);

        try {
            chrome.runtime.sendMessage(
                { type: "ANALYZE_REQUEST", payload: { userQuery: query, domSnapshot: snapshot } },
                (response) => {
                    this.setStatus('ready');

                    if (chrome.runtime.lastError) {
                        const msg = chrome.runtime.lastError.message;
                        if (msg.includes('invoked') || msg.includes('validated')) {
                            this.addMessage('agent', `🔄 <b>Extension Updated</b><br>Please refresh this page to reconnect to the agent.`, true);
                        } else {
                            this.addMessage('agent', `❌ <b>System Error</b>: ${this.escapeHtml(msg)}`, true);
                        }
                        console.error("Agent Runtime Error:", chrome.runtime.lastError);
                        return;
                    }

                    // Guard against missing response
                    if (!response) {
                        this.addMessage('agent', "❌ <b>No response</b> from background – extension may have crashed.", true);
                        console.warn("Empty response from background.");
                        return;
                    }

                    if (this.demoMode) {
                        this.addMessage('agent',
                            `<div class="debug-log">${this.escapeHtml(JSON.stringify(response, null, 2))}</div>`, true);
                    }

                    this.handlePlanResponse(response, { isReplan: false });
                }
            );
        } catch (e) {
            console.error("Sync Send Error:", e);
            if (e.message.includes('validated') || e.message.includes('context')) {
                this.addMessage('agent', `🔄 <b>Extension Updated</b><br>Please refresh this page to reconnect the agent.`, true);
            } else {
                this.addMessage('agent', `❌ <b>Connection Failed</b>: ${this.escapeHtml(e.message)}`, true);
            }
            this.setStatus('ready');
        }
    }

    capturePlanBaseline(snapshot) {
        const elements = Array.isArray(snapshot?.elements) ? snapshot.elements : [];
        this.planBaselineSignature = {
            url: window.location.href,
            ids: new Set(elements.map(e => e.id).filter(Boolean)),
            names: new Set(elements.map(e => `${e.tag}:${e.name}`))
        };
    }

    hasSignificantDomOrUrlChange(remainingSteps = []) {
        if (this.planBaselineSignature && window.location.href !== this.planBaselineSignature.url) {
            return { changed: true, reason: 'Page URL changed' };
        }

        // Check if any upcoming step's target_id vanished from the DOM
        for (const step of remainingSteps) {
            if (step && step.target_id) {
                const escapedId = (typeof CSS !== 'undefined' && typeof CSS.escape === 'function')
                    ? CSS.escape(String(step.target_id))
                    : String(step.target_id).replace(/["\\]/g, '\\$&');
                if (!document.querySelector(`[data-agent-id="${escapedId}"]`)) {
                    return { changed: true, reason: 'Target element changed on page' };
                }
            }
        }

        if (this.snapshotStale && this.planBaselineSignature) {
            const fresh = this.takeFreshSnapshot();
            const freshNames = new Set((fresh.elements || []).map(e => `${e.tag}:${e.name}`));
            const baseNames = this.planBaselineSignature.names;

            let added = 0;
            let removed = 0;
            freshNames.forEach(k => { if (!baseNames.has(k)) added++; });
            baseNames.forEach(k => { if (!freshNames.has(k)) removed++; });

            const denom = Math.max(baseNames.size, freshNames.size, 1);
            if ((added + removed) / denom >= 0.35 || added >= 4) {
                return { changed: true, reason: 'Page content changed significantly' };
            }
        }

        return { changed: false, reason: '' };
    }

    triggerReplan({ reason = 'Page updated', failed = false } = {}) {
        if (this.isReplanning || !this.currentGoal) return false;

        if (this.replanCount >= this.maxReplansPerGoal) {
            this.addMessage(
                'agent',
                `⚠️ Reached the maximum of ${this.maxReplansPerGoal} re-plans for this goal. Please guide me with a follow-up request or finish remaining steps manually.`
            );
            return false;
        }

        this.isReplanning = true;
        this.replanCount++;
        this.clearHighlight();
        this.addMessage(
            'agent',
            `🔄 ${reason} — re-planning remaining steps (${this.replanCount}/${this.maxReplansPerGoal})...`
        );

        const snapshot = this.takeFreshSnapshot();
        this.capturePlanBaseline(snapshot);
        this.setStatus('thinking');

        try {
            chrome.runtime.sendMessage(
                {
                    type: "ANALYZE_REQUEST",
                    payload: {
                        userQuery: this.currentGoal,
                        domSnapshot: snapshot,
                        isRecovery: failed,
                        replanContext: {
                            attempt: this.replanCount,
                            completedSteps: this.completedStepHistory.slice(-10),
                            reason
                        }
                    }
                },
                (response) => {
                    this.isReplanning = false;
                    this.setStatus('ready');

                    if (chrome.runtime.lastError || !response) {
                        this.addMessage('agent', '❌ Re-planning failed. Please continue manually or ask again.');
                        return;
                    }

                    this.handlePlanResponse(response, { isReplan: true });
                }
            );
            return true;
        } catch (e) {
            this.isReplanning = false;
            this.setStatus('ready');
            return false;
        }
    }

    handlePlanResponse(plan, { isReplan = false } = {}) {
        if (!plan) return;
        if (plan.error) {
            if (plan.code === 'MISSING_API_KEY' || plan.code === 'INVALID_API_KEY') {
                this.showMissingApiKeyPrompt(plan.message);
                return;
            }
            this.addMessage('agent', `Oops! ${plan.message || 'Something went wrong. Please try again.'}`);
            return;
        }

        const { roadmap, guidance_text, clarification_needed, page_description } = plan;

        if (clarification_needed) {
            this.addMessage('agent', guidance_text);
        } else if (roadmap && roadmap.length > 0) {
            if (!isReplan) {
                // --- FEASIBILITY CHECK (Non-blocking advisory warnings) ---
                const feasibility = this.runFeasibilityCheck();

                if (feasibility.loginRequired) {
                    this.showLoginRequiredPrompt();
                }

                if (feasibility.permissionIssue) {
                    this.showPermissionIssuePrompt(feasibility.permissionType);
                }
            }

            // Proceed with plan
            this.currentRoadmap = roadmap;
            this.currentStepIndex = 0;

            // Different handling based on mode
            if (this.mode === 'auto') {
                // Auto mode - show preview and execute with consent
                this.processAutoModeActions(roadmap);
            } else if (this.mode === 'instructions') {
                this.showInstructionsMode(roadmap);
            } else {
                // Steps mode
                this.currentRoadmap = roadmap;
                this.currentStepIndex = 0;
                const msg = isReplan
                    ? `Updated plan: ${roadmap.length} remaining step${roadmap.length === 1 ? '' : 's'}.`
                    : `Got it! I've created a ${roadmap.length}-step plan for you.`;
                this.addMessage('agent', msg);
                this.renderStepper(roadmap, 0);
                this.showCurrentStep();

                // Offer to save progress for multi-step tasks
                if (roadmap.length > 1 && !isReplan) {
                    this.showSaveProgressPrompt(this.currentGoal || plan.guidance_text || 'Saved navigation task');
                }
            }
        } else if (!page_description) {
            this.addMessage('agent', guidance_text || "I looked at the page but I'm not sure what to do. Can you be more specific?");
        }
    }

    showMissingApiKeyPrompt(customMessage = '') {
        const promptId = `missing-key-${this.instanceId}-${++this.buttonCounter}`;
        const btnId = `open-options-${this.instanceId}-${this.buttonCounter}`;
        const displayMessage = customMessage || 'Add your API key in the extension options';
        const html = `
            <div class="plan-card" id="${promptId}" style="border-left: 2px solid #C9A24D;">
                <div style="font-weight: 600; color: #4E342E; margin-bottom: 6px;">API Key Required</div>
                <div style="font-size: 13px; color: #2E2E2E; margin-bottom: 10px;">
                    ${this.escapeHtml(displayMessage)}
                </div>
                <button class="action-btn" id="${btnId}" style="background: #4E342E; color: white;">Open Extension Options</button>
            </div>
        `;
        this.addMessage('agent', html, true);

        const openBtn = this.shadow.getElementById(btnId);
        if (openBtn) {
            openBtn.addEventListener('click', () => {
                if (typeof chrome !== 'undefined' && chrome.runtime) {
                    if (typeof chrome.runtime.openOptionsPage === 'function') {
                        chrome.runtime.openOptionsPage();
                    } else {
                        chrome.runtime.sendMessage({ type: "OPEN_OPTIONS" }, () => {
                            if (chrome.runtime.lastError) {
                                console.error("Failed to open options page:", chrome.runtime.lastError);
                            }
                        });
                    }
                }
            });
        }
    }

    // --- FEASIBILITY CHECK ---
    runFeasibilityCheck() {
        const result = {
            loginRequired: false,
            permissionIssue: false,
            permissionType: null
        };

        // Check for login requirement
        result.loginRequired = this.detectLoginRequired();

        // Check for permission issues
        const permission = this.detectPermissionIssues();
        if (permission) {
            result.permissionIssue = true;
            result.permissionType = permission;
        }

        return result;
    }

    isElementVisible(el) {
        if (!el) return false;
        const style = window.getComputedStyle(el);
        if (style.display === 'none' || style.visibility === 'hidden' || parseFloat(style.opacity) === 0) {
            return false;
        }
        return el.offsetParent !== null || style.position === 'fixed';
    }

    getFocusedHeadingAndAlertTexts() {
        const texts = [];
        if (document.title) {
            texts.push(document.title.trim().toLowerCase());
        }
        const candidates = document.querySelectorAll(
            'h1, h2, h3, [role="alert"], [role="status"], .alert, .error, .warning, .permission-error'
        );
        candidates.forEach(el => {
            if (!this.isElementVisible(el)) return;
            const text = (el.innerText || el.textContent || '').trim().toLowerCase();
            if (text && text.length <= 180) {
                texts.push(text);
            }
        });
        return texts;
    }

    detectLoginRequired() {
        // 1. Visible password input
        const passwordInputs = document.querySelectorAll('input[type="password"]');
        for (const input of passwordInputs) {
            if (this.isElementVisible(input)) {
                return true;
            }
        }

        // 2. Visible form with login-like action/id/name/class
        const loginFormPattern = /\b(login|log-in|signin|sign-in|auth)\b/i;
        const forms = document.querySelectorAll('form');
        for (const form of forms) {
            if (!this.isElementVisible(form)) continue;
            const attrs = [
                form.getAttribute('action') || '',
                form.id || '',
                form.getAttribute('name') || '',
                typeof form.className === 'string' ? form.className : ''
            ].join(' ');
            if (loginFormPattern.test(attrs)) {
                return true;
            }
        }

        // 3. Specific short phrases in headings, alerts, or page title
        const loginIndicators = [
            'please log in',
            'please sign in',
            'login required',
            'sign in required',
            'you must be logged in',
            'authentication required',
            'please login to continue',
            'sign in to continue',
            'log in to access'
        ];
        const focusedTexts = this.getFocusedHeadingAndAlertTexts();
        for (const text of focusedTexts) {
            if (loginIndicators.some(indicator => text.includes(indicator))) {
                return true;
            }
        }

        return false;
    }

    detectPermissionIssues() {
        const focusedTexts = this.getFocusedHeadingAndAlertTexts();

        const permissionPatterns = {
            'admin': ['administrator required', 'admin access required', 'requires admin', 'requires administrator', 'admin privileges required'],
            'subscription': ['upgrade required', 'upgrade to access', 'subscription required', 'subscribers only'],
            'pending': ['pending approval', 'awaiting approval'],
            'restricted': ['restricted access', 'not authorized', 'insufficient permissions', 'permission denied', 'access denied', '403 forbidden']
        };

        for (const [type, patterns] of Object.entries(permissionPatterns)) {
            for (const text of focusedTexts) {
                if (patterns.some(pattern => text.includes(pattern))) {
                    return type;
                }
            }
        }

        return null;
    }

    showLoginRequiredPrompt() {
        const promptId = `login-prompt-${this.instanceId}`;
        const html = `
            <div class="plan-card" id="${promptId}" style="border-left: 2px solid #C9A24D;">
                <div style="font-weight: 600; color: #4E342E; margin-bottom: 8px;">Login Required</div>
                <div style="font-size: 13px; color: #2E2E2E; margin-bottom: 12px;">
                    You need to be logged in to perform this action.
                </div>
                <div style="display: flex; gap: 8px;">
                    <button class="action-btn" id="guide-login-${this.instanceId}" style="flex: 1;">Guide me to login</button>
                    <button class="action-btn" id="dismiss-login-${this.instanceId}" style="flex: 1; background: transparent; border: 1px solid #E0D6D1;">Dismiss</button>
                </div>
            </div>
        `;
        this.addMessage('agent', html, true);

        setTimeout(() => {
            const guideBtn = this.shadow.getElementById(`guide-login-${this.instanceId}`);
            const dismissBtn = this.shadow.getElementById(`dismiss-login-${this.instanceId}`);
            const prompt = this.shadow.getElementById(promptId);

            if (guideBtn) {
                guideBtn.onclick = () => {
                    if (prompt) prompt.remove();
                    this.scanAndAnalyze("Help me log in to this website");
                };
            }
            if (dismissBtn) {
                dismissBtn.onclick = () => {
                    if (prompt) prompt.remove();
                };
            }
        }, 50);
    }

    showPermissionIssuePrompt(permissionType) {
        const promptId = `permission-prompt-${this.instanceId}`;

        const messages = {
            'admin': 'This action appears to require administrator privileges.',
            'subscription': 'This feature requires a premium subscription or upgrade.',
            'pending': 'This item is pending approval and cannot be modified yet.',
            'restricted': 'You may not have sufficient permissions for this action.'
        };

        const message = messages[permissionType] || 'There may be a permission issue preventing this action.';

        const html = `
            <div class="plan-card" id="${promptId}" style="border-left: 2px solid #B85450;">
                <div style="font-weight: 600; color: #4E342E; margin-bottom: 8px;">Permission Notice</div>
                <div style="font-size: 13px; color: #2E2E2E; margin-bottom: 12px;">
                    ${this.escapeHtml(message)}
                </div>
                <div style="display: flex; gap: 8px;">
                    <button class="action-btn" id="find-help-${this.instanceId}" style="flex: 1;">Find help/contact</button>
                    <button class="action-btn" id="proceed-anyway-${this.instanceId}" style="flex: 1; background: transparent; border: 1px solid #E0D6D1;">Dismiss</button>
                </div>
            </div>
        `;
        this.addMessage('agent', html, true);

        setTimeout(() => {
            const helpBtn = this.shadow.getElementById(`find-help-${this.instanceId}`);
            const proceedBtn = this.shadow.getElementById(`proceed-anyway-${this.instanceId}`);
            const prompt = this.shadow.getElementById(promptId);

            if (helpBtn) {
                helpBtn.onclick = () => {
                    if (prompt) prompt.remove();
                    this.scanAndAnalyze("Help me find support or contact admin");
                };
            }
            if (proceedBtn) {
                proceedBtn.onclick = () => {
                    if (prompt) prompt.remove();
                };
            }
        }, 50);
    }

    // --- TASK PERSISTENCE UI ---
    showSaveProgressPrompt(goalText) {
        const promptId = `save-prompt-${this.instanceId}`;
        const html = `
            <div id="${promptId}" style="display: flex; align-items: center; gap: 8px; padding: 6px 10px; background: #F8F5F2; border-radius: 6px; font-size: 11px; color: #6D4C41;">
                <span>Save progress?</span>
                <button class="action-btn" id="save-yes-${this.instanceId}" style="padding: 3px 10px; font-size: 10px; background: #4E342E; color: white;">Save</button>
                <button id="save-no-${this.instanceId}" style="padding: 3px 8px; font-size: 10px; background: transparent; border: none; color: #9E9E9E; cursor: pointer;">×</button>
            </div>
        `;
        this.addMessage('agent', html, true);

        setTimeout(() => {
            const yesBtn = this.shadow.getElementById(`save-yes-${this.instanceId}`);
            const noBtn = this.shadow.getElementById(`save-no-${this.instanceId}`);
            const prompt = this.shadow.getElementById(promptId);

            if (yesBtn) {
                yesBtn.onclick = () => {
                    this.saveCurrentTask(goalText);
                    if (prompt) prompt.remove();
                };
            }
            if (noBtn) {
                noBtn.onclick = () => {
                    if (prompt) prompt.remove();
                };
            }
        }, 50);
    }

    async saveCurrentTask(goalText) {
        const origin = window.location.origin;
        const taskId = `task_${Date.now()}`;

        const state = {
            goal: goalText,
            roadmap: this.currentRoadmap,
            currentStep: this.currentStepIndex,
            url: window.location.href
        };

        chrome.runtime.sendMessage({
            type: "SAVE_TASK",
            payload: { origin, taskId, state }
        }, (response) => {
            if (response?.success) {
                this.currentTaskId = taskId;
                this.addMessage('agent', `Progress saved. You can resume this task later.`);
            }
        });
    }

    async loadSavedTasks() {
        const origin = window.location.origin;

        chrome.runtime.sendMessage({
            type: "LIST_SAVED_TASKS",
            payload: { origin }
        }, (tasks) => {
            if (tasks && tasks.length > 0) {
                this.showSavedTasksPanel(tasks);
            }
        });
    }

    showSavedTasksPanel(tasks) {
        let html = `
            <div class="plan-card" style="max-height: 200px; overflow-y: auto;">
                <div class="plan-title">Saved Tasks</div>
                <div style="margin-top: 10px;">
        `;

        tasks.forEach(task => {
            const timeAgo = this.formatTimeAgo(task.savedAt);
            const rawGoal = task.goal || 'Unnamed task';
            const truncatedGoal = rawGoal.length > 50 ? `${rawGoal.substring(0, 50)}...` : rawGoal;
            const safeTaskId = this.escapeHtml(task.id);
            html += `
                <div style="padding: 10px; margin-bottom: 8px; background: #FAF7F5; border-radius: 6px; border: 1px solid #E0D6D1;">
                    <div style="font-size: 13px; font-weight: 500; color: #2E2E2E; margin-bottom: 4px;">
                        ${this.escapeHtml(truncatedGoal)}
                    </div>
                    <div style="font-size: 11px; color: #6B6B6B; margin-bottom: 8px;">
                        Step ${task.currentStep + 1} of ${task.totalSteps} • ${this.escapeHtml(timeAgo)}
                    </div>
                    <div style="display: flex; gap: 6px;">
                        <button class="action-btn resume-task-btn" data-task-id="${safeTaskId}" style="flex: 1; font-size: 11px; padding: 6px;">Resume</button>
                        <button class="action-btn forget-task-btn" data-task-id="${safeTaskId}" style="flex: 0; font-size: 11px; padding: 6px 10px; background: transparent; border: 1px solid #E0D6D1; color: #6B6B6B;">Forget</button>
                    </div>
                </div>
            `;
        });

        html += `</div></div>`;
        this.addMessage('agent', html, true);

        // Bind resume/forget buttons
        setTimeout(() => {
            this.shadow.querySelectorAll('.resume-task-btn').forEach(btn => {
                btn.onclick = () => this.resumeTask(btn.dataset.taskId);
            });
            this.shadow.querySelectorAll('.forget-task-btn').forEach(btn => {
                btn.onclick = () => this.forgetTask(btn.dataset.taskId);
            });
        }, 50);
    }

    async resumeTask(taskId) {
        const origin = window.location.origin;

        chrome.runtime.sendMessage({
            type: "GET_SAVED_TASK",
            payload: { origin, taskId }
        }, (task) => {
            if (task) {
                this.currentTaskId = taskId;
                this.currentRoadmap = task.roadmap;
                this.currentStepIndex = task.currentStep || 0;

                this.addMessage('agent', `Resuming: ${task.goal}`);
                this.renderStepper(task.roadmap, this.currentStepIndex);
                this.showCurrentStep();
            }
        });
    }

    async forgetTask(taskId) {
        const origin = window.location.origin;

        chrome.runtime.sendMessage({
            type: "DELETE_SAVED_TASK",
            payload: { origin, taskId }
        }, (response) => {
            if (response?.success) {
                this.addMessage('agent', `Task forgotten.`);
                this.loadSavedTasks(); // Refresh list
            }
        });
    }

    formatTimeAgo(timestamp) {
        const seconds = Math.floor((Date.now() - timestamp) / 1000);
        if (seconds < 60) return 'just now';
        if (seconds < 3600) return `${Math.floor(seconds / 60)}m ago`;
        if (seconds < 86400) return `${Math.floor(seconds / 3600)}h ago`;
        return `${Math.floor(seconds / 86400)}d ago`;
    }

    // --- INSTRUCTIONS MODE: Text-only detailed guide ---
    showInstructionsMode(roadmap) {
        let instructionsHtml = `
            <div class="plan-card" style="max-height: 400px; overflow-y: auto;">
                <div class="plan-title">📝 Complete Instructions</div>
                <div style="margin-top: 12px;">
        `;

        roadmap.forEach((step, index) => {
            const actionLabel = this.formatAction(step.action);
            instructionsHtml += `
                <div style="padding: 12px; margin-bottom: 10px; background: ${index % 2 === 0 ? '#f8fafc' : '#fff'}; border-radius: 8px; border-left: 3px solid #6366f1;">
                    <div style="font-weight: 700; color: #4338ca; margin-bottom: 6px;">Step ${index + 1}: ${this.escapeHtml(actionLabel)}</div>
                    <div style="font-size: 14px; color: #1e293b; margin-bottom: 4px;"><b>What to do:</b> ${this.escapeHtml(step.target_hint)}</div>
                    <div style="font-size: 13px; color: #64748b;">💡 ${this.escapeHtml(step.reasoning)}</div>
                </div>
            `;
        });

        instructionsHtml += `
                </div>
                <div style="margin-top: 12px; padding: 10px; background: #f0fdf4; border-radius: 8px; font-size: 13px; color: #166534;">
                    ✨ Follow these steps in order. Take your time!
                </div>
            </div>
        `;

        this.addMessage('agent', instructionsHtml, true);
    }

    // --- STEPS MODE: Interactive step-by-step guidance ---
    showCurrentStep() {
        if (!this.currentRoadmap || this.currentStepIndex >= this.currentRoadmap.length) return;

        this.ensureFreshSnapshotBeforeStep();

        const step = this.currentRoadmap[this.currentStepIndex];
        const stepNum = this.currentStepIndex + 1;
        const totalSteps = this.currentRoadmap.length;
        const actionLabel = this.formatAction(step.action);

        // Generate unique button IDs for this instance and step
        this.buttonCounter++;
        const showMeBtnId = `show-${this.instanceId}-${this.buttonCounter}`;
        const doneBtnId = `done-${this.instanceId}-${this.buttonCounter}`;

        const html = `
            <div class="plan-card">
                <div class="plan-title">Step ${stepNum} of ${totalSteps}</div>
                <div style="margin: 10px 0; line-height: 1.7; font-size: 14px;">
                    <div style="margin-bottom: 8px;">
                        <span style="background: #e0e7ff; color: #4338ca; padding: 2px 8px; border-radius: 4px; font-size: 12px; font-weight: 600;">${this.escapeHtml(actionLabel)}</span>
                    </div>
                    <div style="font-size: 15px; font-weight: 500; color: #1e293b;">${this.escapeHtml(step.target_hint)}</div>
                    <div style="font-size: 13px; color: #64748b; margin-top: 6px;">${this.escapeHtml(step.reasoning)}</div>
                </div>
                <div style="display: flex; gap: 8px;">
                    <button class="action-btn" id="${showMeBtnId}" style="flex: 1; background: #f0f4ff; color: #4338ca;">Show me</button>
                    <button class="action-btn" id="${doneBtnId}" style="flex: 2;">Done</button>
                </div>
            </div>
        `;
        this.addMessage('agent', html, true);

        // Bind with unique IDs (setTimeout ensures DOM is ready)
        setTimeout(() => {
            const showMeBtn = this.shadow.getElementById(showMeBtnId);
            const doneBtn = this.shadow.getElementById(doneBtnId);

            if (showMeBtn) {
                showMeBtn.onclick = () => this.highlightCurrentTarget();
            }

            if (doneBtn) {
                doneBtn.onclick = () => {
                    doneBtn.innerText = "✓ Done!";
                    doneBtn.disabled = true;
                    doneBtn.style.background = "#10b981";
                    this.clearHighlight();
                    this.advanceStep();
                };
            }
        }, 50);

        // Auto-highlight the target
        this.highlightCurrentTarget();

        // Phase 6: Auto-advance listener
        this.setupStepCompletionListener(step, showMeBtnId, doneBtnId);
    }

    setupStepCompletionListener(step, showMeId, doneBtnId) {
        // Clean up old listeners
        if (this._autoAdvanceCleanup) {
            this._autoAdvanceCleanup();
            this._autoAdvanceCleanup = null;
        }

        const result = this.resolveTargetElement(step);
        if (!result.element) return;

        const el = result.element;
        const action = step.action.toLowerCase();

        // Handler for completion
        const onComplete = () => {
            // Safety delay to allow UI to update/user to see
            setTimeout(() => {
                const doneBtn = this.shadow.getElementById(doneBtnId);
                if (doneBtn && !doneBtn.disabled) {
                    console.log('[Steps] Auto-advancing step...');
                    // Visual feedback
                    const badge = document.createElement('div');
                    badge.textContent = 'Auto-detecting...';
                    badge.style.cssText = `
                        position: fixed; top: 10px; right: 10px; 
                        background: #10b981; color: white; padding: 6px 12px; 
                        border-radius: 20px; font-size: 12px; z-index: 999999;
                        animation: fadeOut 2s forwards;
                    `;
                    document.body.appendChild(badge);
                    setTimeout(() => badge.remove(), 2000);

                    doneBtn.click();
                }
            }, 500);
        };

        // 1. Text Inputs (Type/Fill)
        // Auto-advance on 'change' (blur/enter) if value exists
        if (action.includes('type') || action.includes('fill') || action.includes('enter')) {
            if (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') {
                const changeHandler = () => {
                    if (el.value && el.value.trim().length > 0) {
                        onComplete();
                    }
                };
                el.addEventListener('change', changeHandler);
                this._autoAdvanceCleanup = () => el.removeEventListener('change', changeHandler);
            }
        }

        // 2. Click/Select/Check
        // Advance on direct interaction
        else if (action.includes('click') || action.includes('select') || action.includes('check') || action.includes('choose')) {
            // Do NOT auto-advance on submit buttons - page load will handle state
            if (el.type === 'submit') return;

            // For selects, 'change' is better
            if (el.tagName === 'SELECT') {
                el.addEventListener('change', onComplete);
                this._autoAdvanceCleanup = () => el.removeEventListener('change', onComplete);
            } else {
                // For buttons/links/checkboxes
                el.addEventListener('click', onComplete);
                this._autoAdvanceCleanup = () => el.removeEventListener('click', onComplete);
            }
        }
    }

    // --- CONFIDENCE-AWARE ELEMENT RESOLUTION ---

    highlightCurrentTarget() {
        if (!this.currentRoadmap || this.currentStepIndex >= this.currentRoadmap.length) return;

        this.ensureFreshSnapshotBeforeStep();

        const step = this.currentRoadmap[this.currentStepIndex];
        const result = this.resolveTargetElement(step);

        // SAFETY: Handle blocked actions first
        if (result.blocked) {
            this.addMessage('agent', `
                <div style="background: linear-gradient(135deg, #fef2f2, #fee2e2); border-left: 3px solid #ef4444; padding: 12px; border-radius: 8px;">
                    <div style="font-weight: 700; color: #dc2626; margin-bottom: 6px;">🔐 Protected Action</div>
                    <div style="font-size: 13px; color: #7f1d1d;">${this.escapeHtml(result.blockedReason)}</div>
                </div>
            `, true);
            return;
        }

        // Handle based on confidence level
        if (result.confidence >= 0.7) {
            this.highlightElement(result.element);
        } else if (result.confidence >= 0.3) {
            this.highlightElement(result.element);
            this.addMessage('agent', `💡 I found something that looks right. Please verify this is: <b>${this.escapeHtml(step.target_hint)}</b>`, true);
        } else {
            // PHASE 8: REQUIRED GATE CHECK
            const gate = this.detectRequiredGate();
            if (gate.detected) {
                this.addMessage('agent', `
                    <div style="background: linear-gradient(135deg, #FFF9C4, #FFF59D); border-left: 3px solid #FBC02D; padding: 12px; border-radius: 8px;">
                        <div style="font-weight: 700; color: #F57F17; margin-bottom: 6px;">🚧 Manual Intervention Required</div>
                        <div style="font-size: 13px; color: #4E342E;">
                            <b>I paused because:</b> ${this.escapeHtml(gate.reason)}<br><br>
                            This is a <b>${this.escapeHtml(gate.type)}</b> step. Please complete this manually, then click "Done" below.
                        </div>
                    </div>
                `, true);
                return;
            }

            // PHASE 7: CONTEXT MISMATCH CHECK
            const mismatch = this.checkContextMismatch(step);
            if (mismatch) {
                this.addMessage('agent', `
                    <div style="background: linear-gradient(135deg, #FFF5F5, #FFEBEB); border-left: 3px solid #D32F2F; padding: 12px; border-radius: 8px;">
                        <div style="font-weight: 700; color: #B71C1C; margin-bottom: 6px;">⚠️ Context Mismatch</div>
                        <div style="font-size: 13px; color: #4E342E;">
                            <b>I stopped here because:</b> ${this.escapeHtml(mismatch.reason)}<br><br>
                            I expected: <b>${this.escapeHtml(mismatch.expected)}</b><br>
                            I see: <b>${this.escapeHtml(mismatch.currentType)}</b>
                        </div>
                    </div>
                `, true);
                return;
            }

            // PHASE 9: FAILURE TRANSITION (attempt bounded re-plan first if goal is active)
            if (this.triggerReplan({ reason: `Could not locate "${step.target_hint}"`, failed: true })) {
                return;
            }
            this.transitionToFailureGuidance(step.target_hint, `I searched the page but couldn't find "${step.target_hint}".`);
        }

        // Handle multiple candidates warning
        if (result.multipleMatches && result.confidence >= 0.3) {
            this.addMessage('agent', `ℹ️ I see a few similar options. The highlighted one might be what you need, but double-check!`, true);
        }
    }

    // --- GUIDED DISCOVERY MODE ---
    enterGuidedDiscoveryMode(step) {
        const discovery = this.analyzeNavigationOptions();

        // Build subtle suggestion message (integrated into step card style)
        let suggestions = '';
        if (discovery.suggestedPaths.length > 0) {
            suggestions = discovery.suggestedPaths.slice(0, 3).map(s => `"${s}"`).join(', ');
        }

        // Simple inline message without separate yellow box
        const message = suggestions
            ? `Looking for "${step.target_hint}". Try: ${suggestions}`
            : `Could not locate "${step.target_hint}" on this page.`;

        this.addMessage('agent', message);

        // Try to highlight the navigation area if found
        if (discovery.navElement) {
            this.highlightElement(discovery.navElement);
        }
    }

    analyzeNavigationOptions() {
        const result = {
            suggestedPaths: [],
            mainMenu: null,
            navElement: null
        };

        // Find navigation elements
        const navSelectors = 'nav, [role="navigation"], header, .navbar, .nav, .menu, .sidebar';
        const navElements = document.querySelectorAll(navSelectors);

        if (navElements.length > 0) {
            result.navElement = navElements[0];
            result.mainMenu = true;
        }

        // Extract menu item labels
        const menuItems = document.querySelectorAll('nav a, header a, .nav a, .menu a, [role="menuitem"]');
        const seenLabels = new Set();

        menuItems.forEach(item => {
            const text = (item.innerText || '').trim();
            if (text && text.length > 1 && text.length < 30 && !seenLabels.has(text.toLowerCase())) {
                seenLabels.add(text.toLowerCase());
                // Prioritize likely navigation items
                const keywords = ['home', 'services', 'products', 'account', 'profile', 'settings',
                    'help', 'support', 'contact', 'about', 'dashboard', 'menu',
                    'register', 'sign', 'login', 'create', 'new', 'apply'];
                if (keywords.some(k => text.toLowerCase().includes(k))) {
                    result.suggestedPaths.unshift(text);
                } else if (result.suggestedPaths.length < 5) {
                    result.suggestedPaths.push(text);
                }
            }
        });

        // Limit suggestions
        result.suggestedPaths = result.suggestedPaths.slice(0, 4);

        // If no menu items found, look for headings
        if (result.suggestedPaths.length === 0) {
            const headings = document.querySelectorAll('h1, h2, h3');
            headings.forEach(h => {
                const text = (h.innerText || '').trim();
                if (text && text.length < 40 && result.suggestedPaths.length < 3) {
                    result.suggestedPaths.push(`"${text}" section`);
                }
            });
        }

        return result;
    }

    resolveTargetElement(step) {
        let element = null;
        let confidence = 0;
        let reason = '';
        let multipleMatches = false;
        let blocked = false;
        let blockedReason = '';

        // 1. Try exact ID match (highest confidence)
        if (step.target_id) {
            const escapedId = (typeof CSS !== 'undefined' && typeof CSS.escape === 'function')
                ? CSS.escape(String(step.target_id))
                : String(step.target_id).replace(/["\\]/g, '\\$&');
            element = document.querySelector(`[data-agent-id="${escapedId}"]`);
            if (element) {
                // SAFETY CHECK: Block sensitive fields
                if (element.type === 'password') {
                    return {
                        element: null,
                        confidence: 0,
                        reason: 'Sensitive field detected',
                        multipleMatches: false,
                        blocked: true,
                        blockedReason: 'This is a password field. For your security, I cannot interact with it directly. Please enter your password manually.'
                    };
                }

                // Verify element is visible
                if (element.offsetParent !== null || element.type === 'hidden') {
                    confidence = 1.0;
                    reason = 'Exact ID match';
                    return { element, confidence, reason, multipleMatches, blocked, blockedReason };
                } else {
                    confidence = 0.5;
                    reason = 'ID found but element may be hidden';
                }
            }
        }

        // 2. Fall back to text-based search
        if (confidence < 0.7 && step.target_hint) {
            const searchResult = this.findElementsByHint(step.target_hint);

            if (searchResult.matches.length === 1) {
                element = searchResult.matches[0].element;

                // SAFETY CHECK: Block sensitive fields
                if (element.type === 'password') {
                    return {
                        element: null,
                        confidence: 0,
                        reason: 'Sensitive field detected',
                        multipleMatches: false,
                        blocked: true,
                        blockedReason: 'This is a password field. For your security, I cannot interact with it directly. Please enter your password manually.'
                    };
                }

                confidence = Math.min(searchResult.matches[0].score / 100, 1.0);
                reason = 'Single text match';
            } else if (searchResult.matches.length > 1) {
                element = searchResult.matches[0].element;
                confidence = Math.min(searchResult.matches[0].score / 150, 0.6);
                reason = 'Multiple candidates found';
                multipleMatches = true;
            } else {
                element = null;
                confidence = 0;
                reason = 'No matching elements found';
            }
        }

        return { element, confidence, reason, multipleMatches };
    }

    findElementsByHint(hint) {
        if (!hint) return { matches: [] };

        const searchTerms = hint.toLowerCase().split(/\s+/).filter(t => t.length > 2);
        const selectors = 'a, button, input, select, textarea, [role="button"], label, [onclick]';
        const elements = document.querySelectorAll(selectors);

        const matches = [];

        for (const el of elements) {
            // Skip hidden elements
            if (el.offsetParent === null && el.type !== 'hidden') continue;

            // Get searchable text
            const text = (el.innerText || el.placeholder || el.ariaLabel || el.name || el.value || '').toLowerCase();

            // Calculate match score
            let score = 0;
            for (const term of searchTerms) {
                if (text.includes(term)) score += 10;
            }

            // Bonus for exact matches
            if (text.includes(hint.toLowerCase())) score += 50;

            // Bonus for visible, interactive elements
            if (el.tagName === 'BUTTON' || el.tagName === 'A' || el.type === 'submit') score += 5;

            // Only include if score > 0
            if (score > 0) {
                matches.push({ element: el, score, text: text.substring(0, 50) });
            }
        }

        // Sort by score descending
        matches.sort((a, b) => b.score - a.score);

        return { matches };
    }

    highlightElement(element) {
        // Clear any existing highlight
        this.clearHighlight();

        // Scroll element into view
        element.scrollIntoView({ behavior: 'smooth', block: 'center' });

        // Create highlight overlay
        const rect = element.getBoundingClientRect();
        const overlay = document.createElement('div');
        overlay.id = 'agent-highlight-overlay';
        overlay.innerHTML = `
            <div class="agent-highlight-box"></div>
            <div class="agent-highlight-label">Here!</div>
        `;

        // Inject styles if not already present
        if (!document.getElementById('agent-highlight-styles')) {
            const style = document.createElement('style');
            style.id = 'agent-highlight-styles';
            style.textContent = `
                #agent-highlight-overlay {
                    position: fixed;
                    pointer-events: none;
                    z-index: 2147483647;
                    transition: all 0.3s ease;
                }
                .agent-highlight-box {
                    position: absolute;
                    border: 3px solid #6366f1;
                    border-radius: 8px;
                    box-shadow: 0 0 0 4px rgba(99, 102, 241, 0.3), 0 0 20px rgba(99, 102, 241, 0.4);
                    animation: agent-pulse 1.5s ease-in-out infinite;
                }
                .agent-highlight-label {
                    position: absolute;
                    top: -35px;
                    left: 50%;
                    transform: translateX(-50%);
                    background: linear-gradient(135deg, #6366f1, #8b5cf6);
                    color: white;
                    padding: 6px 14px;
                    border-radius: 20px;
                    font-size: 14px;
                    font-weight: 600;
                    box-shadow: 0 4px 12px rgba(99, 102, 241, 0.4);
                    white-space: nowrap;
                }
                @keyframes agent-pulse {
                    0%, 100% { box-shadow: 0 0 0 4px rgba(99, 102, 241, 0.3), 0 0 20px rgba(99, 102, 241, 0.4); }
                    50% { box-shadow: 0 0 0 8px rgba(99, 102, 241, 0.2), 0 0 30px rgba(99, 102, 241, 0.6); }
                }
            `;
            document.head.appendChild(style);
        }

        document.body.appendChild(overlay);

        // Position the overlay
        const updatePosition = () => {
            const r = element.getBoundingClientRect();
            overlay.style.top = (r.top - 4) + 'px';
            overlay.style.left = (r.left - 4) + 'px';

            const box = overlay.querySelector('.agent-highlight-box');
            box.style.width = (r.width + 8) + 'px';
            box.style.height = (r.height + 8) + 'px';
        };
        updatePosition();

        // Update position on scroll/resize
        this.highlightUpdateHandler = updatePosition;
        window.addEventListener('scroll', updatePosition, true);
        window.addEventListener('resize', updatePosition);

        // Auto-remove after 10 seconds
        this.highlightTimeout = setTimeout(() => this.clearHighlight(), 10000);
    }

    clearHighlight() {
        const overlay = document.getElementById('agent-highlight-overlay');
        if (overlay) overlay.remove();

        const auto = document.getElementById('agent-auto-highlight');
        if (auto) auto.remove();

        if (this.highlightUpdateHandler) {
            window.removeEventListener('scroll', this.highlightUpdateHandler, true);
            window.removeEventListener('resize', this.highlightUpdateHandler);
        }

        if (this.highlightTimeout) {
            clearTimeout(this.highlightTimeout);
        }
    }

    formatAction(action) {
        const actions = {
            'click': '👆 Click',
            'type': '⌨️ Type',
            'scroll': '📜 Scroll',
            'wait': '⏳ Wait',
            'navigate': '🔗 Go to',
            'select': '📋 Select',
            'check': '☑️ Check'
        };
        return actions[action?.toLowerCase()] || `▶️ ${action || 'Do'}`;
    }

    advanceStep() {
        const finishedStep = this.currentRoadmap?.[this.currentStepIndex];
        if (finishedStep) {
            this.completedStepHistory.push(`${finishedStep.action}: ${finishedStep.target_hint}`);
        }

        this.currentStepIndex++;

        if (this.currentStepIndex < this.currentRoadmap.length) {
            const remainingSteps = this.currentRoadmap.slice(this.currentStepIndex);
            const change = this.hasSignificantDomOrUrlChange(remainingSteps);
            if (change.changed && this.triggerReplan({ reason: change.reason, failed: false })) {
                return;
            }

            this.renderStepper(this.currentRoadmap, this.currentStepIndex);
            this.showToast(`Step ${this.currentStepIndex} done! Moving to next...`);
            this.showCurrentStep();

            // Update backend state
            try { chrome.runtime.sendMessage({ type: "UPDATE_STEP", payload: this.currentStepIndex }); } catch (e) { }
        } else {
            // Cleanup auto-advance listener
            if (this._autoAdvanceCleanup) {
                this._autoAdvanceCleanup();
                this._autoAdvanceCleanup = null;
            }

            this.clearHighlight();
            this.addMessage('agent', "🎉 <b>Awesome!</b> You've completed all the steps. Great job!", true);
            this.showToast("All done!");

            // Clear stepper
            const stepper = this.shadow.querySelector('.stepper-container');
            if (stepper) stepper.remove();

            // Reset state
            try { chrome.runtime.sendMessage({ type: "RESET_TASK" }); } catch (e) { }
        }
    }

    renderStepper(roadmap, currentStepIndex) {
        const existing = this.shadow.querySelector('.stepper-container');
        if (existing) existing.remove();

        if (!roadmap || roadmap.length === 0) return;

        const stepperDetails = document.createElement('div');
        stepperDetails.className = 'stepper-container';
        stepperDetails.style.cssText = 'padding: 12px 16px; background: linear-gradient(135deg, #f0f4ff 0%, #e8f0fe 100%); border-bottom: 1px solid #c7d2fe;';

        stepperDetails.innerHTML = `
            <div style="font-size: 11px; font-weight: 700; color: #4338ca; text-transform: uppercase; letter-spacing: 0.5px;">
                Progress: Step ${currentStepIndex + 1} of ${roadmap.length}
            </div>
            <div style="display: flex; gap: 4px; height: 6px; margin-top: 8px; background: #e2e8f0; border-radius: 3px; overflow: hidden;">
                <div style="width: ${((currentStepIndex + 1) / roadmap.length) * 100}%; background: linear-gradient(90deg, #6366f1, #8b5cf6); border-radius: 3px; transition: width 0.3s ease;"></div>
            </div>
        `;
        const header = this.shadow.querySelector('.sidebar-header');
        header.insertAdjacentElement('afterend', stepperDetails);
    }
    setStatus(state) {
        const dot = this.shadow.getElementById('status-dot');
        if (dot) dot.className = `status-dot ${state}`;
    }

    // --- PERSISTENCE: Remember mission across page loads ---
    async restoreState() {
        chrome.runtime.sendMessage({ type: "GET_STATE" }, (state) => {
            if (chrome.runtime.lastError) return;

            if (state && state.isActive && state.roadmap && state.roadmap.length > 0) {
                this.toggle(true);
                this.currentRoadmap = state.roadmap;
                this.currentStepIndex = state.currentStep || 0;
                this.currentGoal = state.goal || '';

                if (this.currentStepIndex < this.currentRoadmap.length) {
                    this.addMessage('agent', `🔄 <b>Welcome back!</b> Continuing from Step ${this.currentStepIndex + 1} of ${state.roadmap.length}.`, true);
                    this.addMessage('agent', `🎯 Goal: <b>${this.escapeHtml(state.goal)}</b>`, true);
                    this.renderStepper(state.roadmap, this.currentStepIndex);
                    this.showCurrentStep();
                }
            }
        });
    }

    guideNextStep() {
        if (this.currentRoadmap && this.currentStepIndex < this.currentRoadmap.length) {
            const step = this.currentRoadmap[this.currentStepIndex];
            const actionLabel = this.formatAction(step.action);
            this.addMessage('agent', `Current step: <b>${this.escapeHtml(actionLabel)}</b> ${this.escapeHtml(step.target_hint)}`, true);
        } else {
            this.addMessage('agent', "No active task. Ask me something to get started.");
        }
    }

    // --- CAPABILITY DISCOVERY MODE ---
    analyzePageCapabilities() {
        this.setStatus('thinking');

        // Gather page information
        const title = document.title || 'Untitled Page';
        const buttons = document.querySelectorAll('button, [role="button"], input[type="submit"], input[type="button"]');
        const links = document.querySelectorAll('a[href]');
        const forms = document.querySelectorAll('form');
        const inputs = document.querySelectorAll('input:not([type="hidden"]):not([type="submit"]):not([type="button"]), textarea, select');

        // Detect page purpose
        let pagePurpose = this.detectPagePurpose();

        // Extract primary actions
        const primaryActions = this.extractPrimaryActions();
        const secondaryActions = this.extractSecondaryActions();
        const formDescriptions = this.extractFormDescriptions();

        // Build capability summary
        let html = `
            <div class="plan-card" style="max-height: 400px; overflow-y: auto;">
                <div class="plan-title">Page Overview</div>
                <div style="margin: 12px 0; font-size: 14px; color: #2E2E2E; line-height: 1.6;">
                    ${this.escapeHtml(pagePurpose)}
                </div>
        `;

        if (primaryActions.length > 0) {
            html += `
                <div style="margin-top: 14px;">
                    <div style="font-weight: 600; color: #4E342E; font-size: 13px; margin-bottom: 8px;">Primary Actions Available</div>
                    <ul style="margin: 0; padding-left: 18px; font-size: 13px; color: #2E2E2E; line-height: 1.7;">
                        ${primaryActions.map(a => `<li>${this.escapeHtml(a)}</li>`).join('')}
                    </ul>
                </div>
            `;
        }

        if (secondaryActions.length > 0) {
            html += `
                <div style="margin-top: 14px;">
                    <div style="font-weight: 600; color: #6D4C41; font-size: 13px; margin-bottom: 8px;">Other Options</div>
                    <ul style="margin: 0; padding-left: 18px; font-size: 13px; color: #6B6B6B; line-height: 1.7;">
                        ${secondaryActions.map(a => `<li>${this.escapeHtml(a)}</li>`).join('')}
                    </ul>
                </div>
            `;
        }

        if (formDescriptions.length > 0) {
            html += `
                <div style="margin-top: 14px;">
                    <div style="font-weight: 600; color: #4E342E; font-size: 13px; margin-bottom: 8px;">Forms on This Page</div>
                    <ul style="margin: 0; padding-left: 18px; font-size: 13px; color: #2E2E2E; line-height: 1.7;">
                        ${formDescriptions.map(f => `<li>${this.escapeHtml(f)}</li>`).join('')}
                    </ul>
                </div>
            `;
        }

        html += `</div>`;

        this.addMessage('agent', html, true);
        this.setStatus('ready');
    }

    detectPagePurpose() {
        const title = document.title || '';
        const h1 = document.querySelector('h1')?.innerText || '';
        const forms = document.querySelectorAll('form');
        const inputs = document.querySelectorAll('input:not([type="hidden"])');

        // --- EXPANDED PAGE CONTEXT SIGNALS ---
        const contextSignals = this.extractPageContextSignals();
        const allContext = (title + ' ' + h1 + ' ' + contextSignals.breadcrumb + ' ' + contextSignals.urlContext + ' ' + contextSignals.helperText).toLowerCase();

        // Detect based on common patterns with enhanced context
        if (allContext.includes('login') || allContext.includes('sign in') || allContext.includes('signin')) {
            return `This appears to be a login page where you can access your account.`;
        }
        if (allContext.includes('register') || allContext.includes('sign up') || allContext.includes('signup') || allContext.includes('create account')) {
            return `This appears to be a registration page for creating a new account.`;
        }
        if (allContext.includes('search') || document.querySelector('input[type="search"]')) {
            return `This page has search functionality to help you find content.`;
        }
        if (allContext.includes('checkout') || allContext.includes('payment') || allContext.includes('billing')) {
            return `This appears to be a checkout or payment page.`;
        }
        if (allContext.includes('dashboard') || allContext.includes('overview') || allContext.includes('home')) {
            return `This is a dashboard or home page showing an overview of information.`;
        }
        if (allContext.includes('settings') || allContext.includes('preferences') || allContext.includes('configuration')) {
            return `This is a settings or configuration page.`;
        }
        if (allContext.includes('profile') || allContext.includes('account')) {
            return `This is a user profile or account management page.`;
        }
        if (allContext.includes('report') || allContext.includes('analytics') || allContext.includes('statistics')) {
            return `This page displays reports or analytical data.`;
        }
        if (allContext.includes('admin') || allContext.includes('manage')) {
            return `This appears to be an administrative or management page.`;
        }

        // Use breadcrumb path if available
        if (contextSignals.breadcrumb) {
            return `This is a page in the "${contextSignals.breadcrumb}" section.`;
        }

        // Use URL-derived context
        if (contextSignals.urlContext) {
            return `This appears to be a ${contextSignals.urlContext} page.`;
        }

        // Fallback detection
        if (forms.length > 0 && inputs.length > 3) {
            return `This page contains a form for entering information.`;
        }
        if (title) {
            return `This is a page titled "${title}".`;
        }
        return `This is a web page with interactive content.`;
    }

    extractPageContextSignals() {
        const signals = {
            urlContext: '',
            breadcrumb: '',
            helperText: ''
        };

        // --- URL PATH SEGMENTS ---
        try {
            const path = window.location.pathname;
            const segments = path.split('/').filter(s => s && s.length > 1);

            // Extract meaningful segments (skip IDs, hashes)
            const meaningfulSegments = segments.filter(s => {
                // Skip numeric IDs and short codes
                if (/^\d+$/.test(s)) return false;
                if (s.length < 3) return false;
                if (/^[a-f0-9-]{20,}$/i.test(s)) return false; // UUIDs
                return true;
            });

            if (meaningfulSegments.length > 0) {
                // Clean up segment names (replace dashes/underscores with spaces)
                signals.urlContext = meaningfulSegments
                    .slice(-2) // Last 2 segments are most relevant
                    .map(s => s.replace(/[-_]/g, ' '))
                    .join(' > ');
            }
        } catch (e) { }

        // --- BREADCRUMB NAVIGATION ---
        const breadcrumbSelectors = [
            'nav[aria-label*="breadcrumb"]',
            '.breadcrumb',
            '.breadcrumbs',
            '[class*="breadcrumb"]',
            'ol.breadcrumb',
            'ul.breadcrumb'
        ];

        for (const selector of breadcrumbSelectors) {
            const breadcrumb = document.querySelector(selector);
            if (breadcrumb) {
                const items = breadcrumb.querySelectorAll('li, a, span');
                const crumbs = [];
                items.forEach(item => {
                    const text = item.innerText?.trim();
                    if (text && text.length > 1 && text.length < 30 && !crumbs.includes(text)) {
                        crumbs.push(text);
                    }
                });
                if (crumbs.length > 0) {
                    signals.breadcrumb = crumbs.slice(-3).join(' > '); // Last 3 crumbs
                    break;
                }
            }
        }

        // --- HELPER TEXT NEAR HEADINGS ---
        const h1 = document.querySelector('h1');
        if (h1) {
            // Check next sibling for description
            const nextEl = h1.nextElementSibling;
            if (nextEl && (nextEl.tagName === 'P' || nextEl.tagName === 'DIV')) {
                const text = nextEl.innerText?.trim();
                if (text && text.length > 10 && text.length < 200) {
                    signals.helperText = text;
                }
            }

            // Check for subtitle within h1's parent
            const parent = h1.parentElement;
            if (parent) {
                const subtitle = parent.querySelector('.subtitle, .description, .helper-text, [class*="subtitle"], [class*="description"]');
                if (subtitle) {
                    signals.helperText = subtitle.innerText?.trim() || signals.helperText;
                }
            }
        }

        return signals;
    }

    // --- AUTO MODE EXECUTOR (SILENT EXECUTOR) ---

    // Main entry point for auto mode execution
    async processAutoModeActions(roadmap) {
        // Mode is already verified by handlePlanResponse before calling this

        // Prepare and classify actions
        const preparedActions = this.prepareActionsForAuto(roadmap);

        if (preparedActions.length === 0) {
            this.addMessage('agent', 'No actions found for this request.');
            return;
        }

        // Classify the task tier
        const tier = this.classifyTaskTier(preparedActions);

        switch (tier) {
            case 1:
                // TIER 1: Simple & Safe - Execute immediately, no preview
                await this.executeTier1(preparedActions[0]);
                break;
            case 2:
                // TIER 2: Critical - Show concise preview, ask permission
                this.showTier2Preview(preparedActions);
                break;
            case 3:
                // TIER 3: Blocked - Explain and fall back to Guide mode
                this.handleTier3Blocked(preparedActions);
                break;
        }
    }

    classifyTaskTier(actions) {
        // Check for blocked actions first (TIER 3)
        const hasBlocked = actions.some(a => a.blocked);
        if (hasBlocked) return 3;

        // Check for Tier 1: Single, safe, high-confidence navigation
        if (actions.length === 1) {
            const action = actions[0];
            const actionType = action.action.toLowerCase();
            const safeNavActions = ['click', 'open', 'go', 'navigate', 'scroll', 'expand', 'show'];

            const isSimpleNav = safeNavActions.some(a => actionType.includes(a));
            const isHighConfidence = action.confidence >= this.autoModeConfidenceThreshold;
            const isSafe = action.safe && !action.blocked;

            if (isSimpleNav && isHighConfidence && isSafe) {
                return 1;
            }
        }

        // Check for form fills or multiple actions (TIER 2)
        const hasFill = actions.some(a => {
            const type = a.action.toLowerCase();
            return type.includes('fill') || type.includes('type') || type.includes('enter');
        });
        const hasMultiple = actions.length > 1;
        const hasLowConfidence = actions.some(a => a.confidence < this.autoModeConfidenceThreshold);

        if (hasFill || hasMultiple || hasLowConfidence) {
            return 2;
        }

        // Default to Tier 2 for safety
        return 2;
    }

    async executeTier1(action) {
        const targetDesc = action.target || action.description;

        // Brief status (1 line before)
        this.addMessage('agent', `Opening ${targetDesc}...`);

        // Capture current state for verification
        const prevUrl = window.location.href;
        const prevTitle = document.title;

        // Execute the action
        const success = await this.executeAutoAction(action);

        if (!success) {
            if (!this.isReplanning) {
                const replanned = this.triggerReplan({ reason: `Step failed for "${targetDesc}"`, failed: true });
                if (!replanned) {
                    this.provideFailureGuidance(targetDesc);
                }
            }
            return;
        }

        this.completedStepHistory.push(`${action.action}: ${targetDesc}`);

        // Wait for potential page change
        await this.delay(800);

        // Verify execution
        const verified = this.verifyExecution(prevUrl, prevTitle, targetDesc);

        if (verified) {
            // Brief success (1 line after) - no emojis
            this.addMessage('agent', 'Done.');
        } else {
            // Strict verification check failed (Phase 2)
            this.addMessage('agent', 'The action didn’t complete as expected.');
            const replanned = this.triggerReplan({ reason: `Action "${targetDesc}" did not update the page`, failed: true });
            if (!replanned) {
                this.provideFailureGuidance(targetDesc);
            }
        }
    }

    verifyExecution(prevUrl, prevTitle, targetDesc) {
        const currentUrl = window.location.href;
        const currentTitle = document.title;

        // Check for URL change
        if (currentUrl !== prevUrl) {
            return true;
        }

        // Check for title change
        if (currentTitle !== prevTitle) {
            return true;
        }

        // Check for expected heading or content
        const h1 = document.querySelector('h1')?.innerText?.toLowerCase() || '';
        const targetLower = targetDesc.toLowerCase();
        if (h1.includes(targetLower) || targetLower.includes(h1)) {
            return true;
        }

        // Check for modal/panel appearance
        const modals = document.querySelectorAll('[class*="modal"]:not([style*="display: none"]), [class*="drawer"]:not([style*="display: none"])');
        if (modals.length > 0) {
            return true;
        }

        return false;
    }

    provideFailureGuidance(targetDesc) {
        // Phase 5: Intelligent Fallback Analysis
        const analysis = this.analyzePageForGuidance(targetDesc);

        const promptId = `guidance-${this.instanceId}`;
        const html = `
            <div class="plan-card" id="${promptId}" style="border-left: 2px solid #D32F2F; padding: 12px; background: #FFF5F5;">
                <div style="font-size: 13px; color: #B71C1C; margin-bottom: 8px;">
                    <b>I couldn't complete that automatically.</b>
                </div>
                <div style="font-size: 12px; color: #4E342E; margin-bottom: 10px; line-height: 1.4;">
                    ${analysis.guidance}
                </div>
                <div style="display: flex; gap: 8px;">
                     <button class="action-btn" id="guide-mode-${this.instanceId}" style="flex: 1; background: #FFF; border: 1px solid #B71C1C; color: #B71C1C;">Switch to Guide Mode</button>
                     <button class="action-btn" id="dismiss-guide-${this.instanceId}" style="flex: 1; background: transparent; border: none; color: #9E9E9E;">Dismiss</button>
                </div>
            </div>
        `;

        this.addMessage('agent', html, true);

        setTimeout(() => {
            const guideBtn = this.shadow.getElementById(`guide-mode-${this.instanceId}`);
            const dismissBtn = this.shadow.getElementById(`dismiss-guide-${this.instanceId}`);
            const prompt = this.shadow.getElementById(promptId);

            if (guideBtn) {
                guideBtn.onclick = () => {
                    if (prompt) prompt.remove();
                    this.switchMode('instructions');
                    this.addMessage('agent', 'Switched to Guide Mode. Use the highlighter to show me what to do.');
                };
            }
            if (dismissBtn) {
                dismissBtn.onclick = () => {
                    if (prompt) prompt.remove();
                };
            }
        }, 100);
    }

    analyzePageForGuidance(intent) {
        let guidance = "I couldn't locate the exact element. ";
        const lowerIntent = intent.toLowerCase();

        // Check for User/Profile Menu
        if (lowerIntent.includes('profile') || lowerIntent.includes('account') || lowerIntent.includes('login') || lowerIntent.includes('sign in')) {
            const userMenu = document.querySelector('[aria-label*="profile"], [aria-label*="account"], .avatar, img[alt*="profile"], [class*="user-menu"]');
            if (userMenu) {
                const rect = userMenu.getBoundingClientRect();
                const position = rect.left > window.innerWidth / 2 ? 'top right' : 'top left';
                guidance += `However, I see a <b>user menu icon at the ${position}</b>. Try opening that first.`;
                this.highlightElement(userMenu, '#EF5350');
                return { guidance };
            }
        }

        // Check for Navigation Bar
        const nav = document.querySelector('nav, [role="navigation"], header');
        if (nav && (lowerIntent.includes('home') || lowerIntent.includes('menu') || lowerIntent.includes('category'))) {
            guidance += "Please check the <b>main navigation bar at the top</b> for this link.";
            this.highlightElement(nav, '#EF5350');
            return { guidance };
        }

        // Check for Search
        if (lowerIntent.includes('search') || lowerIntent.includes('find')) {
            const searchInput = document.querySelector('input[type="search"], [role="search"] input, [placeholder*="search"]');
            if (searchInput) {
                guidance += "There is a <b>search bar</b> visible. You can try searching instead.";
                this.highlightElement(searchInput, '#EF5350');
                return { guidance };
            }
        }

        // Check for Sidebar
        const sidebar = document.querySelector('aside, .sidebar, [class*="sidebar"]');
        if (sidebar && (lowerIntent.includes('setting') || lowerIntent.includes('tool'))) {
            guidance += "Look in the <b>sidebar</b> for settings or tools.";
            this.highlightElement(sidebar, '#EF5350');
            return { guidance };
        }

        // Default generic
        guidance += "Please try simpler steps or switch to Guide Mode to show me.";
        return { guidance };
    }

    showTier2Preview(actions) {
        const safeActions = actions.filter(a => a.safe);

        if (safeActions.length === 0) {
            this.handleTier3Blocked(actions);
            return;
        }

        // Concise preview for Tier 2
        const firstVal = safeActions[0]?.value;
        const firstSuffix = firstVal ? ` with "${firstVal}"` : '';
        let previewText = safeActions.length === 1
            ? `I'll ${safeActions[0].action} "${safeActions[0].target}"${firstSuffix}.`
            : `I'll perform ${safeActions.length} actions.`;

        const html = `
            <div class="plan-card" style="border-left: 2px solid #C9A24D; padding: 12px;">
                <div style="font-size: 13px; color: #2E2E2E; margin-bottom: 10px;">${this.escapeHtml(previewText)}</div>
                <div style="display: flex; gap: 8px;">
                    <button class="action-btn" id="tier2-approve-${this.instanceId}" style="flex: 1; background: #4E342E; color: white;">Proceed</button>
                    <button class="action-btn" id="tier2-cancel-${this.instanceId}" style="flex: 0; padding: 8px 16px; background: transparent; border: 1px solid #E0D6D1;">Cancel</button>
                </div>
            </div>
        `;

        this.addMessage('agent', html, true);
        this.autoExecutor.pendingActions = safeActions;

        setTimeout(() => {
            const approveBtn = this.shadow.getElementById(`tier2-approve-${this.instanceId}`);
            const cancelBtn = this.shadow.getElementById(`tier2-cancel-${this.instanceId}`);

            if (approveBtn) {
                approveBtn.onclick = async () => {
                    this.autoExecutor.consentGiven = true;
                    await this.executeTier2Actions();
                };
            }
            if (cancelBtn) {
                cancelBtn.onclick = () => {
                    this.addMessage('agent', 'Cancelled.');
                    this.autoExecutor.pendingActions = [];
                };
            }
        }, 50);
    }

    async executeTier2Actions() {
        const actions = [...this.autoExecutor.pendingActions];
        this.autoExecutor.pendingActions = [];
        this.autoExecutor.isRunning = true;
        this.updateAutoControlsUI();

        for (let i = 0; i < actions.length; i++) {
            if (!this.autoExecutor.isRunning) break;
            const action = actions[i];
            const success = await this.executeAutoAction(action);

            if (!success) {
                this.addMessage('agent', `Could not complete: ${action.target}.`);
                this.autoExecutor.isRunning = false;
                this.autoExecutor.consentGiven = false;
                this.updateAutoControlsUI();
                if (!this.isReplanning) {
                    this.triggerReplan({ reason: `Could not complete "${action.target}"`, failed: true });
                }
                return;
            }

            this.autoExecutor.executedActions.push(action);
            this.completedStepHistory.push(`${action.action}: ${action.target}`);
            await this.delay(500);

            if (i + 1 < actions.length) {
                const remainingSteps = actions.slice(i + 1).map(a => a.originalStep);
                const change = this.hasSignificantDomOrUrlChange(remainingSteps);
                if (change.changed) {
                    this.autoExecutor.isRunning = false;
                    this.autoExecutor.consentGiven = false;
                    this.updateAutoControlsUI();
                    this.triggerReplan({ reason: change.reason, failed: false });
                    return;
                }
            }
        }

        this.addMessage('agent', 'Done.');
        this.autoExecutor.isRunning = false;
        this.autoExecutor.executedActions = [];
        this.autoExecutor.consentGiven = false;
        this.updateAutoControlsUI();
    }

    handleTier3Blocked(actions) {
        const blocked = actions.filter(a => a.blocked);
        const action = blocked[0] || actions[0];

        // Stay in Auto mode but provide Human-in-Loop guidance
        const reason = action?.blockReason || 'This action requires manual input';
        const target = action?.target || 'this action';

        // Provide intelligent guidance instead of just refusing
        const html = `
            <div class="plan-card" style="border-left: 2px solid #C9A24D; padding: 12px;">
                <div style="font-size: 13px; color: #2E2E2E; margin-bottom: 8px;">
                    ${this.escapeHtml(reason)}. Here's how to do it manually:
                </div>
                <div style="font-size: 12px; color: #4E342E; margin-bottom: 8px; padding: 8px; background: #F5F0ED; border-radius: 4px;">
                    1. Locate "${this.escapeHtml(target)}" on the page<br>
                    2. Click on it directly<br>
                    3. Complete any required fields
                </div>
                <div style="font-size: 11px; color: #6D4C41;">
                    I'll stay in Auto mode for your next request.
                </div>
            </div>
        `;

        this.addMessage('agent', html, true);
        // Do NOT switch modes - stay in Auto
    }

    prepareActionsForAuto(roadmap) {
        const automatable = [];

        roadmap.forEach((step, index) => {
            const action = step.action?.toLowerCase() || '';
            const target = step.target_hint || '';

            // Check if action is safe to automate
            const safety = this.checkActionSafety(action, target);

            automatable.push({
                index,
                originalStep: step,
                action: action,
                target: target,
                value: typeof step.value === 'string' ? step.value : null,
                description: step.description || step.reason || '',
                safe: safety.safe,
                blocked: safety.blocked,
                blockReason: safety.reason,
                confidence: safety.confidence
            });
        });

        return automatable;
    }

    checkActionSafety(action, target) {
        const result = {
            safe: true,
            blocked: false,
            reason: null,
            confidence: 0.8
        };

        // Check for blocked actions
        for (const blocked of this.autoModeBlockedActions) {
            if (action.includes(blocked)) {
                result.safe = false;
                result.blocked = true;
                result.reason = `"${blocked}" actions are not allowed in auto mode`;
                return result;
            }
        }

        // Check for sensitive fields
        for (const sensitive of this.autoModeSensitiveFields) {
            if (target.toLowerCase().includes(sensitive)) {
                result.safe = false;
                result.blocked = true;
                result.reason = `Cannot interact with ${sensitive} fields`;
                return result;
            }
        }

        // Check action type
        const safeActions = ['click', 'scroll', 'navigate', 'open', 'expand', 'focus', 'select', 'switch'];
        const fillActions = ['type', 'fill', 'enter', 'input'];

        if (safeActions.some(a => action.includes(a))) {
            result.confidence = 0.9;
        } else if (fillActions.some(a => action.includes(a))) {
            result.confidence = 0.75; // Slightly lower for fills
        } else if (action.includes('submit')) {
            result.safe = false;
            result.blocked = true;
            result.reason = 'Form submission is never automated';
        }

        return result;
    }

    async startAutoExecution() {
        if (!this.autoExecutor.consentGiven || this.autoExecutor.pendingActions.length === 0) {
            return;
        }

        this.autoExecutor.isRunning = true;
        this.autoExecutor.isPaused = false;
        this.autoExecutor.currentActionIndex = 0;

        this.addMessage('agent', 'Starting automation...');
        this.updateAutoControlsUI();

        await this.executeNextAction();
    }

    async executeNextAction() {
        if (!this.autoExecutor.isRunning || this.autoExecutor.isPaused) {
            return;
        }

        const actions = this.autoExecutor.pendingActions;
        const index = this.autoExecutor.currentActionIndex;

        if (index >= actions.length) {
            this.completeAutoExecution();
            return;
        }

        const action = actions[index];

        this.ensureFreshSnapshotBeforeStep();

        // Check confidence threshold
        if (action.confidence < this.autoModeConfidenceThreshold) {
            this.addMessage('agent', `Skipping "${action.target}" - confidence too low. Manual action required.`);
            this.autoExecutor.currentActionIndex++;
            await this.executeNextAction();
            return;
        }

        // Execute the action
        const success = await this.executeAutoAction(action);

        if (success) {
            this.autoExecutor.executedActions.push(action);
            this.completedStepHistory.push(`${action.action}: ${action.target}`);
            this.addMessage('agent', `Completed: ${this.formatActionName(action.action)} "${action.target}"`);
        } else {
            this.addMessage('agent', `Could not complete: ${action.target}. You may need to do this manually.`);
            if (!this.autoExecutor.isPaused && !this.isReplanning) {
                this.stopAutoExecution();
                this.triggerReplan({ reason: `Could not complete "${action.target}"`, failed: true });
                return;
            }
        }

        this.autoExecutor.currentActionIndex++;

        // Wait between actions
        await this.delay(500);

        if (this.autoExecutor.currentActionIndex < actions.length) {
            const remainingSteps = actions.slice(this.autoExecutor.currentActionIndex).map(a => a.originalStep);
            const change = this.hasSignificantDomOrUrlChange(remainingSteps);
            if (change.changed) {
                this.stopAutoExecution();
                this.triggerReplan({ reason: change.reason, failed: false });
                return;
            }
        }

        if (this.autoExecutor.stepByStep) {
            this.showStepByStepContinue();
        } else {
            await this.executeNextAction();
        }
    }

    isSafeAutoTargetElement(element, actionType = '', targetHint = '') {
        if (!element || this.isExtensionNode(element)) {
            return { safe: false, reason: 'Invalid target element' };
        }

        const elType = (element.type || '').toLowerCase();
        if (elType === 'password') {
            return { safe: false, reason: 'Password fields are never automated' };
        }
        if (elType === 'hidden') {
            return { safe: false, reason: 'Hidden fields are not automated' };
        }
        if (elType === 'submit') {
            return { safe: false, reason: 'Form submission is never automated' };
        }

        const fieldMeta = [
            element.getAttribute?.('name') || '',
            element.id || '',
            element.getAttribute?.('placeholder') || '',
            element.getAttribute?.('aria-label') || '',
            element.getAttribute?.('autocomplete') || '',
            targetHint || ''
        ].join(' ').toLowerCase();

        const extraSensitive = [...this.autoModeSensitiveFields, 'cc-number', 'cc-csc', 'one-time-code'];
        for (const sensitive of extraSensitive) {
            if (fieldMeta.includes(sensitive)) {
                return { safe: false, reason: `Cannot interact with ${sensitive} fields` };
            }
        }

        const actionSafety = this.checkActionSafety((actionType || '').toLowerCase(), targetHint || fieldMeta);
        if (!actionSafety.safe || actionSafety.blocked) {
            return { safe: false, reason: actionSafety.reason || 'Blocked by safety policy' };
        }

        return { safe: true };
    }

    resolveAutoActionTarget(action) {
        const target = action.target || '';
        const step = action.originalStep;

        // 1. Resolve by exact step.target_id first
        if (step && step.target_id) {
            const escapedId = (typeof CSS !== 'undefined' && typeof CSS.escape === 'function')
                ? CSS.escape(String(step.target_id))
                : String(step.target_id).replace(/["\\]/g, '\\$&');
            const exactEl = document.querySelector(`[data-agent-id="${escapedId}"]`);
            if (exactEl && this.isElementVisible(exactEl) && !this.isExtensionNode(exactEl)) {
                const safety = this.isSafeAutoTargetElement(exactEl, action.action, target);
                if (!safety.safe) {
                    return {
                        element: null,
                        score: 0,
                        blocked: true,
                        blockReason: safety.reason,
                        evidence: 'Blocked by safety check',
                        candidates: []
                    };
                }
                return {
                    element: exactEl,
                    score: 1.0,
                    blocked: false,
                    evidence: 'Exact target_id match',
                    candidates: []
                };
            }
        }

        // 2. Fall back to description search across buttons, links, inputs, textareas, and selects
        const findings = this.findElementByDescription(target);
        if (findings.element) {
            const safety = this.isSafeAutoTargetElement(findings.element, action.action, target);
            if (!safety.safe) {
                return {
                    element: null,
                    score: 0,
                    blocked: true,
                    blockReason: safety.reason,
                    evidence: 'Blocked by safety check',
                    candidates: []
                };
            }
        }
        return findings;
    }

    setElementValueWithEvents(element, rawValue) {
        if (!element || rawValue === null || rawValue === undefined) return false;
        if ((element.type || '').toLowerCase() === 'password') return false;

        const value = String(rawValue);
        const tag = element.tagName;

        if (tag === 'SELECT') {
            const lowerTarget = value.toLowerCase().trim();
            const matchedOption = Array.from(element.options || []).find(opt =>
                (opt.value || '').toLowerCase().trim() === lowerTarget ||
                (opt.text || '').toLowerCase().trim() === lowerTarget ||
                (opt.text || '').toLowerCase().includes(lowerTarget)
            );
            if (!matchedOption) return false;

            const selectProto = typeof HTMLSelectElement !== 'undefined' ? HTMLSelectElement.prototype : null;
            const nativeSetter = selectProto && Object.getOwnPropertyDescriptor(selectProto, 'value')?.set;
            if (nativeSetter) {
                nativeSetter.call(element, matchedOption.value);
            } else {
                element.value = matchedOption.value;
            }
            element.dispatchEvent(new Event('input', { bubbles: true }));
            element.dispatchEvent(new Event('change', { bubbles: true }));
            return true;
        }

        if (tag === 'INPUT' || tag === 'TEXTAREA') {
            const proto = tag === 'TEXTAREA'
                ? (typeof HTMLTextAreaElement !== 'undefined' ? HTMLTextAreaElement.prototype : null)
                : (typeof HTMLInputElement !== 'undefined' ? HTMLInputElement.prototype : null);
            const nativeSetter = proto && Object.getOwnPropertyDescriptor(proto, 'value')?.set;

            if (typeof element.focus === 'function') {
                element.focus();
            }
            if (nativeSetter) {
                nativeSetter.call(element, value);
            } else {
                element.value = value;
            }
            element.dispatchEvent(new Event('input', { bubbles: true }));
            element.dispatchEvent(new Event('change', { bubbles: true }));
            return true;
        }

        return false;
    }

    performAutoElementAction(element, action) {
        const actionType = (typeof action === 'string' ? action : action?.action || '').toLowerCase();
        const targetHint = typeof action === 'string' ? '' : (action?.target || '');
        const safety = this.isSafeAutoTargetElement(element, actionType, targetHint);
        if (!safety.safe) {
            return { executed: false, blocked: true, reason: safety.reason };
        }

        const actionValue = typeof action === 'string'
            ? null
            : (action?.value ?? action?.originalStep?.value ?? null);

        if (['type', 'fill', 'enter', 'input'].some(k => actionType.includes(k))) {
            if (actionValue === null || actionValue === undefined || actionValue === '') {
                return { executed: false, blocked: false, reason: 'No input value provided' };
            }
            const ok = this.setElementValueWithEvents(element, actionValue);
            return { executed: ok, blocked: false };
        }

        if (actionType.includes('select')) {
            if (element.tagName === 'SELECT') {
                if (actionValue === null || actionValue === undefined || actionValue === '') {
                    return { executed: false, blocked: false, reason: 'No option value provided' };
                }
                const ok = this.setElementValueWithEvents(element, actionValue);
                return { executed: ok, blocked: false };
            }
            element.click();
            return { executed: true, blocked: false };
        }

        if (actionType.includes('scroll')) {
            element.scrollIntoView({ behavior: 'smooth', block: 'center' });
            return { executed: true, blocked: false };
        }

        if (actionType.includes('focus')) {
            element.focus();
            return { executed: true, blocked: false };
        }

        element.click();
        return { executed: true, blocked: false };
    }

    async executeAutoAction(action) {
        try {
            const actionType = action.action.toLowerCase();
            const target = action.target;

            // PHASE 8: REQUIRED GATE CHECK
            const gate = this.detectRequiredGate();
            if (gate.detected) {
                this.stopAutoExecution();
                this.addMessage('agent', `
                    <div style="background: linear-gradient(135deg, #FFF9C4, #FFF59D); border-left: 3px solid #FBC02D; padding: 12px; border-radius: 8px;">
                        <div style="font-weight: 700; color: #F57F17; margin-bottom: 6px;">🚧 Manual Intervention Required</div>
                        <div style="font-size: 13px; color: #4E342E;">
                            <b>I paused because:</b> ${this.escapeHtml(gate.reason)}<br><br>
                            This is a <b>${this.escapeHtml(gate.type)}</b> step that requires your direct attention. I cannot automate this for security reasons.<br>
                            <div style="margin-top: 8px; font-size: 11px; color: #666;">Completing this manually will restore normal operation.</div>
                        </div>
                    </div>
                `, true);
                return false;
            }

            // Resolve via target_id first, then description search
            const findings = this.resolveAutoActionTarget(action);
            if (findings.blocked) {
                this.addMessage('agent', `
                    <div style="background: linear-gradient(135deg, #fef2f2, #fee2e2); border-left: 3px solid #ef4444; padding: 12px; border-radius: 8px;">
                        <div style="font-weight: 700; color: #dc2626; margin-bottom: 6px;">🔐 Protected Action</div>
                        <div style="font-size: 13px; color: #7f1d1d;">${this.escapeHtml(findings.blockReason || 'Blocked by safety policy')}</div>
                    </div>
                `, true);
                return false;
            }

            // EXECUTION GATE
            if (!findings.element || findings.score < 0.7 || !findings.evidence) {

                // PHASE 7: CONTEXT MISMATCH CHECK (Fatal Error)
                const mismatch = this.checkContextMismatch(action.originalStep || { target_hint: target, action: actionType });
                if (mismatch) {
                    this.stopAutoExecution();
                    this.addMessage('agent', `
                        <div style="background: linear-gradient(135deg, #FFF5F5, #FFEBEB); border-left: 3px solid #D32F2F; padding: 12px; border-radius: 8px;">
                            <div style="font-weight: 700; color: #B71C1C; margin-bottom: 6px;">🛑 Auto-Mode Stopped</div>
                            <div style="font-size: 13px; color: #4E342E;">
                                <b>Context Mismatch Detected:</b><br>
                                I expected to find "<b>${this.escapeHtml(target)}</b>" on a <b>${this.escapeHtml(mismatch.expected)}</b>, but I see a <b>${this.escapeHtml(mismatch.currentType)}</b> page.<br><br>
                                <i>${this.escapeHtml(mismatch.reason)}</i>
                            </div>
                        </div>
                    `, true);
                    return false;
                }

                // PHASE 3: AMBIGUITY CHECK (Smart Clarification)
                if (findings.score >= 0.4 && findings.candidates && findings.candidates.length > 1) {
                    console.log(`[Auto Ambiguity] Score ${findings.score.toFixed(2)}, asking clarification`);
                    this.askForClarification(target, findings.candidates, action);
                    this.autoExecutor.isPaused = true;
                    return false;
                }

                console.warn(`[Auto Gate] Blocked action: Score ${findings.score.toFixed(2)} based on "${findings.evidence}"`);
                if (!this.triggerReplan({ reason: `Could not locate "${target}"`, failed: true })) {
                    this.transitionToFailureGuidance(target, `I couldn't find "${target}" confidently enough (Score: ${(findings.score * 100).toFixed(0)}%).`);
                }
                return false;
            }

            const element = findings.element;
            console.log(`[Auto Exec] Gate passed: ${findings.score.toFixed(2)} - ${findings.evidence}`);

            // Highlight element during action
            this.highlightAutoElement(element, '#C9A24D');

            const outcome = this.performAutoElementAction(element, action);
            setTimeout(() => this.clearHighlight(), 800);

            if (!outcome.executed) {
                if (outcome.reason) {
                    this.addMessage('agent', `${outcome.reason}. Please complete "${target}" manually.`);
                }
                return false;
            }

            return true;
        } catch (error) {
            console.error('Auto action failed:', error);
            return false;
        }
    }

    askForClarification(targetDesc, candidates, originalAction) {
        const promptId = `clarify-${this.instanceId}`;

        let candidatesHtml = '';
        // Take top 3 candidates
        candidates.slice(0, 3).forEach((cand, idx) => {
            candidatesHtml += `
                <button class="action-btn" id="clarify-opt-${idx}-${this.instanceId}" style="width: 100%; margin-bottom: 6px; text-align: left; font-size: 11px; padding: 6px 10px; background: #FFF; border: 1px solid #E0D6D1; color: #4E342E;">
                    ${idx + 1}. "${this.escapeHtml(cand.text)}" <span style="opacity: 0.6; font-size: 10px;">(Score: ${(cand.score * 10).toFixed(0)})</span>
                </button>
            `;
        });

        const html = `
            <div class="plan-card" id="${promptId}" style="border-left: 2px solid #C9A24D; padding: 12px;">
                <div style="font-size: 13px; color: #2E2E2E; margin-bottom: 8px;">
                    I found multiple options for "<b>${this.escapeHtml(targetDesc)}</b>". Which one?
                </div>
                <div style="margin-bottom: 8px;">
                    ${candidatesHtml}
                </div>
                <button class="action-btn" id="clarify-cancel-${this.instanceId}" style="background: transparent; border: none; color: #9E9E9E; font-size: 11px; width: 100%;">None of these / Cancel</button>
            </div>
        `;

        this.addMessage('agent', html, true);

        // Highlight candidates temporarily
        candidates.slice(0, 3).forEach(cand => {
            if (cand.element) this.highlightAutoElement(cand.element, '#FFD54F'); // Lighter yellow
        });

        setTimeout(() => {
            // Bind candidate buttons
            candidates.slice(0, 3).forEach((cand, idx) => {
                const btn = this.shadow.getElementById(`clarify-opt-${idx}-${this.instanceId}`);
                if (btn) {
                    btn.onclick = async () => {
                        // User chose this option
                        this.clearHighlight();
                        const prompt = this.shadow.getElementById(promptId);
                        if (prompt) prompt.remove();

                        // LEARN: User disambiguated intent
                        this.learnElementMapping(targetDesc, cand.element);

                        this.addMessage('user', `Option ${idx + 1}: ${cand.text}`);

                        // Force execution with this element
                        // We modify the internal findElementByDescription temporarily or just call execute directly
                        // Easier: resume loop but pre-seed logic? 
                        // Actually, we can just recursively call executeAutoAction but bypass finding
                        // OR better: call a "forceExecute" helper.

                        // Let's just manually trigger the action on the element
                        this.addMessage('agent', `Understood. Proceeding with "${cand.text}".`);

                        // We need to unpause
                        this.autoExecutor.isPaused = false;

                        // Execute directly via shared safe executor
                        await this.executeAutoActionWithElement(cand.element, originalAction);

                        // Resume the loop
                        this.executeNextAction();
                    };
                }
            });

            const cancelBtn = this.shadow.getElementById(`clarify-cancel-${this.instanceId}`);
            if (cancelBtn) {
                cancelBtn.onclick = () => {
                    this.clearHighlight();
                    const prompt = this.shadow.getElementById(promptId);
                    if (prompt) prompt.remove();
                    this.addMessage('agent', 'Clarification cancelled. Keeping manual control.');
                };
            }
        }, 100);
    }

    async executeAutoActionWithElement(element, actionOrType) {
        try {
            this.highlightAutoElement(element, '#C9A24D');
            const outcome = this.performAutoElementAction(element, actionOrType);
            setTimeout(() => this.clearHighlight(), 800);
            return outcome.executed;
        } catch (e) {
            console.error(e);
            return false;
        }
    }

    findElementByDescription(description) {
        if (!description) return { element: null, score: 0, evidence: '', candidates: [] };

        // Extract keywords
        const fillerWords = ['the', 'a', 'an', 'to', 'on', 'click', 'open', 'go', 'navigate', 'button', 'link', 'menu', 'my', 'your', 'show', 'view', 'type', 'fill', 'enter', 'select', 'field', 'input'];
        const keywords = description.toLowerCase()
            .replace(/[^a-z0-9\s]/g, '')
            .split(/\s+/)
            .filter(w => w.length > 1 && !fillerWords.includes(w));

        if (keywords.length === 0) return { element: null, score: 0, evidence: 'No keywords found', candidates: [] };

        console.log('[Auto] Looking for:', keywords);

        // Check for learned mapping
        const learnedSignature = this.getLearnedMapping(description);
        if (learnedSignature) {
            console.log('[Auto] Found learned preference:', learnedSignature);
        }

        let candidates = [];
        let bestScore = 0;

        const allInteractive = document.querySelectorAll(
            'a, button, input:not([type="hidden"]):not([type="password"]), textarea, select, [role="button"], [role="link"], [role="menuitem"], [role="tab"], [onclick], [class*="btn"], [class*="nav"], [class*="menu"], [class*="cart"], [class*="link"]'
        );

        for (const el of allInteractive) {
            if (this.isExtensionNode(el)) continue;
            if ((el.type || '').toLowerCase() === 'password') continue;

            const style = window.getComputedStyle(el);
            if (style.display === 'none' || style.visibility === 'hidden') continue;

            const accessibleName = getSnapshotAccessibleName(el).toLowerCase();
            const text = (el.innerText || '').toLowerCase();
            const ariaLabel = (el.getAttribute('aria-label') || '').toLowerCase();
            const placeholder = (el.getAttribute('placeholder') || '').toLowerCase();
            const nameAttr = (el.getAttribute('name') || '').toLowerCase();
            const title = (el.getAttribute('title') || '').toLowerCase();
            const className = typeof el.className === 'string' ? el.className.toLowerCase() : '';
            const id = (el.id || '').toLowerCase();
            const href = (el.getAttribute('href') || '').toLowerCase();

            let score = 0;
            let matchedSources = [];

            for (const keyword of keywords) {
                if (accessibleName.includes(keyword)) { score += 10; matchedSources.push('name'); }
                else if (text.includes(keyword)) { score += 10; matchedSources.push('text'); }
                if (ariaLabel.includes(keyword)) { score += 8; matchedSources.push('aria-label'); }
                if (placeholder.includes(keyword)) { score += 8; matchedSources.push('placeholder'); }
                if (title.includes(keyword)) { score += 6; matchedSources.push('title'); }
                if (href.includes(keyword)) { score += 5; matchedSources.push('href'); }
                if (nameAttr.includes(keyword)) { score += 5; matchedSources.push('name-attr'); }
                if (id.includes(keyword)) { score += 4; matchedSources.push('id'); }
                if (className.includes(keyword)) { score += 2; matchedSources.push('class'); }
            }

            const descLower = description.toLowerCase().trim();
            if ((accessibleName && accessibleName === descLower) || (text.trim() === descLower)) {
                score += 20;
                matchedSources.push('exact_text');
            }
            if (accessibleName.length > 0 && accessibleName.length < 20) score += 2;

            // Boost if matches learned signature
            if (learnedSignature) {
                const tagMatch = el.tagName.toLowerCase() === learnedSignature.tag;
                const sigLower = learnedSignature.text.toLowerCase();
                const textMatch = sigLower && (accessibleName.includes(sigLower) || sigLower.includes(accessibleName));

                if (tagMatch && textMatch) {
                    score += 50;
                    matchedSources.push('LEARNED_PREFERENCE');
                }
            }

            if (score > 10) { // Only track decent candidates
                candidates.push({
                    element: el,
                    score: score,
                    evidence: `Matches keywords in: ${[...new Set(matchedSources)].join(', ')}`,
                    text: (getSnapshotAccessibleName(el) || ariaLabel || placeholder || title || 'Element').trim().substring(0, 30)
                });
            }
        }

        // Sort candidates by score
        candidates.sort((a, b) => b.score - a.score);

        // Take top 3
        const topCandidates = candidates.slice(0, 3);
        const bestMatch = topCandidates.length > 0 ? topCandidates[0] : null;

        if (bestMatch) {
            bestScore = bestMatch.score;
        }

        // Normalize score (0-1). Assumes score ~20-30 is a good match.
        const normalizedScore = Math.min(bestScore / 25, 1);

        return {
            element: bestMatch ? bestMatch.element : null,
            score: normalizedScore,
            evidence: bestMatch ? bestMatch.evidence : '',
            candidates: topCandidates
        };
    }

    highlightAutoElement(element, color = '#C9A24D') {
        this.clearHighlight();

        const rect = element.getBoundingClientRect();
        const highlight = document.createElement('div');
        highlight.id = 'agent-auto-highlight';
        highlight.style.cssText = `
            position: fixed;
            left: ${rect.left - 4}px;
            top: ${rect.top - 4}px;
            width: ${rect.width + 8}px;
            height: ${rect.height + 8}px;
            border: 3px solid ${color};
            border-radius: 6px;
            background: ${color}22;
            z-index: 999998;
            pointer-events: none;
            animation: pulse 1s ease-in-out infinite;
        `;
        document.body.appendChild(highlight);
    }

    showStepByStepContinue() {
        const html = `
            <div class="plan-card" id="step-continue-${this.instanceId}" style="border-left: 2px solid #C9A24D;">
                <div style="font-size: 13px; color: #2E2E2E; margin-bottom: 8px;">
                    Step ${this.autoExecutor.currentActionIndex} of ${this.autoExecutor.pendingActions.length} complete.
                </div>
                <div style="display: flex; gap: 8px;">
                    <button class="action-btn" id="continue-auto-${this.instanceId}" style="flex: 1;">Continue</button>
                    <button class="action-btn" id="stop-auto-${this.instanceId}" style="flex: 1; background: transparent; border: 1px solid #E0D6D1;">Stop here</button>
                </div>
            </div>
        `;
        this.addMessage('agent', html, true);

        setTimeout(() => {
            const continueBtn = this.shadow.getElementById(`continue-auto-${this.instanceId}`);
            const stopBtn = this.shadow.getElementById(`stop-auto-${this.instanceId}`);
            const panel = this.shadow.getElementById(`step-continue-${this.instanceId}`);

            if (continueBtn) {
                continueBtn.onclick = async () => {
                    if (panel) panel.remove();
                    await this.executeNextAction();
                };
            }
            if (stopBtn) {
                stopBtn.onclick = () => {
                    if (panel) panel.remove();
                    this.stopAutoExecution();
                };
            }
        }, 50);
    }

    completeAutoExecution() {
        this.autoExecutor.isRunning = false;
        const count = this.autoExecutor.executedActions.length;
        this.addMessage('agent', `Automation complete. ${count} action${count !== 1 ? 's' : ''} performed successfully.`);
        this.updateAutoControlsUI();

        // Reset state
        this.autoExecutor.pendingActions = [];
        this.autoExecutor.executedActions = [];
        this.autoExecutor.currentActionIndex = 0;
        this.autoExecutor.consentGiven = false;
    }

    toggleAutoPause() {
        if (!this.autoExecutor.isRunning) return;

        this.autoExecutor.isPaused = !this.autoExecutor.isPaused;

        const pauseBtn = this.shadow.getElementById('auto-pause');
        if (pauseBtn) {
            pauseBtn.textContent = this.autoExecutor.isPaused ? '▶ Resume' : '⏸ Pause';
        }

        if (!this.autoExecutor.isPaused) {
            this.executeNextAction();
        } else {
            this.addMessage('agent', 'Automation paused. Click Resume to continue.');
        }
    }

    stopAutoExecution() {
        this.autoExecutor.isRunning = false;
        this.autoExecutor.isPaused = false;
        this.clearHighlight();

        const executed = this.autoExecutor.executedActions.length;
        this.addMessage('agent', `Automation stopped. ${executed} action${executed !== 1 ? 's' : ''} completed.`);

        this.updateAutoControlsUI();

        // Reset
        this.autoExecutor.pendingActions = [];
        this.autoExecutor.executedActions = [];
        this.autoExecutor.currentActionIndex = 0;
        this.autoExecutor.consentGiven = false;
    }

    updateAutoControlsUI() {
        const pauseBtn = this.shadow.getElementById('auto-pause');
        const stopBtn = this.shadow.getElementById('auto-stop');
        if (pauseBtn) {
            pauseBtn.textContent = this.autoExecutor.isPaused ? '▶ Resume' : '⏸ Pause';
            pauseBtn.disabled = !this.autoExecutor.isRunning;
        }
        if (stopBtn) {
            stopBtn.disabled = !this.autoExecutor.isRunning;
        }
    }

    formatActionName(action) {
        return action.charAt(0).toUpperCase() + action.slice(1).toLowerCase();
    }

    delay(ms) {
        return new Promise(resolve => setTimeout(resolve, ms));
    }

    extractPrimaryActions() {
        const actions = [];
        const seenText = new Set();

        // Look for prominent buttons
        const primaryButtons = document.querySelectorAll('button[type="submit"], input[type="submit"], .btn-primary, [class*="primary"]');
        primaryButtons.forEach(btn => {
            const text = (btn.innerText || btn.value || '').trim();
            if (text && text.length < 30 && !seenText.has(text.toLowerCase())) {
                seenText.add(text.toLowerCase());
                actions.push(text);
            }
        });

        // Look for main navigation links with action keywords
        const actionKeywords = ['submit', 'save', 'create', 'add', 'buy', 'order', 'download', 'start', 'continue', 'proceed'];
        document.querySelectorAll('button, a[role="button"], input[type="button"]').forEach(el => {
            const text = (el.innerText || el.value || '').trim().toLowerCase();
            if (actionKeywords.some(k => text.includes(k)) && !seenText.has(text)) {
                seenText.add(text);
                actions.push(el.innerText || el.value);
            }
        });

        return actions.slice(0, 5);
    }

    extractSecondaryActions() {
        const actions = [];
        const seenText = new Set();

        // Look for secondary/less prominent links
        const secondaryKeywords = ['help', 'support', 'learn more', 'about', 'contact', 'settings', 'profile', 'account'];

        document.querySelectorAll('nav a, footer a, header a').forEach(link => {
            const text = (link.innerText || '').trim();
            if (text && text.length > 1 && text.length < 25 && !seenText.has(text.toLowerCase())) {
                if (secondaryKeywords.some(k => text.toLowerCase().includes(k))) {
                    seenText.add(text.toLowerCase());
                    actions.push(text);
                }
            }
        });

        return actions.slice(0, 4);
    }

    extractFormDescriptions() {
        const descriptions = [];
        const forms = document.querySelectorAll('form');

        forms.forEach((form, index) => {
            const inputs = form.querySelectorAll('input:not([type="hidden"]), textarea, select');
            const submitBtn = form.querySelector('button[type="submit"], input[type="submit"]');
            const submitText = submitBtn?.innerText || submitBtn?.value || '';

            if (inputs.length > 0) {
                let desc = `Form with ${inputs.length} field${inputs.length > 1 ? 's' : ''}`;
                if (submitText) {
                    desc += ` (${submitText})`;
                }
                descriptions.push(desc);
            }
        });

        return descriptions.slice(0, 3);
    }

    // --- PERCEPTION TRANSPARENCY ---
    showPerceptionPanel() {
        const perception = this.analyzePagePerception();

        // Build collapsible panel HTML
        const panelId = `perception-${this.instanceId}`;
        const html = `
            <div class="perception-panel" id="${panelId}">
                <div class="perception-header" style="display: flex; justify-content: space-between; align-items: center; cursor: pointer;">
                    <span style="font-weight: 700; color: #4338ca;">👁️ How I See This Page</span>
                    <span class="perception-toggle-icon" style="font-size: 12px;">▼</span>
                </div>
                <div class="perception-content" style="margin-top: 10px;">
                    <div style="font-size: 14px; font-weight: 600; color: #1e293b; margin-bottom: 8px;">
                        ${this.escapeHtml(perception.summary)}
                    </div>
                    <div style="display: grid; grid-template-columns: 1fr 1fr; gap: 8px; margin-top: 10px;">
                        <div style="background: #f0f4ff; padding: 8px; border-radius: 6px; text-align: center;">
                            <div style="font-size: 20px; font-weight: 700; color: #4338ca;">${perception.buttonCount}</div>
                            <div style="font-size: 11px; color: #64748b;">Buttons</div>
                        </div>
                        <div style="background: #f0fdf4; padding: 8px; border-radius: 6px; text-align: center;">
                            <div style="font-size: 20px; font-weight: 700; color: #16a34a;">${perception.inputCount}</div>
                            <div style="font-size: 11px; color: #64748b;">Input Fields</div>
                        </div>
                        <div style="background: #fef3c7; padding: 8px; border-radius: 6px; text-align: center;">
                            <div style="font-size: 20px; font-weight: 700; color: #d97706;">${perception.linkCount}</div>
                            <div style="font-size: 11px; color: #64748b;">Links</div>
                        </div>
                        <div style="background: #fce7f3; padding: 8px; border-radius: 6px; text-align: center;">
                            <div style="font-size: 20px; font-weight: 700; color: #db2777;">${perception.formCount}</div>
                            <div style="font-size: 11px; color: #64748b;">Forms</div>
                        </div>
                    </div>
                    ${perception.actions.length > 0 ? `
                        <div style="margin-top: 12px;">
                            <div style="font-size: 11px; color: #64748b; margin-bottom: 4px;">Detected Actions:</div>
                            <div style="display: flex; flex-wrap: wrap; gap: 4px;">
                                ${perception.actions.map(a => `<span style="background: #e0e7ff; color: #4338ca; padding: 2px 8px; border-radius: 10px; font-size: 11px;">${this.escapeHtml(a)}</span>`).join('')}
                            </div>
                        </div>
                    ` : ''}
                </div>
            </div>
        `;

        this.addMessage('agent', html, true);

        // Make panel collapsible
        setTimeout(() => {
            const panel = this.shadow.getElementById(panelId);
            if (panel) {
                const header = panel.querySelector('.perception-header');
                const content = panel.querySelector('.perception-content');
                const icon = panel.querySelector('.perception-toggle-icon');

                header.onclick = () => {
                    const isHidden = content.style.display === 'none';
                    content.style.display = isHidden ? 'block' : 'none';
                    icon.textContent = isHidden ? '▼' : '▶';
                };
            }
        }, 50);
    }

    analyzePagePerception() {
        // Gather page info
        const title = document.title || 'Untitled Page';
        const buttons = document.querySelectorAll('button, [role="button"], input[type="submit"], input[type="button"]');
        const inputs = document.querySelectorAll('input:not([type="hidden"]):not([type="submit"]):not([type="button"]), textarea, select');
        const links = document.querySelectorAll('a[href]');
        const forms = document.querySelectorAll('form');

        // Detect page type
        let pageType = 'page';
        if (forms.length > 0 && inputs.length > 3) pageType = 'form';
        else if (document.querySelectorAll('table, [role="grid"]').length > 0) pageType = 'list or table';
        else if (document.querySelectorAll('[class*="dashboard"], [class*="panel"], [class*="widget"]').length > 0) pageType = 'dashboard';
        else if (inputs.length > 0) pageType = 'interactive page';

        // Detect common actions by button/link text
        const actionKeywords = {
            'submit': 'Submit', 'save': 'Save', 'create': 'Create', 'add': 'Add',
            'delete': 'Delete', 'remove': 'Remove', 'edit': 'Edit', 'update': 'Update',
            'search': 'Search', 'filter': 'Filter', 'login': 'Login', 'sign in': 'Sign In',
            'register': 'Register', 'sign up': 'Sign Up', 'checkout': 'Checkout',
            'buy': 'Buy', 'download': 'Download', 'upload': 'Upload', 'send': 'Send'
        };

        const detectedActions = new Set();
        const allInteractive = [...buttons, ...links];
        allInteractive.forEach(el => {
            const text = (el.innerText || el.value || '').toLowerCase();
            for (const [key, label] of Object.entries(actionKeywords)) {
                if (text.includes(key)) {
                    detectedActions.add(label);
                }
            }
        });

        // Build summary as plain text (escaped when rendered into HTML)
        let summary = `I see a ${pageType}`;
        if (title.length > 40) {
            summary += ` called "${title.substring(0, 40)}..."`;
        } else {
            summary += ` called "${title}"`;
        }

        if (inputs.length > 0) {
            summary += ` with ${inputs.length} input field${inputs.length > 1 ? 's' : ''}`;
        }

        if (detectedActions.size > 0) {
            const mainAction = [...detectedActions][0];
            summary += ` and a ${mainAction} action.`;
        } else {
            summary += '.';
        }

        return {
            title,
            pageType,
            buttonCount: buttons.length,
            inputCount: inputs.length,
            linkCount: links.length,
            formCount: forms.length,
            actions: [...detectedActions].slice(0, 5), // Max 5 actions
            summary
        };
    }
    learnElementMapping(intentLabel, element) {
        if (!element || !intentLabel) return;

        try {
            const origin = window.location.origin;
            const mappingKey = `agent_learned_${origin}`;
            const signature = this.generateElementSignature(element);

            // Get existing mappings
            let mappings = {};
            try {
                const stored = localStorage.getItem(mappingKey);
                if (stored) mappings = JSON.parse(stored);
            } catch (e) { console.error('Error reading mappings', e); }

            // Normalize intent
            const cleanIntent = intentLabel.toLowerCase().trim();

            // Save mapping
            mappings[cleanIntent] = signature;
            localStorage.setItem(mappingKey, JSON.stringify(mappings));
            console.log(`[Auto Learning] Learned mapping for "${cleanIntent}" on ${origin}`);

        } catch (e) {
            console.error('[Auto Learning] Failed to learn mapping', e);
        }
    }

    getLearnedMapping(intentLabel) {
        if (!intentLabel) return null;
        try {
            const origin = window.location.origin;
            const mappingKey = `agent_learned_${origin}`;
            const stored = localStorage.getItem(mappingKey);
            if (!stored) return null;

            const mappings = JSON.parse(stored);
            const cleanIntent = intentLabel.toLowerCase().trim();

            // Direct match
            if (mappings[cleanIntent]) return mappings[cleanIntent];

            // Fuzzy match (checking if learned intent is contained in current description)
            for (const key in mappings) {
                if (cleanIntent.includes(key) || key.includes(cleanIntent)) {
                    return mappings[key];
                }
            }
        } catch (e) {
            console.error('[Auto Learning] Failed to get mapping', e);
        }
        return null;
    }

    generateElementSignature(element) {
        // Create a signature to re-find the element reliably
        const tag = element.tagName.toLowerCase();
        const id = element.id || '';
        const classes = Array.from(element.classList).join('.');
        const text = (element.innerText || element.getAttribute('aria-label') || '').trim().substring(0, 50);
        const role = element.getAttribute('role') || '';
        const href = element.getAttribute('href') || '';

        return {
            tag,
            id,
            classes,
            text,
            role,
            href: href.substring(href.length - 20) // Store only end of URL to be relative-safe
        };
    }

    // --- PHASE 7: CONTEXT MISMATCH DETECTION ---

    classifyPageType() {
        const title = (document.title || '').toLowerCase();
        const h1 = (document.querySelector('h1')?.innerText || '').toLowerCase();
        const bodyText = document.body.innerText.substring(0, 1000).toLowerCase(); // Scan top of page

        // 1. AUTH_VERIFICATION
        if (title.includes('verify') || h1.includes('verify') ||
            bodyText.includes('enter code') || bodyText.includes('verification code') ||
            document.querySelector('input[autocomplete="one-time-code"]')) {
            return 'AUTH_VERIFICATION';
        }

        // 2. AUTH_LOGIN
        if (title.includes('login') || h1.includes('sign in') ||
            (document.querySelectorAll('input[type="password"]').length > 0 && bodyText.includes('password'))) {
            return 'AUTH_LOGIN';
        }

        // 3. UPLOAD_FLOW
        if (document.querySelector('input[type="file"]') || bodyText.includes('drag and drop') || h1.includes('upload')) {
            return 'UPLOAD_FLOW';
        }

        // 4. SETTINGS
        if (title.includes('settings') || h1.includes('settings') || title.includes('preferences') || title.includes('profile')) {
            return 'SETTINGS';
        }

        // 5. DASHBOARD
        if (title.includes('dashboard') || title.includes('overview') || title.includes('home')) {
            return 'DASHBOARD';
        }

        // 6. FORM_ENTRY
        const visibleInputs = Array.from(document.querySelectorAll('input:not([type="hidden"]), textarea, select'))
            .filter(el => el.offsetParent !== null);
        if (visibleInputs.length > 3) {
            return 'FORM_ENTRY';
        }

        // 7. CONTENT_BROWSE
        if (document.querySelectorAll('article, [role="article"], .post, .card').length > 3) {
            return 'CONTENT_BROWSE';
        }

        return 'UNKNOWN';
    }

    checkContextMismatch(step) {
        if (!step) return null;

        const currentType = this.classifyPageType();
        const stepDesc = (step.target_hint || step.description || '').toLowerCase();
        const action = (step.action || '').toLowerCase();

        console.log(`[Context Check] Page: ${currentType}, Step: "${stepDesc}"`);

        // If page is UNKNOWN, we give benefit of doubt
        if (currentType === 'UNKNOWN') return null;

        // RULES

        // Rule 1: Expectations of Dashboard/Settings but on Login/Verify page
        if ((currentType === 'AUTH_LOGIN' || currentType === 'AUTH_VERIFICATION') &&
            !stepDesc.includes('login') && !stepDesc.includes('sign') && !stepDesc.includes('code') && !stepDesc.includes('verify')) {
            return {
                mismatch: true,
                currentType,
                expected: 'Authenticated Page',
                reason: `I am on a ${currentType} page, but the step "${stepDesc}" expects an authenticated session.`
            };
        }

        // Rule 2: Expecting simple navigation but stuck in Form/Upload
        if ((currentType === 'UPLOAD_FLOW') &&
            (action.includes('navigate') || action.includes('click')) &&
            !stepDesc.includes('upload') && !stepDesc.includes('file')) {
            return {
                mismatch: true,
                currentType,
                expected: 'Navigation',
                reason: `I am in an Upload flow, but the step expects normal navigation.`
            };
        }

        return null;
    }

    // --- PHASE 8: REQUIRED GATE HANDLING ---

    detectRequiredGate() {
        const title = (document.title || '').toLowerCase();
        const bodyText = document.body.innerText.substring(0, 1500).toLowerCase();
        const h1 = (document.querySelector('h1')?.innerText || '').toLowerCase();

        // 1. Verification / Security Check
        if (title.includes('verify') || h1.includes('verify') ||
            bodyText.includes('enter the code') || bodyText.includes('verification code') ||
            bodyText.includes('security check')) {
            return {
                detected: true,
                type: 'VERIFICATION',
                reason: 'A verification step (OTP/Security) is required.'
            };
        }

        // 2. Confirmation Gate
        if (h1.includes('confirm') || bodyText.includes('please confirm') || bodyText.includes('are you sure')) {
            // Only if there's a primary action button
            if (document.querySelector('button[type="submit"], input[type="submit"]')) {
                return {
                    detected: true,
                    type: 'CONFIRMATION',
                    reason: 'A confirmation is required before proceeding.'
                };
            }
        }

        // 3. Multi-step Indicators
        // Look for "Step 1 of 2", "Step 2 of 4" etc.
        const stepMatch = bodyText.match(/step\s+(\d+)\s+of\s+(\d+)/i);
        if (stepMatch) {
            return {
                detected: true,
                type: 'MULTI_STEP',
                reason: `This is step ${stepMatch[1]} of ${stepMatch[2]}. Manual completion may be needed.`
            };
        }

        // 4. Blocked "Next" Buttons
        const nextBtn = Array.from(document.querySelectorAll('button, input[type="button"], a.btn'))
            .find(el => (el.innerText || '').toLowerCase().includes('next') || (el.innerText || '').toLowerCase().includes('continue'));

        if (nextBtn && (nextBtn.disabled || nextBtn.getAttribute('aria-disabled') === 'true')) {
            return {
                detected: true,
                type: 'GATE_LOCKED',
                reason: 'The "Next" button is disabled. You must complete current fields first.'
            };
        }

        return { detected: false };
    }

    // --- PHASE 9: FAILURE TO GUIDANCE TRANSITION ---

    transitionToFailureGuidance(targetDesc, reason) {
        // 1. Analyze page for layout advice (Phase 5 logic)
        const analysis = this.analyzePageForGuidance(targetDesc);

        // 2. Stop automation if running
        if (this.autoExecutor.isRunning) {
            this.stopAutoExecution();
        }

        // 3. Clear existing highlights
        this.clearHighlight();

        // 4. Construct helpful fallback message
        const promptId = `failure-${this.instanceId}`;
        const html = `
            <div class="plan-card" id="${promptId}" style="border-left: 3px solid #607D8B; padding: 12px; background: #F5F5F5;">
                <div style="font-weight: 700; color: #455A64; margin-bottom: 6px;">🤔 I couldn't do this automatically</div>
                <div style="font-size: 13px; color: #263238; margin-bottom: 10px; line-height: 1.4;">
                    <b>Reason:</b> ${this.escapeHtml(reason)}<br>
                    ${analysis.guidance}
                </div>
                <div style="display: flex; gap: 8px;">
                     <button class="action-btn" id="manual-complete-${this.instanceId}" style="flex: 1; background: #FFF; border: 1px solid #455A64; color: #455A64;">I did it manually</button>
                     <button class="action-btn" id="switch-guide-${this.instanceId}" style="flex: 1; background: transparent; border: 1px solid #90A4AE; color: #546E7A;">Switch to Guide</button>
                </div>
            </div>
        `;

        this.addMessage('agent', html, true);

        // Bind buttons
        setTimeout(() => {
            const manualBtn = this.shadow.getElementById(`manual-complete-${this.instanceId}`);
            const guideBtn = this.shadow.getElementById(`switch-guide-${this.instanceId}`);
            const card = this.shadow.getElementById(promptId);

            if (manualBtn) {
                manualBtn.onclick = () => {
                    if (card) card.remove();
                    this.addMessage('user', 'I completed this step manually.');
                    this.addMessage('agent', 'Great! Ready for the next step?');
                    // If in steps mode, we might want to advance
                    if (this.currentRoadmap) {
                        // We don't auto-advance blindly here, let user click Done or detecting will handle it
                        // But we can offer a "Next" button or just let them wait.
                    }
                };
            }

            if (guideBtn) {
                guideBtn.onclick = () => {
                    if (card) card.remove();
                    this.enterGuidedDiscoveryMode({ target_hint: targetDesc });
                };
            }
        }, 50);
    }
}

// --- UTILS ---
function buildPageContextLine() {
    const title = (document.title || '').trim().replace(/\s+/g, ' ').substring(0, 100);
    const h1 = (document.querySelector('h1')?.innerText || '').trim().replace(/\s+/g, ' ').substring(0, 100);
    const path = window.location?.pathname || '/';
    const parts = [];
    if (title) parts.push(`Title: "${title}"`);
    if (h1 && h1 !== title) parts.push(`H1: "${h1}"`);
    parts.push(`Path: ${path}`);
    return parts.join(' | ');
}

function getSnapshotAccessibleName(el) {
    if (!el) return '';

    const clean = (val) => String(val || '').replace(/\s+/g, ' ').trim();

    const ariaLabel = clean(el.getAttribute('aria-label'));
    if (ariaLabel) return ariaLabel.substring(0, 80);

    const labelledBy = clean(el.getAttribute('aria-labelledby'));
    if (labelledBy) {
        const labelText = labelledBy
            .split(/\s+/)
            .map(id => clean(document.getElementById(id)?.innerText || document.getElementById(id)?.textContent || ''))
            .filter(Boolean)
            .join(' ');
        if (labelText) return labelText.substring(0, 80);
    }

    if (['INPUT', 'SELECT', 'TEXTAREA'].includes(el.tagName)) {
        if (el.labels && el.labels.length > 0) {
            const labelText = Array.from(el.labels).map(l => clean(l.innerText || l.textContent)).filter(Boolean).join(' ');
            if (labelText) return labelText.substring(0, 80);
        }
        if (el.id) {
            const escId = (typeof CSS !== 'undefined' && typeof CSS.escape === 'function')
                ? CSS.escape(el.id)
                : el.id.replace(/["\\]/g, '\\$&');
            const labelEl = document.querySelector(`label[for="${escId}"]`);
            if (labelEl) {
                const labelText = clean(labelEl.innerText || labelEl.textContent);
                if (labelText) return labelText.substring(0, 80);
            }
        }
        const parentLabel = el.closest('label');
        if (parentLabel) {
            const labelText = clean((parentLabel.innerText || parentLabel.textContent || '').replace(el.value || '', ''));
            if (labelText) return labelText.substring(0, 80);
        }
    }

    if (el.tagName !== 'SELECT') {
        const inner = clean(el.innerText || el.textContent);
        if (inner) return inner.substring(0, 80);
    }

    const placeholder = clean(el.getAttribute('placeholder'));
    if (placeholder) return placeholder.substring(0, 80);

    const alt = clean(el.getAttribute('alt') || el.querySelector('img[alt]')?.getAttribute('alt'));
    if (alt) return alt.substring(0, 80);

    const title = clean(el.getAttribute('title'));
    if (title) return title.substring(0, 80);

    if (el.tagName === 'INPUT' && ['submit', 'button', 'reset'].includes((el.type || '').toLowerCase())) {
        const btnVal = clean(el.value);
        if (btnVal) return btnVal.substring(0, 80);
    }

    const nameAttr = clean(el.getAttribute('name'));
    if (nameAttr) return nameAttr.substring(0, 80);

    return '';
}

function getSnapshotElementState(el) {
    const state = [];
    if (el.disabled || el.getAttribute('aria-disabled') === 'true') state.push('disabled');
    if (el.checked || el.getAttribute('aria-checked') === 'true') state.push('checked');
    if (el.required || el.getAttribute('aria-required') === 'true') state.push('required');
    if (el.readOnly) state.push('readonly');
    const expanded = el.getAttribute('aria-expanded');
    if (expanded === 'true' || expanded === 'false') {
        state.push(expanded === 'true' ? 'expanded' : 'collapsed');
    }
    return state;
}

function getSnapshotElementGroup(el) {
    const container = el.closest(
        'form, nav, main, header, footer, aside, [role="dialog"], [role="navigation"], [role="main"], [role="form"], section[aria-label], section[aria-labelledby]'
    );
    if (!container) return '';
    const tag = container.tagName.toLowerCase();
    const role = container.getAttribute('role');
    const base = role && ['dialog', 'navigation', 'main', 'form'].includes(role) ? role : tag;
    const label = (container.getAttribute('aria-label') || container.id || container.getAttribute('name') || '').trim();
    return label ? `${base}:${label.substring(0, 30)}` : base;
}

function getCleanSnapshot(maxElements = 80) {
    const selectors = [
        'a[href]',
        'button',
        'input:not([type="hidden"])',
        'select',
        'textarea',
        '[role="button"]',
        '[role="link"]',
        '[role="menuitem"]',
        '[role="tab"]',
        '[role="checkbox"]',
        '[role="radio"]',
        '[role="switch"]'
    ];
    const elements = document.querySelectorAll(selectors.join(','));
    const inViewportList = [];
    const offViewportList = [];
    const viewportHeight = window.innerHeight || document.documentElement?.clientHeight || 0;
    const viewportWidth = window.innerWidth || document.documentElement?.clientWidth || 0;

    elements.forEach(el => {
        if (el.closest('#agent-shadow-host')) return;

        const rect = el.getBoundingClientRect();
        const style = window.getComputedStyle(el);
        if (
            rect.width < 5 ||
            rect.height < 5 ||
            style.display === 'none' ||
            style.visibility === 'hidden' ||
            parseFloat(style.opacity) === 0
        ) {
            return;
        }

        const name = getSnapshotAccessibleName(el);
        if (!name) return;

        let agentId = el.getAttribute('data-agent-id');
        if (!agentId) {
            agentId = Math.random().toString(36).substring(2, 10);
            el.setAttribute('data-agent-id', agentId);
        }

        const inViewport = (
            rect.bottom > 0 &&
            rect.right > 0 &&
            rect.top < viewportHeight &&
            rect.left < viewportWidth
        );

        const entry = {
            id: agentId,
            tag: el.tagName.toLowerCase(),
            name,
            inViewport
        };

        const role = el.getAttribute('role');
        if (role) entry.role = role;

        if (el.type && ['INPUT', 'BUTTON', 'SELECT'].includes(el.tagName)) {
            entry.type = el.type;
        }

        const state = getSnapshotElementState(el);
        if (state.length > 0) entry.state = state;

        const group = getSnapshotElementGroup(el);
        if (group) entry.group = group;

        if (inViewport) {
            inViewportList.push(entry);
        } else {
            offViewportList.push(entry);
        }
    });

    return {
        context: buildPageContextLine(),
        elements: [...inViewportList, ...offViewportList].slice(0, maxElements)
    };
}

function initAgentSidebar() {
    if (document.getElementById('agent-shadow-host')) return;
    if (!document.body) return;
    new AgentSidebar();
}

if (document.readyState === 'loading') {
    window.addEventListener('DOMContentLoaded', initAgentSidebar, { once: true });
} else if (document.body) {
    initAgentSidebar();
} else {
    window.addEventListener('load', initAgentSidebar, { once: true });
}
