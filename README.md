# Vox — Voice Transcriber (Chrome Extension)

A Manifest V3 Chrome Side Panel voice transcriber that turns your speech into text in real time using Chrome's built-in **Web Speech API**—with **zero API keys, zero Gemini/cloud setup, and zero external host permissions**.

## Features

- **Zero API Keys Required**: Uses Chrome's built-in `SpeechRecognition` engine (plus optional Chrome 139+ on-device `processLocally` mode) with no API keys or accounts.
- **Side Panel First**: Stays docked beside any tab while browsing (`Alt+Shift+V` or click the extension icon).
- **Live Streaming Transcription**: Watch words appear in real time as you speak with a 60fps Web Audio waveform meter, timer, and pause/resume controls (`Alt+R` to start/finish, `Esc` to cancel).
- **Multi-Language & RTL Support**: Instant switching between English (US/UK), Urdu (`ur-PK` / `ur-IN`), Hindi, Arabic, Spanish, French, German, and more with automatic `dir="auto"` RTL/LTR layout.
- **Continuous Across Pauses**: Automatically restarts Chrome's recognition loop across silence pauses until you click Stop, and flushes trailing words cleanly.
- **Local WAV Recording & Replay**: Optionally records clean 16 kHz mono PCM `.wav` audio alongside your transcript in IndexedDB for inline replay and `.wav` download.
- **Edit, Copy & Export**: Edit transcripts inline, continue dictating into an existing note, auto-copy on stop, or export sessions as `.txt`, `.md`, or timestamped `.srt` subtitles.
- **Searchable Local History**: All transcription sessions stay stored locally in `chrome.storage.local`.
- **Zero Build Step**: Pure HTML, CSS, and ES Modules—load unpacked directly in Chrome.

## Install Locally in Chrome

1. Open Chrome and navigate to `chrome://extensions`.
2. Turn on **Developer mode** in the top-right corner.
3. Click **Load unpacked** and select this folder.
4. Click the **Vox** icon in the Chrome toolbar (or press `Alt+Shift+V`) to open the Side Panel.
5. If prompted for microphone access, click **Allow Microphone** once in the permission helper tab, then close it and start transcribing!

## File Overview

- `manifest.json` — Manifest V3 configuration (`sidePanel`, `storage` permissions only)
- `background.js` — Service worker enabling side panel open-on-click behavior
- `sidepanel.html` / `sidepanel.css` / `sidepanel.js` — Side Panel UI, live transcription stream, editing, export, history, and settings
- `speech-transcriber.js` — Continuous Web Speech API transcription engine (auto-restart, pause/resume, trailing flush, Chrome 139+ on-device support)
- `audio-recorder.js` / `pcm-worklet.js` — Live Web Audio waveform analyser + 16 kHz mono PCM WAV recorder
- `transcript-utils.js` — Language metadata, smart spacing/capitalization, word counter, and `.txt`/`.md`/`.srt` export builders
- `storage.js` — `chrome.storage.local` settings/sessions + IndexedDB WAV clip storage
- `permissions.html` / `permissions.css` / `permissions.js` — Dedicated extension tab for reliable microphone permission setup
