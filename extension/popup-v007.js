const button = document.getElementById("archive");
const status = document.getElementById("status");

function setStatus(message) {
  status.textContent = message;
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
    "- Raw source: matching .raw.json archive serialized from the same page-resident conversation object",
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

async function downloadText(text, filename, mimeType) {
  const blob = new Blob([text], { type: mimeType });
  const objectUrl = URL.createObjectURL(blob);
  try {
    const id = await chrome.downloads.download({
      url: objectUrl,
      filename,
      saveAs: false
    });
    if (typeof id !== "number") {
      throw new Error(`Chrome did not create download for ${filename}`);
    }
  } finally {
    setTimeout(() => URL.revokeObjectURL(objectUrl), 30000);
  }
}

async function getConversationFromPageMemory(tabId, conversationId) {
  const results = await chrome.scripting.executeScript({
    target: { tabId },
    world: "MAIN",
    args: [conversationId],
    func: (expectedConversationId) => {
      const visitedObjects = new WeakSet();
      const visitedFibers = new Set();
      const objectQueue = [];
      const fiberQueue = [];
      let objectVisits = 0;
      let fiberVisits = 0;
      let best = null;
      const diagnostics = {
        roots: 0,
        fibers: 0,
        objects: 0,
        candidates: 0
      };

      function isObject(value) {
        return value !== null && (typeof value === "object" || typeof value === "function");
      }

      function scoreCandidate(value) {
        if (!value || typeof value !== "object") return -1;
        const mapping = value.mapping;
        if (!mapping || typeof mapping !== "object" || Array.isArray(mapping)) return -1;

        let mappingCount = 0;
        try {
          mappingCount = Object.keys(mapping).length;
        } catch {
          return -1;
        }
        if (!mappingCount) return -1;

        let score = Math.min(mappingCount, 10000) / 1000;
        const ids = [
          value.id,
          value.conversation_id,
          value.conversationId
        ].filter((item) => typeof item === "string");

        if (ids.includes(expectedConversationId)) score += 1000;
        if (typeof value.current_node === "string" && mapping[value.current_node]) score += 100;
        if (typeof value.title === "string") score += 25;
        if (typeof value.create_time === "number" || typeof value.update_time === "number") score += 5;

        return score;
      }

      function consider(value, source) {
        const score = scoreCandidate(value);
        if (score < 0) return;
        diagnostics.candidates++;
        if (!best || score > best.score) {
          best = { value, score, source };
        }
      }

      function enqueueObject(value, depth, source) {
        if (!isObject(value) || depth > 10) return;
        if (typeof Node !== "undefined" && value instanceof Node) return;
        if (visitedObjects.has(value)) return;
        visitedObjects.add(value);
        objectQueue.push({ value, depth, source });
      }

      function enqueueFiber(value, source) {
        if (!value || typeof value !== "object" || visitedFibers.has(value)) return;
        visitedFibers.add(value);
        fiberQueue.push({ fiber: value, source });
      }

      const directRoots = [
        [window.__NEXT_DATA__, "window.__NEXT_DATA__"],
        [window.__remixContext, "window.__remixContext"],
        [history.state, "history.state"]
      ];

      for (const [value, source] of directRoots) {
        if (isObject(value)) {
          diagnostics.roots++;
          enqueueObject(value, 0, source);
        }
      }

      const elements = document.querySelectorAll("*");
      for (let i = 0; i < elements.length; i++) {
        const element = elements[i];
        let keys;
        try {
          keys = Object.getOwnPropertyNames(element);
        } catch {
          continue;
        }
        for (const key of keys) {
          if (key.startsWith("__reactContainer$") || key.startsWith("__reactFiber$")) {
            try {
              const fiber = element[key];
              if (fiber) {
                diagnostics.roots++;
                enqueueFiber(fiber, `DOM.${key}`);
              }
            } catch {
              // Ignore inaccessible framework internals.
            }
          } else if (key.startsWith("__reactProps$")) {
            try {
              diagnostics.roots++;
              enqueueObject(element[key], 0, `DOM.${key}`);
            } catch {
              // Ignore inaccessible framework internals.
            }
          }
        }
      }

      while (fiberQueue.length && fiberVisits < 100000) {
        const { fiber, source } = fiberQueue.shift();
        fiberVisits++;

        const inspect = [
          [fiber.memoizedProps, `${source}.memoizedProps`],
          [fiber.pendingProps, `${source}.pendingProps`],
          [fiber.memoizedState, `${source}.memoizedState`],
          [fiber.updateQueue, `${source}.updateQueue`]
        ];

        for (const [value, childSource] of inspect) {
          if (isObject(value)) enqueueObject(value, 0, childSource);
        }

        if (fiber.child) enqueueFiber(fiber.child, `${source}.child`);
        if (fiber.sibling) enqueueFiber(fiber.sibling, `${source}.sibling`);
      }
      diagnostics.fibers = fiberVisits;

      while (objectQueue.length && objectVisits < 200000) {
        const { value, depth, source } = objectQueue.shift();
        objectVisits++;
        consider(value, source);

        if (depth >= 10) continue;

        let entries = [];
        try {
          if (value instanceof Map) {
            entries = Array.from(value.entries()).slice(0, 500);
          } else if (value instanceof Set) {
            entries = Array.from(value.values()).slice(0, 500).map((item, index) => [index, item]);
          } else {
            const keys = Object.keys(value).slice(0, 1000);
            entries = keys.map((key) => {
              try {
                return [key, value[key]];
              } catch {
                return [key, null];
              }
            });
          }
        } catch {
          continue;
        }

        for (const [key, child] of entries) {
          if (!isObject(child)) continue;
          enqueueObject(child, depth + 1, `${source}.${String(key)}`);
        }
      }
      diagnostics.objects = objectVisits;

      if (!best) {
        return {
          ok: false,
          error: "No complete conversation tree was found in the currently loaded page memory.",
          diagnostics
        };
      }

      try {
        const serialized = JSON.stringify(best.value);
        const payload = JSON.parse(serialized);
        const ids = [payload.id, payload.conversation_id, payload.conversationId].filter((item) => typeof item === "string");
        if (ids.length && !ids.includes(expectedConversationId)) {
          return {
            ok: false,
            error: "A conversation-shaped object was found, but its ID did not match the currently open chat.",
            diagnostics,
            source: best.source
          };
        }
        return {
          ok: true,
          payload,
          source: best.source,
          diagnostics
        };
      } catch (error) {
        return {
          ok: false,
          error: `Conversation-shaped page data could not be serialized: ${error?.message || String(error)}`,
          diagnostics,
          source: best.source
        };
      }
    }
  });

  return results?.[0]?.result || null;
}

button.addEventListener("click", async () => {
  button.disabled = true;
  setStatus("Reading the currently loaded conversation from page memory...");

  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab?.id || !tab.url) throw new Error("Could not identify the active tab.");

    const url = new URL(tab.url);
    if (url.origin !== "https://chatgpt.com") throw new Error("Open a ChatGPT conversation first.");
    const match = url.pathname.match(/(?:^|\/)c\/([^/?#]+)/);
    if (!match) throw new Error("This does not look like a ChatGPT conversation URL.");
    const conversationId = match[1];

    const result = await getConversationFromPageMemory(tab.id, conversationId);
    if (!result?.ok) {
      const d = result?.diagnostics;
      const diagnosticText = d
        ? `\n\nDiagnostic: roots=${d.roots}, fibers=${d.fibers}, objects=${d.objects}, candidates=${d.candidates}`
        : "";
      throw new Error(`${result?.error || "Page-memory extraction failed."}${diagnosticText}\n\nNo reload or conversation request was attempted.`);
    }

    const conversation = result.payload;
    const summary = summarize(conversation);
    if (!summary.mappingNodes) throw new Error("Recovered conversation contains no mapping nodes.");

    const raw = JSON.stringify(conversation, null, 2);
    const readable = buildReadableMarkdown(conversation, conversationId);
    const title = conversation?.title || "Untitled Chat";
    const base = `${safeFilename(title)}_${conversationId}`;
    const rawName = `${base}.raw.json`;
    const mdName = `${base}.md`;

    setStatus("Conversation found in page memory. Saving raw JSON and Markdown...");
    await downloadText(raw, rawName, "application/json;charset=utf-8");
    await downloadText(readable.markdown, mdName, "text/markdown;charset=utf-8");

    setStatus([
      "ARCHIVE SUCCEEDED",
      "",
      "Source: already-loaded ChatGPT page memory",
      `Internal source: ${result.source || "unknown"}`,
      `Title: ${title}`,
      `Conversation: ${conversationId}`,
      "",
      `Mapping nodes: ${summary.mappingNodes}`,
      `Messages: ${summary.messages}`,
      `User: ${summary.users}`,
      `Assistant: ${summary.assistants}`,
      `System/internal: ${summary.systems}`,
      `Readable messages: ${readable.readableMessages}`,
      "",
      "Downloaded from the SAME page-resident payload:",
      rawName,
      mdName
    ].join("\n"));
  } catch (error) {
    setStatus(`ARCHIVE FAILED\n\n${error?.message || String(error)}`);
  } finally {
    button.disabled = false;
  }
});
