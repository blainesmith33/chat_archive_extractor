const DEBUGGER_VERSION = "1.3";
const CAPTURE_TIMEOUT_MS = 45000;
const STATUS_KEY = "archiveStatusV006";
const captures = new Map();

function safeFilename(value) {
  return String(value || "untitled-chat")
    .normalize("NFKC")
    .replace(/[<>:"/\\|?*\x00-\x1F]/g, "_")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 120) || "untitled-chat";
}

function conversationIdFromPageUrl(value) {
  try {
    const url = new URL(value);
    const match = url.pathname.match(/(?:^|\/)c\/([^/?#]+)/);
    return match ? match[1] : null;
  } catch {
    return null;
  }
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
    "- Raw source: matching .raw.json archive produced from the same browser-loaded payload",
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

function summarize(conversation) {
  const mapping = conversation?.mapping || {};
  let messages = 0;
  let users = 0;
  let assistants = 0;
  let systems = 0;

  for (const node of Object.values(mapping)) {
    const message = node?.message;
    if (!message) continue;
    messages++;
    const role = message?.author?.role;
    if (role === "user") users++;
    else if (role === "assistant") assistants++;
    else if (role === "system") systems++;
  }

  return {
    mappingNodes: Object.keys(mapping).length,
    messages,
    users,
    assistants,
    systems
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

function textDataUrl(text, mimeType) {
  return `data:${mimeType},${encodeURIComponent(text)}`;
}

async function downloadText(text, filename, mimeType) {
  const id = await chrome.downloads.download({
    url: textDataUrl(text, mimeType),
    filename,
    saveAs: false
  });
  if (typeof id !== "number") {
    throw new Error(`Chrome did not create download for ${filename}`);
  }
  return id;
}

function decodeBody(result) {
  if (!result?.base64Encoded) return result?.body || "";
  const binary = atob(result.body || "");
  const bytes = Uint8Array.from(binary, (ch) => ch.charCodeAt(0));
  return new TextDecoder().decode(bytes);
}

function responseLooksRelevant(url, conversationId) {
  const text = String(url || "").toLowerCase();
  const id = String(conversationId || "").toLowerCase();
  if (id && text.includes(id)) return true;
  return text.includes("conversation");
}

async function detach(tabId) {
  const capture = captures.get(tabId);
  if (capture?.timeoutId) clearTimeout(capture.timeoutId);
  captures.delete(tabId);
  try {
    await chrome.debugger.detach({ tabId });
  } catch {
    // Ignore already-detached tabs.
  }
}

async function finishCapture(tabId, rawBody, payload, responseUrl) {
  const capture = captures.get(tabId);
  if (!capture || capture.completed) return;
  capture.completed = true;

  try {
    const summary = summarize(payload);
    if (!summary.mappingNodes) {
      throw new Error("Captured JSON did not contain a conversation mapping.");
    }

    const title = payload?.title || "Untitled Chat";
    const readable = buildReadableMarkdown(payload, capture.conversationId);
    const base = `${safeFilename(title)}_${capture.conversationId}`;
    const rawName = `${base}.raw.json`;
    const mdName = `${base}.md`;

    await setStatus("saving", "Conversation payload captured from the page load. Saving both local archives...");
    await downloadText(rawBody, rawName, "application/json;charset=utf-8");
    await downloadText(readable.markdown, mdName, "text/markdown;charset=utf-8");

    await setStatus(
      "success",
      [
        "ARCHIVE SUCCEEDED",
        "",
        "Source: browser network response used by the ChatGPT page",
        `Title: ${title}`,
        `Conversation: ${capture.conversationId}`,
        `Response: ${responseUrl}`,
        "",
        `Mapping nodes: ${summary.mappingNodes}`,
        `Messages: ${summary.messages}`,
        `User: ${summary.users}`,
        `Assistant: ${summary.assistants}`,
        `System/internal: ${summary.systems}`,
        `Readable messages: ${readable.readableMessages}`,
        "",
        "Downloaded from the SAME payload:",
        rawName,
        mdName
      ].join("\n")
    );
  } catch (error) {
    await setStatus("failed", `ARCHIVE FAILED\n\n${error?.message || String(error)}`);
  } finally {
    await detach(tabId);
  }
}

chrome.debugger.onEvent.addListener(async (source, method, params) => {
  const tabId = source?.tabId;
  if (typeof tabId !== "number") return;
  const capture = captures.get(tabId);
  if (!capture || capture.completed) return;

  try {
    if (method === "Network.responseReceived") {
      const url = params?.response?.url || "";
      const status = Number(params?.response?.status || 0);
      const mimeType = String(params?.response?.mimeType || "");

      if (responseLooksRelevant(url, capture.conversationId)) {
        capture.observed.push(`${status || "?"} ${mimeType || "?"} ${url}`);
        if (capture.observed.length > 20) capture.observed.shift();
      }

      if (status >= 200 && status < 300 && responseLooksRelevant(url, capture.conversationId)) {
        capture.candidates.set(params.requestId, { url, status, mimeType });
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
      await finishCapture(tabId, rawBody, payload, candidate.url);
    }
  } catch (error) {
    capture.observed.push(`capture error: ${error?.message || String(error)}`);
  }
});

chrome.debugger.onDetach.addListener(async (source, reason) => {
  const tabId = source?.tabId;
  if (typeof tabId !== "number") return;
  const capture = captures.get(tabId);
  if (!capture || capture.completed) return;
  if (capture.timeoutId) clearTimeout(capture.timeoutId);
  captures.delete(tabId);
  await setStatus(
    "failed",
    `ARCHIVE FAILED\n\nChrome detached the network listener before a conversation payload was captured. Reason: ${reason}`
  );
});

async function startCapture(tabId, pageUrl) {
  if (captures.has(tabId)) {
    throw new Error("An archive capture is already running for this tab.");
  }

  const conversationId = conversationIdFromPageUrl(pageUrl);
  if (!conversationId) {
    throw new Error("Could not identify the conversation ID from the current ChatGPT URL.");
  }

  await setStatus("starting", "Attaching to this tab's browser network traffic...");

  try {
    await chrome.debugger.attach({ tabId }, DEBUGGER_VERSION);
  } catch (error) {
    throw new Error(`Chrome could not attach the network listener. Close DevTools for this tab if it is open and try again. ${error?.message || String(error)}`);
  }

  const capture = {
    conversationId,
    candidates: new Map(),
    observed: [],
    completed: false,
    timeoutId: null
  };
  captures.set(tabId, capture);

  try {
    await chrome.debugger.sendCommand({ tabId }, "Network.enable", {
      maxTotalBufferSize: 100000000,
      maxResourceBufferSize: 50000000
    });

    capture.timeoutId = setTimeout(async () => {
      const current = captures.get(tabId);
      if (!current || current.completed) return;
      current.completed = true;
      const diagnostic = current.observed.length
        ? `\n\nConversation-related responses observed:\n${current.observed.join("\n")}`
        : "\n\nNo conversation-related network response was observed during the reload.";
      await setStatus(
        "failed",
        `ARCHIVE FAILED\n\nChatGPT did not deliver a usable conversation JSON payload during the browser reload.${diagnostic}`
      );
      await detach(tabId);
    }, CAPTURE_TIMEOUT_MS);

    await setStatus(
      "capturing",
      "Network listener active. Reloading this ChatGPT tab once so the extension can copy the response the page itself receives..."
    );
    await chrome.tabs.reload(tabId, { bypassCache: false });
  } catch (error) {
    await detach(tabId);
    throw error;
  }
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.type === "archive-current-v006") {
    startCapture(message.tabId, message.pageUrl)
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
