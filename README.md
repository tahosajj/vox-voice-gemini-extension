# Vox — Voice to Gemini Chatbot & Visa IT Job Inspector (Chrome Extension)

A Manifest V3 Chrome Side Panel extension that listens to your voice, visualizes your microphone input live, transcribes spoken prompts with **Gemini Transcribe 1**, streams conversational responses from **Gemini Helium / Gemini 4** models using the **Gemini Interactions API**, and autonomously inspects job platforms, company career portals, and social media accounts for **IT jobs offering visa sponsorship posted within the last 15 days**.

## Features

- **Side Panel First**: Stays docked beside any tab while browsing (`Alt+Shift+V` or click the extension icon).
- **Direct Voice-to-Chatbot**: Tap the microphone button (or press `Alt+R`), speak naturally with a live Web Audio waveform meter, and send your voice clip straight to Gemini.
- **Autonomous Visa-Sponsorship IT Job Inspector**:
  - **Multi-Platform Inspection**: Crawls live tech job APIs (Arbeitnow, RemoteOK, Remotive, Himalayas, Jobicy), developer & social channels (Hacker News, Reddit, X/Twitter, LinkedIn posts, Dev.to/Mastodon), dedicated visa portals (Relocate.me, VisaSponsor.jobs, Landing.jobs, VanHack, EuroTechJobs, LinkedIn, Indeed, Glassdoor, Wellfound), and ATS boards (Greenhouse, Lever, Ashby, Workable) via direct APIs + Gemini `google_search` & `url_context`.
  - **Strict 3-Way Verification**: Only keeps **IT/software/tech roles** with **explicit visa sponsorship proof** (rejecting `"no sponsorship"` / `"unable to sponsor"` clauses) and **verifiable posting dates ≤ 15 days** (automatically pruning older jobs).
  - **Custom Websites & Social Accounts + Active Tab Scanner**: Add any custom career page, ATS URL, RSS feed, or `@handle`, or click **Scan Tab** to inspect an open browser tab (such as logged-in LinkedIn or X feeds).
  - **Voice & Chat Integration**: Ask Vox by voice or text (in English or Urdu) to find visa-sponsored IT jobs and it triggers live inspection via Gemini function calling, appends results to the persistent **Visa IT Jobs** list, and summarizes them in chat.
- **Smart Speech Transcription**: Automatically transcribes your voice messages in parallel using `gemini-transcribe-1` (`mode: "smart"`), or tap the edit (`✎`) button during recording to drop clean transcribed text into the input box before sending.
- **Voice Clip Replay & Read Aloud**: Local IndexedDB clip playback plus optional auto-read via Browser Speech Synthesis or **Gemini 3.8 Flash-Lite TTS**.
- **Zero Build Step**: Pure HTML, CSS, and ES Modules—load unpacked directly in Chrome.

## Install Locally in Chrome

1. Open Chrome and navigate to `chrome://extensions`.
2. Turn on **Developer mode** in the top-right corner.
3. Click **Load unpacked** and select this directory:
   `vox-voice-gemini-extension`
4. Click the **Vox** icon in the Chrome toolbar (or press `Alt+Shift+V`) to open the Side Panel.
5. Paste your **Gemini API key** (from [Google AI Studio](https://aistudio.google.com/apikey)) in the setup card and click **Save**.
6. If Chrome prompts for microphone access via the permission helper tab, click **Allow Microphone** once.

## File Overview

- `manifest.json` — Manifest V3 configuration (`sidePanel`, `storage`, `tabs`, `scripting`, HTTPS host permissions)
- `background.js` — Service worker enabling side panel open-on-click behavior
- `sidepanel.html` / `sidepanel.css` / `sidepanel.js` — Side Panel UI for Chat & Voice, Visa IT Jobs workspace, drawers, and playback
- `gemini-client.js` — Interactions REST API client (`v1/interactions` SSE streaming, function calling, `google_search` + `url_context`, structured JSON, plus `v1beta/interactions` for `gemini-transcribe-1` & `gemini-3.8-flash-lite-tts`)
- `job-inspector.js` — Multi-platform job feed scrapers, ATS adapters, Gemini grounded inspection, live URL re-verification, and active tab scanner
- `job-verifier.js` — Strict `<= 15`-day freshness parser, IT classifier, positive/negative visa sponsorship proof analyzer, JSON-LD & ATS URL helpers
- `audio-recorder.js` / `pcm-worklet.js` — 16 kHz mono PCM WAV capture (`AudioWorklet` + `ScriptProcessor` + `MediaRecorder` fallback), container validation, and live waveform analyser
- `storage.js` — `chrome.storage.local` settings/threads/verified Visa IT jobs + IndexedDB voice clip store
- `markdown.js` — Safe Markdown renderer and speech text sanitizer
- `permissions.html` / `permissions.css` / `permissions.js` — Dedicated extension tab for reliable microphone permission setup

