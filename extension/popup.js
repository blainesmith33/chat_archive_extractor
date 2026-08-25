const readableButton = document.getElementById("extract-readable");
const rawButton = document.getElementById("extract-raw");
const status = document.getElementById("status");
const buttons = [readableButton, rawButton];

function setStatus(message) {
  status.textContent = message;
}

function setButtonsDisabled(disabled) {
  for (const button of buttons) {
    button.disabled = disabled;
  }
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
    setTimeout(() => {
      URL.revokeObjectURL(objectUrl);
    }, 30000);
  }
}

async function extractConversation(mode) {
  setButtonsDisabled(true);
  setStatus("Checking current tab...");

  try {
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

    if (!/(?:^|\/)c\/[^/?#]+/.test(url.pathname)) {
      throw new Error("This does not look like a ChatGPT conversation URL.");
    }

    setStatus("Requesting complete conversation data...");

    const results = await chrome.scripting.executeScript({
      target: {
        tabId: tab.id
      },
      world: "MAIN",
      args: [mode],

      func: async (requestedMode) => {
        try {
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

          const match = location.pathname.match(/(?:^|\/)c\/([^/?#]+)/);

          if (!match) {
            throw new Error("Conversation ID not found in URL.");
          }

          const conversationId = match[1];

          const sessionResponse = await fetch("/api/auth/session", {
            method: "GET",
            credentials: "include",
            cache: "no-store"
          });

          if (!sessionResponse.ok) {
            throw new Error(
              `Session request failed: HTTP ${sessionResponse.status}`
            );
          }

          const session = await sessionResponse.json();
          const token = session?.accessToken;

          if (!token) {
            throw new Error("ChatGPT session did not provide an access token.");
          }

          const deviceId = crypto.randomUUID();

          const response = await fetch(
            `/backend-api/conversation/${encodeURIComponent(conversationId)}`,
            {
              method: "GET",
              credentials: "include",
              cache: "no-store",
              headers: {
                "Accept": "application/json",
                "Authorization": `Bearer ${token}`,
                "Oai-Device-Id": deviceId,
                "Oai-Language": "en-US"
              }
            }
          );

          if (!response.ok) {
            const body = await response.text().catch(() => "");

            throw new Error(
              `Conversation request failed: HTTP ${response.status}` +
              (body ? ` — ${body.slice(0, 200)}` : "")
            );
          }

          const conversation = await response.json();
          const raw = JSON.stringify(conversation, null, 2);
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

          const title = conversation?.title || "Untitled Chat";
          const baseFilename = `${safeFilename(title)}_${conversationId}`;
          let filename;
          let archiveText;
          let mimeType;
          let readableMessages = null;
          let markdownCharacters = null;

          if (requestedMode === "raw") {
            filename = `${baseFilename}.raw.json`;
            archiveText = raw;
            mimeType = "application/json;charset=utf-8";
          } else {
            const readable = buildReadableMarkdown(
              conversation,
              conversationId,
              mapping
            );

            filename = `${baseFilename}.md`;
            archiveText = readable.markdown;
            mimeType = "text/markdown;charset=utf-8";
            readableMessages = readable.readableMessages;
            markdownCharacters = readable.markdown.length;
          }

          return {
            ok: true,
            mode: requestedMode,
            conversationId,
            title,
            mappingNodes: Object.keys(mapping).length,
            messages,
            userMessages,
            assistantMessages,
            systemMessages,
            visibleTextCharacters,
            rawJsonCharacters: raw.length,
            readableMessages,
            markdownCharacters,
            filename,
            mimeType,
            archiveText
          };
        } catch (error) {
          return {
            ok: false,
            errorName: error?.name || "Error",
            errorMessage: error?.message || String(error)
          };
        }
      }
    });

    if (!Array.isArray(results) || results.length === 0) {
      throw new Error("Chrome returned no execution result for the active tab.");
    }

    const result = results[0]?.result;

    if (!result) {
      throw new Error(
        "The injected extractor did not return data. The page may have interrupted script execution."
      );
    }

    if (!result.ok) {
      throw new Error(
        `${result.errorName || "Extraction error"}: ${result.errorMessage || "Unknown error"}`
      );
    }

    if (typeof result.archiveText !== "string") {
      throw new Error("Extractor returned metadata but no archive content.");
    }

    setStatus("Conversation retrieved. Starting local download...");

    await downloadArchive(
      result.archiveText,
      result.filename,
      result.mimeType
    );

    const summary = [
      "EXTRACTION SUCCEEDED",
      "",
      `Title: ${result.title}`,
      `Conversation: ${result.conversationId}`,
      "",
      `Mapping nodes: ${result.mappingNodes}`,
      `Messages: ${result.messages}`,
      `User: ${result.userMessages}`,
      `Assistant: ${result.assistantMessages}`,
      `System/internal nodes: ${result.systemMessages}`,
      "",
      `Visible text chars: ${result.visibleTextCharacters.toLocaleString()}`,
      `Raw JSON chars: ${result.rawJsonCharacters.toLocaleString()}`
    ];

    if (result.mode !== "raw") {
      summary.push(
        `Readable messages: ${result.readableMessages}`,
        `Markdown chars: ${result.markdownCharacters.toLocaleString()}`
      );
    }

    summary.push("", "Downloaded:", result.filename);
    setStatus(summary.join("\n"));
  } catch (error) {
    console.error(error);
    setStatus(`EXTRACTION FAILED\n\n${error?.message || String(error)}`);
  } finally {
    setButtonsDisabled(false);
  }
}

readableButton.addEventListener("click", () => {
  extractConversation("readable");
});

rawButton.addEventListener("click", () => {
  extractConversation("raw");
});
