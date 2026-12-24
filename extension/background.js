"use strict";

// The service worker is the only part that talks to the local relay. Fetching
// from here avoids page CORS / mixed-content restrictions, and host_permissions
// covers 127.0.0.1 and localhost. No cookies, credentials, or tokens are used.
const RELAY_ORIGIN = "http://127.0.0.1:8765";
const ALLOWED_PATHS = new Set(["/poll", "/result", "/todsh", "/tolist", "/toshow"]);

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!message || message.type !== "relayFetch") {
    return undefined;
  }

  const path = typeof message.path === "string" ? message.path : "";
  const pathname = path.split("?")[0];
  if (!ALLOWED_PATHS.has(pathname)) {
    sendResponse({ ok: false, status: 0, error: "relay path not allowed: " + pathname });
    return undefined;
  }

  const method = message.method === "POST" ? "POST" : "GET";
  if (pathname === "/poll" && method !== "GET") {
    sendResponse({ ok: false, status: 0, error: "/poll must use GET" });
    return undefined;
  }
  if (pathname === "/result" && method !== "POST") {
    sendResponse({ ok: false, status: 0, error: "/result must use POST" });
    return undefined;
  }

  (async () => {
    try {
      const init = {
        method,
        credentials: "omit",
        cache: "no-store"
      };
      if (method === "POST") {
        init.headers = { "Content-Type": "application/json" };
        if (pathname === "/todsh" || pathname === "/tolist" || pathname === "/toshow") init.headers["X-AskGPT-Command"] = pathname.slice(1);
        init.body = JSON.stringify(message.body === undefined ? {} : message.body);
      }
      const response = await fetch(RELAY_ORIGIN + path, init);
      const raw = await response.text();
      let data = null;
      if (raw) {
        try {
          data = JSON.parse(raw);
        } catch (_err) {
          data = { raw: raw.slice(0, 500) };
        }
      }
      sendResponse({ ok: true, status: response.status, data });
    } catch (err) {
      sendResponse({
        ok: false,
        status: 0,
        error: err && err.message ? err.message : String(err)
      });
    }
  })();

  // Keep the message channel open for the async fetch above.
  return true;
});
