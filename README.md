# Agentic UX Assistant

[**Project and demo guide**](docs/PROJECT_GUIDE.md)

An intelligent Chrome Extension that acts as an "Agentic UX Navigator," bridging the gap between browser DOM and Large Language Models (LLMs) to provide a conversational interface for web navigation.

## Features

-   **Semantic DOM Scanning**: Intelligently scans the page to extract meaningful interactive elements (buttons, links, inputs), stripping away noise to optimize token usage.
-   **LLM-Powered Navigation**: Utilizes Groq Cloud API (defaulting to `llama-3.1-8b-instant`, configurable in extension options) to understand user intent and map it to specific on-screen elements.
-   **Natural Language Control**: Users can simply type commands like "Find the login button" or "Search for history," and the agent identifies the correct element.
-   **Safety First**: Includes a middleware safety layer that prevents interaction with sensitive fields (passwords, credit card inputs) and warns the user.
-   **Visual Feedback**: Highlights target elements on the page and provides a "Thinking..." state for better UX.

## Installation

1.  Clone this repository.
2.  Open Chrome and navigate to `chrome://extensions`.
3.  Enable **Developer mode** in the top right.
4.  Click **Load unpacked** and select the directory containing this repository.
5.  The "AI Web Guide" extension should now be active.

## Local model setup

Model requests are sent by the extension background service worker (`background.js`) to the Groq Cloud API (`https://api.groq.com/openai/v1/chat/completions`).

1.  In `chrome://extensions`, open **Extension options** for **AI Web Guide** (or click **Open Extension Options** in the sidebar if prompted).
2.  Enter your Groq API key and optionally customize the model name (defaults to `llama-3.1-8b-instant`).
3.  Click **Save Settings** to store them in `chrome.storage.local` within your browser profile.

For local demonstrations, use an isolated browser profile and a synthetic test page. Never hardcode or commit API keys into source control.

## Usage

1.  Navigate to any webpage.
2.  The Agentic Assistant UI will appear in the bottom right.
3.  Type a command (e.g., "Go to the home page") and press Enter.
4.  The agent will analyze the page and highlight the relevant element.

## Technologies

-   **Frontend**: Vanilla JavaScript, HTML, CSS (Manifest V3).
-   **AI/LLM**: Groq Cloud API.
