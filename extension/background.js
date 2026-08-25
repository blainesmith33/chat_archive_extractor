const DEBUGGER_VERSION = "1.3";
const CAPTURE_TIMEOUT_MS = 30000;
const STATUS_KEY = "lastArchiveStatus";
const activeCaptures = new Map();

function safeFilename(value) {
  return String(value || "untitled-chat")
    .normalize("NFKC")
    .replace(/[<>:"/\\|?*\x00-\x1F]/g, "_")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 120) || "untitled-chat";
}

function renderPart(part) {
  if (typeof part === "string") return part;
  if (!part || typeof part !== "object") return "";
  if (typeof part.text === "string") return part.text;
  if (typeof part.content === "string") return part.content;
  if (part.content_type === "image_asset_pointer") return "[Image attachment]";
  if (part.content_type === "audio_asset_pointer") return "[Audio attachment]";
  if (part.asset_pointer) return "[Attachment]";
  return "[Structured content omitted from readable transcript; preserved in raw JSON]";
}

function renderMessageText(message) {
  const content = message?.content;
  if (!content) return "";
  if (Array.isArray(content.parts)) {
    return content.parts.map(renderPart).filter(Boolean).join("\n\n").trim();
  }
  if (typeof content.text === "string") return content.text.trim();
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

  if (nodes.length) return nodes.reverse();

  return Object.values(mapping)
    .filter((node) => node?.message)
    .sort((a, b) => (a?.message?.create_time ?? 0) - (b?.message?.create_time ?? 0));
}

function buildReadableMarkdown(conversation, conversationId) {
  const mapping = conversation?.mapping || {};
  const title = conversation?.title || "Untitled Chat";
  const lines = [
    `# ${title}`,
    "",
    `- Conversation ID: \`${conversationId}\``,
    `- Exported: ${new Date().toISOString()}`,
    "- Scope: human-visible user/assistant messages on the active conversation branch",
    "- Raw source: matching .raw.json archive produced from the same captured network payload",
    "",
    "---",
    ""
  ];

  let readableMessages = 0;
  for (const node of activeBranchNodes(conversation, mapping)) {
    const message = node?.message;
    const role = message?.author?.role;
    if (role !== "user" && role !== "assistant") continue;
    if (message?.metadata?.is_visually_hidden_from_conversation === true) continue;
    const text = renderMessageText(message);
    if (!text) continue;
    readableMessages++;
    lines.push(`## ${role === "user" ? "User" : "Assistant"}`, "", text, "");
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

  for (const node of Object.values(mapping)) {
    const message = node?.message;
    if (!message) continue;
    messages++;
    const role = message?.author?.role;
    if (role === "user") userMessages++;
    else if (role === "assistant") assistantMessages++;
    else if (role === "system") systemMessages++;
  }

  return {
    mappingNodes: Object.keys(mapping).length,
    messages,
    userMessages,
    assistantMessages,
    systemMessages
  };
}

async function setStatus(state, detail) {
  await chrome.storage.local.set({
    [STATUS_KEY]: {
      state,
      detail,
      updatedAt: new Date().toISOString()
    }
  });
}

async function ensureOffscreenDocument() {
  if (await chrome.offscreen.hasDocument()) return;
  await chrome.offscreen.createDocument({
    url: "offscreen.html",
    reasons: ["BLOBS"],
    justification: "Create local archive downloads from captured conversation payloads."
  });
}

async function downloadFiles(files) {
  await ensureOffscreenDocument();
  const result = await chrome.runtime.sendMessage({
    target: "offscreen",
    type: "download-files",
    files
  });
  if (!result?.ok) {
    throw new Error(result?.error || "Offscreen downloader failed.");
  }
}

function decodeBody(bodyResult) {
  if (!bodyResult?.base64Encoded) return bodyResult?.body || "";
  const binary = atob(bodyResult.body || "");
  const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
  return new TextDecoder().decode(bytes);
}

function isLikelyConversationUrl(url, conversationId) {
  if (!url) return false;
  const lower = String(url).toLowerCase();
  return lower.includes(conversationId.toLowerCase()) &&
    (lower.includes("conversation") || lower.includes("/c/"));
}

async function cleanupCapture(tabId) {
  const capture = activeCaptures.get(tabId);
  if (capture?.timeoutId) clearTimeout(capture.timeoutId);
  activeCaptures.delete(tabId);
  try {
    await chrome.debugger.detach({ tabId });
  } catch {
    // Already detached or tab closed.
  }
}

async function completeCapture(tabId, rawBody, payload, responseUrl) {
  const capture = activeCaptures.get(tabId);
  if (!capture || capture.completed) return;
  capture.completed = true;

  try {
    const summary = summarizeConversation(payload);
    if (!summary.mappingNodes) throw new Error("Captured JSON had no conversation mapping.");

    const readable = buildReadableMarkdown(payload, capture.conversationId);
    const title = payload?.title || "Untitled Chat";
    const base = `${safeFilename(title)}_${capture.conversationId}`;

    await setStatus("saving", "Conversation captured. Saving raw JSON and Markdown locally...");
    await downloadFiles([
      {
        text: rawBody,
        filename: `${base}.raw.json`,
        mimeType: "application/json;charset=utf-8"
      },
      {
        text: readable.markdown,
        filename: `${base}.md`,
        mimeType: "text/markdown;charset=utf-8"
      }
    ]);

    await setStatus(
      "success",
      [
        "ARCHIVE SUCCEEDED",
        "",
        `Title: ${title}`,
        `Conversation: ${capture.conversationId}`,
        `Captured response: ${responseUrl}`,
        "",
        `Mapping nodes: ${summary.mappingNodes}`,
        `Messages: ${summary.messages}`,
        `User: ${summary.userMessages}`,
        `Assistant: ${summary.assistantMessages}`,
        `System/internal nodes: ${summary.systemMessages}`,
        `Readable messages: ${readable.readableMessages}`,
        "",
        "Downloaded from the SAME captured payload:",
        `${base}.raw.json`,
        `${base}.md`
      ].join("\n")
    );
  } catch (error) {
    await setStatus("failed", `ARCHIVE FAILED\n\n${error?.message || String(error)}`);
  } finally {
    await cleanupCapture(tabId);
  }
}

chrome.debugger.onEvent.addListener(async (source, method, params) => {
  const tabId = source?.tabId;
  if (typeof tabId !== "number") return;
  const capture = activeCaptures.get(tabId);
  if (!capture || capture.completed) return;

  try {
    if (method === "Network.responseReceived") {
      const url = params?.response?.url || "";
      const mimeType = params?.response?.mimeType || "";
      const status = params?.response?.status;

      if (url.includes(capture.conversationId) || url.toLowerCase().includes("conversation")) {
        capture.seen.push(`${status || "?"} ${mimeType || "?"} ${url}`);
        if (capture.seen.length > 12) capture.seen.shift();
      }

      if (isLikelyConversationUrl(url, capture.conversationId)) {
        capture.candidates.set(params.requestId, { url, mimeType, status });
      }
      return;
    }

    if (method === "Network.loadingFinished") {
      const candidate = capture.candidates.get(params.requestId);
      if (!candidate) return;
      capture.candidates.delete(params.requestId);

      const bodyResult = await chrome.debugger.sendCommand(
        { tabId },
        "Network.getResponseBody",
        { requestId: params.requestId }
      );
      const rawBody = decodeBody(bodyResult);
      if (!rawBody) return;

      let payload;
      try {
        payload = JSON.parse(rawBody);
      } catch {
        return;
      }

      if (!payload?.mapping || typeof payload.mapping !== "object") return;
      await completeCapture(tabId, rawBody, payload, candidate.url);
    }
  } catch (error) {
    capture.seen.push(`capture-error: ${error?.message || String(error)}`);
  }
});

chrome.debugger.onDetach.addListener(async (source, reason) => {
  const tabId = source?.tabId;
  if (typeof tabId !== "number") return;
  const capture = activeCaptures.get(tabId);
  if (!capture || capture.completed) return;
  activeCaptures.delete(tabId);
  if (capture.timeoutId) clearTimeout(capture.timeoutId);
  await setStatus("failed", `ARCHIVE FAILED\n\nChrome detached the network capture before the conversation was obtained. Reason: ${reason}`);
});

async function startArchive(tabId, conversationId) {
  if (activeCaptures.has(tabId)) {
    throw new Error("An archive capture is already running for this tab.");
  }

  await setStatus("starting", "Attaching local network capture and reloading this conversation once...");

  try {
    await chrome.debugger.attach({ tabId }, DEBUGGER_VERSION);
  } catch (error) {
    throw new Error(`Could not attach Chrome network capture. Close DevTools for this tab if it is open, then try again. ${error?.message || error}`);
  }

  const capture = {
    conversationId,
    candidates: new Map(),
    seen: [],
    completed: false,
    timeoutId: null
  };
  activeCaptures.set(tabId, capture);

  try {
    await chrome.debugger.sendCommand({ tabId }, "Network.enable", {
      maxTotalBufferSize: 100000000,
      maxResourceBufferSize: 50000000
    });
    await chrome.debugger.sendCommand({ tabId }, "Page.enable");

    capture.timeoutId = setTimeout(async () => {
      const current = activeCaptures.get(tabId);
      if (!current || current.completed) return;
      current.completed = true;
      const diagnostic = current.seen.length
        ? `\n\nConversation-related network responses seen:\n${current.seen.join("\n")}`
        : "\n\nNo conversation-related network response was seen during the reload.";
      await setStatus(
        "failed",
        `ARCHIVE FAILED\n\nThe browser reload completed without a usable conversation JSON payload.${diagnostic}`
      );
      await cleanupCapture(tabId);
    }, CAPTURE_TIMEOUT_MS);

    await setStatus("capturing", "Network capture active. Reloading the current ChatGPT conversation once...");
    await chrome.debugger.sendCommand({ tabId }, "Page.reload", { ignoreCache: false });
  } catch (error) {
    await cleanupCapture(tabId);
    throw error;
  }
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.target === "offscreen") return false;

  if (message?.type === "get-status") {
    chrome.storage.local.get(STATUS_KEY).then((value) => {
      sendResponse(value?.[STATUS_KEY] || { state: "ready", detail: "Ready." });
    });
    return true;
  }

  if (message?.type === "archive-current") {
    startArchive(message.tabId, message.conversationId)
      .then(() => sendResponse({ ok: true }))
      .catch(async (error) => {
        const detail = `ARCHIVE FAILED\n\n${error?.message || String(error)}`;
        await setStatus("failed", detail);
        sendResponse({ ok: false, error: error?.message || String(error) });
      });
    return true;
  }

  return false;
});
