const button = document.getElementById("extract");
const status = document.getElementById("status");

function setStatus(message) {
  status.textContent = message;
}

button.addEventListener("click", async () => {
  button.disabled = true;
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
      throw new Error(
        "This does not look like a ChatGPT conversation URL."
      );
    }

    setStatus("Requesting complete conversation data...");

    const results = await chrome.scripting.executeScript({
      target: {
        tabId: tab.id
      },

      world: "MAIN",

      func: async () => {
        function safeFilename(value) {
          return String(value || "untitled-chat")
            .normalize("NFKC")
            .replace(/[<>:"/\\|?*\x00-\x1F]/g, "_")
            .replace(/\s+/g, " ")
            .trim()
            .slice(0, 120) || "untitled-chat";
        }

        const match = location.pathname.match(/(?:^|\/)c\/([^/?#]+)/);

        if (!match) {
          throw new Error("Conversation ID not found in URL.");
        }

        const conversationId = match[1];

        /*
         * Obtain the short-lived access token from the same authenticated
         * ChatGPT browser session.
         *
         * IMPORTANT:
         * The token never leaves this function, is never logged, and is
         * never written into the exported archive.
         */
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
          throw new Error(
            "ChatGPT session did not provide an access token."
          );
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

        /*
         * Do not retain token/session material.
         * Only the conversation API response is exported.
         */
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

        const filename =
          `${safeFilename(title)}_${conversationId}.raw.json`;

        const blob = new Blob(
          [raw],
          {
            type: "application/json;charset=utf-8"
          }
        );

        const objectUrl = URL.createObjectURL(blob);

        const anchor = document.createElement("a");

        anchor.href = objectUrl;
        anchor.download = filename;
        anchor.style.display = "none";

        document.body.appendChild(anchor);
        anchor.click();
        anchor.remove();

        setTimeout(() => {
          URL.revokeObjectURL(objectUrl);
        }, 30000);

        return {
          ok: true,
          conversationId,
          title,
          mappingNodes: Object.keys(mapping).length,
          messages,
          userMessages,
          assistantMessages,
          systemMessages,
          visibleTextCharacters,
          rawJsonCharacters: raw.length,
          filename
        };
      }
    });

    const result = results?.[0]?.result;

    if (!result?.ok) {
      throw new Error("Extractor returned no result.");
    }

    setStatus(
      [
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
        `Raw JSON chars: ${result.rawJsonCharacters.toLocaleString()}`,
        "",
        `Downloaded:`,
        result.filename
      ].join("\n")
    );

  } catch (error) {
    console.error(error);

    setStatus(
      `EXTRACTION FAILED\n\n${error?.message || String(error)}`
    );
  } finally {
    button.disabled = false;
  }
});
