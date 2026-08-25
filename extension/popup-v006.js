const button = document.getElementById("archive");
const status = document.getElementById("status");
const STATUS_KEY = "archiveStatusV006";
let pollTimer = null;

function setStatus(text) {
  status.textContent = text;
}

async function readStatus() {
  const value = await chrome.storage.local.get(STATUS_KEY);
  return value?.[STATUS_KEY] || null;
}

async function refreshStatus() {
  const current = await readStatus();
  if (!current?.detail) return;
  setStatus(current.detail);
  if (current.state === "success" || current.state === "failed") {
    button.disabled = false;
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
  }
}

button.addEventListener("click", async () => {
  button.disabled = true;
  setStatus("Preparing browser-network capture...");

  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab?.id || !tab.url) {
      throw new Error("Could not identify the active tab.");
    }

    const url = new URL(tab.url);
    if (url.origin !== "https://chatgpt.com") {
      throw new Error("Open a ChatGPT conversation first.");
    }

    if (!/(?:^|\/)c\/[^/?#]+/.test(url.pathname)) {
      throw new Error("This does not look like a ChatGPT conversation URL.");
    }

    await chrome.storage.local.set({
      [STATUS_KEY]: {
        state: "requesting",
        detail: "Starting browser-network capture...",
        updatedAt: new Date().toISOString()
      }
    });

    const result = await chrome.runtime.sendMessage({
      type: "archive-current-v006",
      tabId: tab.id,
      pageUrl: tab.url
    });

    if (!result?.ok) {
      throw new Error(result?.error || "The archive worker did not start.");
    }

    setStatus("Capture started. This ChatGPT tab will reload once. The extension is copying the conversation response used by the page itself.");

    if (pollTimer) clearInterval(pollTimer);
    pollTimer = setInterval(refreshStatus, 750);
    await refreshStatus();
  } catch (error) {
    setStatus(`ARCHIVE FAILED\n\n${error?.message || String(error)}`);
    button.disabled = false;
  }
});

chrome.storage.onChanged.addListener((changes, areaName) => {
  if (areaName !== "local" || !changes[STATUS_KEY]) return;
  refreshStatus().catch(() => {});
});

refreshStatus().catch(() => {});
