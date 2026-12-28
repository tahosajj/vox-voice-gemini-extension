/**
 * Background service worker for Vox — Voice to Gemini Chatbot.
 * Configures toolbar click behavior to open the Chrome Side Panel directly.
 */

async function configureSidePanelBehavior() {
  if (!chrome.sidePanel?.setPanelBehavior) return;
  try {
    await chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true });
  } catch (error) {
    console.error("[Vox] Failed to configure sidePanel behavior:", error);
  }
}

chrome.runtime.onInstalled.addListener(() => {
  configureSidePanelBehavior();
});

chrome.runtime.onStartup.addListener(() => {
  configureSidePanelBehavior();
});

configureSidePanelBehavior();
