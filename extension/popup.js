const archiveButton = document.getElementById("archive-captured");
const fallbackButton = document.getElementById("fallback-fetch");
const status = document.getElementById("status");
const buttons = [archiveButton, fallbackButton];
const STATE_KEY = "__LOCAL_CHAT_ARCHIVE_EXTRACTOR_V004__";
const DEVICE_ID_KEY = "stableDeviceId";
const FALLBACK_COOLDOWN_KEY = "fallbackCooldownUntil";

function setStatus(message) {
  status.textContent = message;
}

function setButtonsDisabled(disabled) {
  for (const button of buttons) {
    button.disabled = disabled;
  }
}

function safeFilename(value) {
  return String(value || "untitled-chat")
    .normalize("NFKC")
    .replace(/[<>:"/\\|?*\x00-\x1F]/g, "_")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 120) || "untitled-chat";
}

function renderPart(part) {
  if (typeof part === "string") {
    return part;
  }

  if (!part || typeof part !== "object") {
    return "";
  }

  if (typeof part.text === "string") {
    return part.text;
  }

  if (typeof part.content === "string") {
    return part.content;
  }

  if (part.content_type === "image_asset_pointer") {
    return "[Image attachment]";
  }

  if (part.content_type === "audio_asset_pointer") {
    return "[Audio attachment]";
  }

  if (part.asset_pointer) {
    return "[Attachment]";
  }

  return "[Structured content omitted from readable transcript; preserved in raw JSON]";
}

function renderMessageText(message) {
  const content = message?.content;

  if (!content) {
    return "";
  }

  if (Array.isArray(content.parts)) {
    return content.parts
      .map(renderPart)
      .filter(Boolean)
      .join("\n\n")
      .trim();
  }

  if (typeof content.text === "string") {
    return content.text.trim();
  }

  return "";
}

function activeBranchNodes(conversation, mapping) {
  const nodes = [];
  const seen = new Set();
  let nodeId = conversation?.current_node;

  while (nodeId && mapping[nodeId] && !seen.has(nodeId)) {
    seen.add(nodeId);
    nodes.push(mapping[nodeId]);
    nodeId = mapping[nodeId]?.parent;
  }

  if (nodes.length > 0) {
    return nodes.reverse();
  }

  return Object.values(mapping)
    .filter((node) => node?.message)
    .sort((a, b) => {
      const aTime = a?.message?.create_time ?? 0;
      const bTime = b?.message?.create_time ?? 0;
      return aTime - bTime;
    });
}

function buildReadableMarkdown(conversation, conversationId, mapping) {
  const title = conversation?.title || "Untitled Chat";
  const lines = [
    `# ${title}`,
    "",
    `- Conversation ID: \`${conversationId}\``,
    `- Exported: ${new Date().toISOString()}`,
    "- Scope: human-visible user/assistant messages on the active conversation branch",
    "- Raw source: matching .raw.json archive produced from the same captured payload",
    "",
    "---",
    ""
  ];

  let readableMessages = 0;

  for (const node of activeBranchNodes(conversation, mapping)) {
    const message = node?.message;
    const role = message?.author?.role;

    if (role !== "user" && role !== "assistant") {
      continue;
    }

    if (message?.metadata?.is_visually_hidden_from_conversation === true) {
      continue;
    }

    const text = renderMessageText(message);

    if (!text) {
      continue;
    }

    readableMessages++;
    const heading = role === "user" ? "User" : "Assistant";
    lines.push(`## ${heading}`, "", text, "");
  }

  return {
    markdown: lines.join("\n").trimEnd() + "\n",
    readableMessages
  };
}

function summarizeConversation(conversation) {
  const mapping = conversation?.mapping || {};
  let messages = 0;
  let userMessages = 0;
  let assistantMessages = 0;
  let systemMessages = 0;
  let visibleTextCharacters = 0;

  for (const node of Object.values(mapping)) {
    const message = node?.message;

    if (!message) {
      continue;
    }

    messages++;

    const role = message?.author?.role;
    if (role === "user") {
      userMessages++;
    } else if (role === "assistant") {
      assistantMessages++;
    } else if (role === "system") {
      systemMessages++;
    }

    const parts = message?.content?.parts;
    if (Array.isArray(parts)) {
      for (const part of parts) {
        if (typeof part === "string") {
          visibleTextCharacters += part.length;
        }
      }
    }
  }

  return {
    mapping,
    mappingNodes: Object.keys(mapping).length,
    messages,
    userMessages,
    assistantMessages,
    systemMessages,
    visibleTextCharacters
  };
}

async function downloadArchive(text, filename, mimeType) {
  const blob = new Blob([text], { type: mimeType });
  const objectUrl = URL.createObjectURL(blob);

  try {
    const downloadId = await chrome.downloads.download({
      url: objectUrl,
      filename,
      saveAs: false
    });

    if (typeof downloadId !== "number") {
      throw new Error("Chrome did not create a download.");
    }

    return downloadId;
  } finally {
    setTimeout(() => URL.revokeObjectURL(objectUrl), 30000);
  }
}

async function currentConversationTab() {
  const [tab] = await chrome.tabs.query({
    active: true,
    currentWindow: true
  });

  if (!tab?.id || !tab.url) {
    throw new Error("Could not identify the active tab.");
  }

  const url = new URL(tab.url);
  if (url.origin !== "https://chatgpt.com") {
    throw new Error("Open a ChatGPT conversation first.");
  }

  const match = url.pathname.match(/(?:^|\/)c\/([^/?#]+)/);
  if (!match) {
    throw new Error("This does not look like a ChatGPT conversation URL.");
  }

  return {
    tab,
    conversationId: match[1]
  };
}

async function getCapturedConversation(tabId, conversationId) {
  const results = await chrome.scripting.executeScript({
    target: { tabId },
    world: "MAIN",
    args: [STATE_KEY, conversationId],
    func: (stateKey, requestedConversationId) => {
      const state = window[stateKey];
      const capture = state?.captures?.get?.(requestedConversationId);

      if (!capture?.payload) {
        return {
          found: false,
          installed: Boolean(state?.installed),
          lastCaptureAt: state?.lastCaptureAt || null,
          lastError: state?.lastError || null
        };
      }

      return {
        found: true,
        conversationId: requestedConversationId,
        capturedAt: capture.capturedAt,
        source: capture.source,
        payload: capture.payload
      };
    }
  });

  return results?.[0]?.result || null;
}

async function storeCapturedConversation(tabId, conversationId, payload, source) {
  await chrome.scripting.executeScript({
    target: { tabId },
    world: "MAIN",
    args: [STATE_KEY, conversationId, payload, source],
    func: (stateKey, id, conversation, captureSource) => {
      const state = window[stateKey];
      if (!state?.captures?.set) {
        return false;
      }

      state.captures.set(id, {
        conversationId: id,
        payload: conversation,
        source: captureSource,
        capturedAt: new Date().toISOString()
      });
      state.lastCaptureAt = new Date().toISOString();
      state.lastError = null;
      return true;
    }
  });
}

async function getStableDeviceId() {
  const current = await chrome.storage.local.get(DEVICE_ID_KEY);
  if (current?.[DEVICE_ID_KEY]) {
    return current[DEVICE_ID_KEY];
  }

  const value = crypto.randomUUID();
  await chrome.storage.local.set({ [DEVICE_ID_KEY]: value });
  return value;
}

async function getFallbackCooldown() {
  const current = await chrome.storage.local.get(FALLBACK_COOLDOWN_KEY);
  return Number(current?.[FALLBACK_COOLDOWN_KEY] || 0);
}

async function setFallbackCooldown(milliseconds) {
  const until = Date.now() + Math.max(milliseconds, 0);
  await chrome.storage.local.set({ [FALLBACK_COOLDOWN_KEY]: until });
  return until;
}

function parseRetryAfter(value) {
  if (!value) {
    return null;
  }

  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.ceil(seconds * 1000);
  }

  const timestamp = Date.parse(value);
  if (Number.isFinite(timestamp)) {
    return Math.max(0, timestamp - Date.now());
  }

  return null;
}

async function fetchConversationOnce(tabId, conversationId) {
  const cooldownUntil = await getFallbackCooldown();
  if (cooldownUntil > Date.now()) {
    const seconds = Math.ceil((cooldownUntil - Date.now()) / 1000);
    throw new Error(`Fallback is cooling down after a 429. Try again in about ${seconds} seconds, or reload the conversation and use captured-page archival.`);
  }

  const deviceId = await getStableDeviceId();

  const results = await chrome.scripting.executeScript({
    target: { tabId },
    world: "MAIN",
    args: [conversationId, deviceId],
    func: async (requestedConversationId, stableDeviceId) => {
      try {
        const sessionResponse = await fetch("/api/auth/session", {
          method: "GET",
          credentials: "include",
          cache: "no-store"
        });

        if (!sessionResponse.ok) {
          return {
            ok: false,
            status: sessionResponse.status,
            stage: "session",
            retryAfter: sessionResponse.headers.get("Retry-After"),
            body: await sessionResponse.text().catch(() => "")
          };
        }

        const session = await sessionResponse.json();
        const token = session?.accessToken;
        if (!token) {
          return {
            ok: false,
            status: null,
            stage: "session",
            body: "ChatGPT session did not provide an access token."
          };
        }

        const response = await fetch(
          `/backend-api/conversation/${encodeURIComponent(requestedConversationId)}`,
          {
            method: "GET",
            credentials: "include",
            cache: "no-store",
            headers: {
              Accept: "application/json",
              Authorization: `Bearer ${token}`,
              "Oai-Device-Id": stableDeviceId,
              "Oai-Language": "en-US"
            }
          }
        );

        if (!response.ok) {
          return {
            ok: false,
            status: response.status,
            stage: "conversation",
            retryAfter: response.headers.get("Retry-After"),
            body: await response.text().catch(() => "")
          };
        }

        return {
          ok: true,
          payload: await response.json()
        };
      } catch (error) {
        return {
          ok: false,
          status: null,
          stage: "network",
          body: error?.message || String(error)
        };
      }
    }
  });

  const result = results?.[0]?.result;
  if (!result) {
    throw new Error("Fallback request returned no result.");
  }

  if (!result.ok) {
    if (result.status === 429) {
      const retryMs = parseRetryAfter(result.retryAfter) ?? 60000;
      const until = await setFallbackCooldown(retryMs);
      const seconds = Math.ceil((until - Date.now()) / 1000);
      throw new Error(`ChatGPT rate-limited the ${result.stage} request (HTTP 429). No automatic retry was attempted. Cooldown set for about ${seconds} seconds. Reloading a conversation and using page capture avoids this extra fallback request when ChatGPT can load the chat normally.`);
    }

    const suffix = result.body ? ` — ${String(result.body).slice(0, 240)}` : "";
    throw new Error(`${result.stage || "Fallback"} request failed${result.status ? `: HTTP ${result.status}` : ""}${suffix}`);
  }

  await chrome.storage.local.remove(FALLBACK_COOLDOWN_KEY);
  await storeCapturedConversation(
    tabId,
    conversationId,
    result.payload,
    "explicit-fallback-fetch"
  );
  return result.payload;
}

async function archivePayload(conversationId, conversation, source, capturedAt) {
  if (!conversation || typeof conversation !== "object") {
    throw new Error("Conversation payload is missing or invalid.");
  }

  const summary = summarizeConversation(conversation);
  if (summary.mappingNodes === 0) {
    throw new Error("Conversation payload has no mapping nodes.");
  }

  const raw = JSON.stringify(conversation, null, 2);
  const readable = buildReadableMarkdown(
    conversation,
    conversationId,
    summary.mapping
  );
  const title = conversation?.title || "Untitled Chat";
  const baseFilename = `${safeFilename(title)}_${conversationId}`;
  const rawFilename = `${baseFilename}.raw.json`;
  const markdownFilename = `${baseFilename}.md`;

  setStatus("Conversation obtained. Saving raw JSON first...");
  await downloadArchive(raw, rawFilename, "application/json;charset=utf-8");

  setStatus("Raw JSON saved. Saving readable Markdown...");
  await downloadArchive(
    readable.markdown,
    markdownFilename,
    "text/markdown;charset=utf-8"
  );

  setStatus([
    "ARCHIVE SUCCEEDED",
    "",
    `Title: ${title}`,
    `Conversation: ${conversationId}`,
    `Source: ${source || "unknown"}`,
    capturedAt ? `Captured: ${capturedAt}` : null,
    "",
    `Mapping nodes: ${summary.mappingNodes}`,
    `Messages: ${summary.messages}`,
    `User: ${summary.userMessages}`,
    `Assistant: ${summary.assistantMessages}`,
    `System/internal nodes: ${summary.systemMessages}`,
    `Readable messages: ${readable.readableMessages}`,
    `Visible text chars: ${summary.visibleTextCharacters.toLocaleString()}`,
    `Raw JSON chars: ${raw.length.toLocaleString()}`,
    `Markdown chars: ${readable.markdown.length.toLocaleString()}`,
    "",
    "Downloaded from the SAME payload:",
    rawFilename,
    markdownFilename
  ].filter(Boolean).join("\n"));
}

async function archiveCaptured() {
  setButtonsDisabled(true);
  setStatus("Checking current conversation and captured page data...");

  try {
    const { tab, conversationId } = await currentConversationTab();
    const capture = await getCapturedConversation(tab.id, conversationId);

    if (!capture?.found) {
      throw new Error(
        "No captured conversation payload is available for this tab. Reload this ChatGPT conversation once, wait for it to finish loading, then click Archive Current Conversation. This path intentionally does NOT make an extra conversation request."
      );
    }

    await archivePayload(
      conversationId,
      capture.payload,
      capture.source,
      capture.capturedAt
    );
  } catch (error) {
    console.error(error);
    setStatus(`ARCHIVE FAILED\n\n${error?.message || String(error)}`);
  } finally {
    setButtonsDisabled(false);
  }
}

async function fallbackFetchAndArchive() {
  setButtonsDisabled(true);
  setStatus("Fallback selected. Making at most one explicit conversation fetch; there will be no automatic retries...");

  try {
    const { tab, conversationId } = await currentConversationTab();
    const payload = await fetchConversationOnce(tab.id, conversationId);
    await archivePayload(
      conversationId,
      payload,
      "explicit-fallback-fetch",
      new Date().toISOString()
    );
  } catch (error) {
    console.error(error);
    setStatus(`FALLBACK FAILED\n\n${error?.message || String(error)}`);
  } finally {
    setButtonsDisabled(false);
  }
}

archiveButton.addEventListener("click", archiveCaptured);
fallbackButton.addEventListener("click", fallbackFetchAndArchive);
