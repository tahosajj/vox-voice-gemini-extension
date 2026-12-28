# Vox — Voice to Gemini Chatbot (Chrome Extension)

A Manifest V3 Chrome Side Panel extension that listens to your voice, visualizes your microphone input live, transcribes spoken prompts with **Gemini Transcribe 1**, and streams conversational responses from **Gemini Helium / Gemini 4** models using the **Gemini Interactions API**.

## Features

- **Side Panel First**: Stays docked beside any tab while browsing (`Alt+Shift+V` or click the extension icon).
- **Direct Voice-to-Chatbot**: Tap the microphone button (or press `Alt+R`), speak naturally with a live Web Audio waveform meter, and send your voice clip straight to Gemini.
- **Smart Speech Transcription**: Automatically transcribes your voice messages in parallel using `gemini-transcribe-1` (`mode: "smart"`), or tap the edit (`✎`) button during recording to drop clean transcribed text into the input box before sending.
- **Voice Clip Replay**: Recorded clips are stored locally in IndexedDB with an inline mini-player in your chat bubbles.
- **Stateful Multi-Turn Memory**: Chains turns via `previous_interaction_id` on the Interactions API (with automatic stateless history fallback if an interaction expires).
- **Optional Read Aloud**: Manual speaker button on every reply, plus auto-read via instant Browser Speech Synthesis or **Gemini 3.8 Flash-Lite TTS**.
- **Zero Build Step**: Pure HTML, CSS, and ES Modules—load unpacked directly in Chrome.

## Install Locally in Chrome

1. Open Chrome and navigate to `chrome://extensions`.
2. Turn on **Developer mode** in the top-right corner.
3. Click **Load unpacked** and select this directory:
   `voice-gemini-extension`
4. Click the **Vox** icon in the Chrome toolbar (or press `Alt+Shift+V`) to open the Side Panel.
5. Paste your **Gemini API key** (from [Google AI Studio](https://aistudio.google.com/apikey)) in the setup card and click **Save**.
6. If Chrome prompts for microphone access via the permission helper tab, click **Allow Microphone** once.

## File Overview

- `manifest.json` — Manifest V3 configuration (`sidePanel`, `storage`, `generativelanguage.googleapis.com` host permission)
- `background.js` — Service worker enabling side panel open-on-click behavior
- `sidepanel.html` / `sidepanel.css` / `sidepanel.js` — Main Side Panel UI, recording workflow, drawers, and playback
- `gemini-client.js` — Interactions REST API client (`v1/interactions` SSE streaming + `v1beta/interactions` for `gemini-transcribe-1` & `gemini-3.8-flash-lite-tts`)
- `audio-recorder.js` — `MediaRecorder`, `AudioContext` live waveform analyser, and MIME normalization
- `storage.js` — `chrome.storage.local` settings/threads + IndexedDB voice clip store
- `markdown.js` — Safe Markdown renderer and speech text sanitizer
- `permissions.html` / `permissions.css` / `permissions.js` — Dedicated extension tab for reliable microphone permission setup
