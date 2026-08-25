(() => {
  const STATE_KEY = "__LOCAL_CHAT_ARCHIVE_EXTRACTOR_V004__";

  if (window[STATE_KEY]?.installed) {
    return;
  }

  const state = {
    installed: true,
    captures: new Map(),
    lastCaptureAt: null,
    lastError: null
  };

  window[STATE_KEY] = state;

  function conversationIdFromUrl(value) {
    try {
      const url = new URL(value, location.origin);
      const match = url.pathname.match(/\/backend-api\/conversation\/([^/?#]+)/);
      return match ? decodeURIComponent(match[1]) : null;
    } catch {
      return null;
    }
  }

  function storeConversation(conversationId, payload, source) {
    if (!conversationId || !payload || typeof payload !== "object") {
      return;
    }

    const mapping = payload.mapping;
    if (!mapping || typeof mapping !== "object") {
      return;
    }

    state.captures.set(conversationId, {
      conversationId,
      payload,
      source,
      capturedAt: new Date().toISOString()
    });
    state.lastCaptureAt = new Date().toISOString();
    state.lastError = null;
  }

  const originalFetch = window.fetch.bind(window);

  window.fetch = async function localChatArchiveFetch(input, init) {
    const response = await originalFetch(input, init);

    try {
      const requestUrl =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.href
            : input?.url;
      const conversationId = conversationIdFromUrl(requestUrl);

      if (conversationId && response.ok) {
        response
          .clone()
          .json()
          .then((payload) => {
            storeConversation(conversationId, payload, "page-fetch");
          })
          .catch(() => {});
      }
    } catch (error) {
      state.lastError = String(error?.message || error);
    }

    return response;
  };

  const OriginalXMLHttpRequest = window.XMLHttpRequest;

  if (OriginalXMLHttpRequest) {
    const originalOpen = OriginalXMLHttpRequest.prototype.open;
    const originalSend = OriginalXMLHttpRequest.prototype.send;

    OriginalXMLHttpRequest.prototype.open = function(method, url, ...rest) {
      this.__localChatArchiveRequestUrl = url;
      return originalOpen.call(this, method, url, ...rest);
    };

    OriginalXMLHttpRequest.prototype.send = function(...args) {
      const conversationId = conversationIdFromUrl(
        this.__localChatArchiveRequestUrl
      );

      if (conversationId) {
        this.addEventListener("load", function() {
          if (this.status < 200 || this.status >= 300) {
            return;
          }

          try {
            const payload =
              this.responseType === "json"
                ? this.response
                : JSON.parse(this.responseText);
            storeConversation(conversationId, payload, "page-xhr");
          } catch {
            // Ignore non-JSON responses.
          }
        });
      }

      return originalSend.apply(this, args);
    };
  }
})();
