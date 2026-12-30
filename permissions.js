import { checkMicrophonePermission } from "./audio-recorder.js";

const els = {
  icon: document.getElementById("perm-icon"),
  title: document.getElementById("perm-title"),
  subtitle: document.getElementById("perm-subtitle"),
  statusPill: document.getElementById("perm-status-pill"),
  grantBtn: document.getElementById("grant-btn"),
  closeTabBtn: document.getElementById("close-tab-btn"),
  helpBox: document.getElementById("perm-help"),
};

function renderGrantedState() {
  els.icon.classList.add("granted");
  els.title.textContent = "Microphone is ready";
  els.subtitle.textContent =
    "Vox now has permission to transcribe your voice from the Chrome Side Panel.";
  els.statusPill.textContent = "Microphone Granted";
  els.statusPill.className = "perm-status-pill ok";
  els.grantBtn.classList.add("hidden");
  els.closeTabBtn.classList.remove("hidden");
  els.helpBox.classList.add("hidden");

  chrome.runtime.sendMessage({ type: "VOX_MIC_GRANTED" }).catch(() => {});
}

function renderDeniedState(msg) {
  els.icon.classList.remove("granted");
  els.statusPill.textContent = msg || "Permission blocked";
  els.statusPill.className = "perm-status-pill err";
  els.helpBox.classList.remove("hidden");
}

async function requestMicPermission() {
  els.grantBtn.disabled = true;
  els.statusPill.textContent = "Waiting for Chrome permission prompt…";
  els.statusPill.className = "perm-status-pill";

  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    for (const track of stream.getTracks()) {
      track.stop();
    }
    renderGrantedState();
  } catch (err) {
    renderDeniedState(err?.message || "Permission denied");
  } finally {
    els.grantBtn.disabled = false;
  }
}

async function init() {
  const state = await checkMicrophonePermission();
  if (state === "granted") {
    renderGrantedState();
  } else if (state === "denied") {
    renderDeniedState("Blocked in Chrome site settings");
  } else {
    els.statusPill.textContent = "Ready to request permission";
  }

  els.grantBtn.addEventListener("click", requestMicPermission);
  els.closeTabBtn.addEventListener("click", () => {
    window.close();
  });
}

init();
