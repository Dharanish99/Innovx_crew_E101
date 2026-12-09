const DEFAULT_GROQ_MODEL = "llama-3.1-8b-instant";

document.addEventListener("DOMContentLoaded", () => {
    const form = document.getElementById("options-form");
    const apiKeyInput = document.getElementById("groq-api-key");
    const modelInput = document.getElementById("groq-model");
    const toggleVisibilityBtn = document.getElementById("toggle-key-visibility");
    const clearKeyBtn = document.getElementById("clear-key-btn");
    const statusMessage = document.getElementById("status-message");

    function setStatus(text, type = "success") {
        statusMessage.textContent = text;
        statusMessage.className = `status ${type}`;
    }

    chrome.storage.local.get(["groqApiKey", "groqModel"], (result) => {
        if (chrome.runtime.lastError) {
            setStatus(`Failed to load settings: ${chrome.runtime.lastError.message}`, "error");
            return;
        }
        apiKeyInput.value = result.groqApiKey || "";
        modelInput.value = result.groqModel || DEFAULT_GROQ_MODEL;
    });

    toggleVisibilityBtn.addEventListener("click", () => {
        const isPassword = apiKeyInput.type === "password";
        apiKeyInput.type = isPassword ? "text" : "password";
        toggleVisibilityBtn.textContent = isPassword ? "Hide" : "Show";
    });

    form.addEventListener("submit", (event) => {
        event.preventDefault();
        const apiKey = apiKeyInput.value.trim();
        const model = modelInput.value.trim() || DEFAULT_GROQ_MODEL;
        modelInput.value = model;

        const savePayload = { groqModel: model };
        const onSaved = () => {
            if (chrome.runtime.lastError) {
                setStatus(`Failed to save settings: ${chrome.runtime.lastError.message}`, "error");
                return;
            }
            setStatus(apiKey ? "Settings saved." : "Model saved. No API key is currently stored.");
        };

        if (apiKey) {
            savePayload.groqApiKey = apiKey;
            chrome.storage.local.set(savePayload, onSaved);
        } else {
            chrome.storage.local.remove("groqApiKey", () => {
                chrome.storage.local.set(savePayload, onSaved);
            });
        }
    });

    clearKeyBtn.addEventListener("click", () => {
        apiKeyInput.value = "";
        chrome.storage.local.remove("groqApiKey", () => {
            if (chrome.runtime.lastError) {
                setStatus(`Failed to clear API key: ${chrome.runtime.lastError.message}`, "error");
                return;
            }
            setStatus("API key removed from local storage.");
        });
    });
});
