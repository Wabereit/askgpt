"use strict";

/*
 * AskGPT - page-side agent.
 *
 * This content script only uses the page's normal composer and reads the
 * rendered conversation. It never reads cookies, localStorage tokens,
 * password fields, or network payloads, and it never touches login.
 *
 * Relay conversation alignment (no personal conversation id is built in):
 *   - https://chatgpt.com/c/<id>  -> polls /poll for <id>
 *   - https://chatgpt.com/ (free/new chat page, no /c/<id>) -> polls for the
 *     CURRENT_TAB_CONVERSATION_ID wildcard below, which the relay forwards to
 *     whichever tab is currently polling.
 * A relay request sent with the "current" wildcard is allowed on any /c/<id>
 * page; a request sent with a concrete id must match the page URL.
 * When a free page creates a new /c/<id>, that first reply is still returned
 * under the request's conversationId; subsequent polls follow the URL id.
 *
 * Send safety:
 *   A click that "did not throw" is not treated as a successful send. After
 *   each send attempt we require BOTH the composer to be cleared AND evidence
 *   that a new turn started (user turn / assistant change / stop button /
 *   conversation-turn increase / page navigation). If that cannot be
 *   confirmed within SEND_CONFIRM_TIMEOUT_MS, the request fails immediately
 *   with send_not_confirmed plus a bounded DOM diagnostics object.
 */

const CURRENT_TAB_CONVERSATION_ID = "current";
const POLL_WAIT_SECONDS = 15; // keep each MV3 service-worker fetch under 30 s
const ERROR_RETRY_MS = 2000;
const REPLY_TIMEOUT_MS = 240000; // relay /ask defaults to 300 s
const REPLY_STABLE_MS = 1500;
const REPLY_POLL_MS = 400;
const COMPOSER_WAIT_MS = 20000;
const SEND_BUTTON_WAIT_MS = 2500;
const SEND_CONFIRM_TIMEOUT_MS = 8000; // fail fast instead of hanging for 240 s
const SEND_POLL_MS = 150;
const PAGE_IDLE_WAIT_MS = 30000;
const DIAGNOSTICS_VERSION = 1;

// No-send DOM probe mode (POST /ask {"probe": true}). The probe briefly types
// PROBE_TEXT into the composer just to make the send control appear, reads the
// surrounding DOM, then clears/restores the composer. It never clicks send,
// presses Enter, or submits a form.
const PROBE_TEXT = "bridge probe";
const PROBE_SETTLE_MS = 700;
const PROBE_RESTORE_WAIT_MS = 250;
const PROBE_HTML_LIMIT = 500;
const PROBE_NEARBY_LIMIT = 80;
const PROBE_EDITOR_LIMIT = 8;
const PROBE_BUDGET_BYTES = 56 * 1024; // keep below relay's 64KB diagnostics cap
const PROBE_NEARBY_SELECTOR =
  'button, [role="button"], a, input[type="submit"], [data-testid], [aria-label], [title]';
const PROBE_HTML_LIMIT_PROBE2 = 700;
const PROBE2_BUDGET_BYTES = 56 * 1024;
const PROBE2_DIAGNOSTICS_BUDGET_BYTES = 54 * 1024;
const PROBE_THREAD_BUDGET_BYTES = 24 * 1024;
const PROBE2_BLOCK_LIMIT = 12;
const PROBE2_ANCESTOR_LIMIT = 18;
const PROBE2_BUTTON_LIMIT = 60;
const PROBE2_LABEL_LIMIT = 24;
const PROBE2_ROLE_LABEL_RE =
  /^(你说|ChatGPT\s*说|You said|ChatGPT said|User|Assistant|你|ChatGPT)\s*[:：]?/i;

// New chatgpt.com conversation DOM: messages are rendered as "writing blocks"
// with an editable ProseMirror body. The old composer selector
// `div.ProseMirror[contenteditable="true"]` matched the FIRST writing block,
// which is conversation content, not the input box. Never treat any element
// inside these containers as the composer.
const WRITING_BLOCK_SELECTOR = [
  '[data-testid="chatgpt-writing-block"]',
  ".writing-block-editor",
  ".chatgpt-writing-block",
  '[class*="chatgpt-writing-block"]'
].join(", ");
const WRITING_BLOCK_EDITOR_SELECTORS = [
  '[data-testid="chatgpt-writing-block"] .ProseMirror[contenteditable="true"]',
  ".writing-block-editor .ProseMirror[contenteditable=\"true\"]",
  '.writing-block-editor[contenteditable="true"]',
  '[aria-label="开始写作"][contenteditable="true"]',
  '[aria-label="Start writing"][contenteditable="true"]'
];
const PROBE_MESSAGE_DEFS = [
  { key: "article", selector: "article" },
  { key: "conversationTurn", selector: '[data-testid^="conversation-turn"]' },
  { key: "dataMessageAuthorRole", selector: "[data-message-author-role]" },
  { key: "classMessage", selector: '[class*="message" i]' },
  { key: "classTurn", selector: '[class*="turn" i]' }
];

// Selectors are intentionally listed from most specific to fallbacks. If
// chatgpt.com changes its DOM, update these lists first.
const COMPOSER_SELECTORS = [
  // Observed on chatgpt.com (2026-12): the real chat input is the ProseMirror
  // editor inside the composer form, marked data-composer-markdown and
  // aria-label "询问 ChatGPT". Writing/message blocks use aria-label
  // "开始写作" and must be excluded (see isWritingBlockNode).
  "div.ProseMirror[data-composer-markdown]",
  'form [contenteditable="true"][data-composer-markdown]',
  '[contenteditable="true"][aria-label="询问 ChatGPT"]',
  '[contenteditable="true"][aria-label="Ask ChatGPT"]',
  "form [contenteditable=\"true\"][role=\"textbox\"]",
  "form textarea",
  "form input[type=\"text\"]",
  "#prompt-textarea",
  '[contenteditable="true"][data-lexical-editor="true"]',
  'div.ProseMirror[contenteditable="true"]',
  "textarea"
];

const SEND_BUTTON_SELECTORS = [
  'button[data-testid="send-button"]',
  '[data-testid="send-button"]',
  "#composer-submit-button",
  "button#composer-submit-button",
  'button[aria-label="Send prompt"]',
  '[role="button"][aria-label="Send prompt"]',
  'button[aria-label*="Send prompt" i]',
  'button[aria-label*="Send message" i]',
  'button[aria-label*="发送" i]',
  'button[aria-label*="Send" i]',
  '[role="button"][aria-label*="Send" i]'
];

const STOP_BUTTON_SELECTORS = [
  'button[data-testid="stop-button"]',
  '[data-testid="stop-button"]',
  'button[aria-label="Stop streaming"]',
  'button[aria-label="Stop generating"]',
  'button[aria-label*="Stop streaming" i]',
  'button[aria-label*="Stop generating" i]',
  'button[aria-label*="Stop" i]',
  '[role="button"][aria-label*="Stop" i]',
  'button[aria-label*="停止"]',
  '[role="button"][aria-label*="停止"]'
];

const ASSISTANT_SELECTORS = [
  '[data-message-author-role="assistant"]',
  ".agent-turn"
];

const USER_SELECTORS = [
  '[data-message-author-role="user"]',
  '[data-testid="user-message"]',
  '[data-testid^="user-message-"]',
  ".user-message"
];

const CONVERSATION_TURN_SELECTORS = [
  '[data-testid^="conversation-turn-"]',
  'article[data-testid^="conversation-turn-"]'
];

// chatgpt.com's 2026-12 "Chat/Work" layout no longer uses article,
// data-message-author-role or data-testid="conversation-turn-*". A turn is
// wrapped in [data-turn-key]; each message has
// [data-content-search-unit-key="<turn>:<index>:<user|assistant>"].
// The role suffix is the only reliable discriminator. User text lives in
// [data-user-message-bubble], assistant text in [data-markdown-text-style];
// assistant units also contain a "ChatGPT 说：" label that we intentionally
// exclude. Never use generic [class*="message"] selectors as message units.
const NEW_MESSAGE_UNIT_SELECTOR = "[data-content-search-unit-key]";
const NEW_MESSAGE_UNIT_FALLBACK_SELECTORS = [
  "[data-chatgpt-search-unit-key]"
];
const NEW_TURN_SELECTORS = [
  "[data-turn-key]",
  "[data-content-search-turn-key]"
];
const NEW_USER_BODY_SELECTORS = [
  "[data-user-message-bubble] .whitespace-pre-wrap",
  "[data-user-message-bubble]"
];
const NEW_ASSISTANT_BODY_SELECTORS = [
  '[data-markdown-text-style="assistant-message"]',
  "[data-markdown-text-style]",
  ".markdown.prose"
];
const NEW_MESSAGE_ROLE_SUFFIX_RE = /:(user|assistant)\s*$/i;

/* ------------------------------------------------------------------ */
/* Small utilities                                                     */
/* ------------------------------------------------------------------ */

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function errorMessage(err) {
  return err && err.message ? err.message : String(err);
}

function isVisible(element) {
  if (!element || !element.isConnected) return false;
  const style = window.getComputedStyle(element);
  if (
    style.display === "none" ||
    style.visibility === "hidden" ||
    style.opacity === "0"
  ) {
    return false;
  }
  return element.getClientRects().length > 0;
}

function firstVisible(selectors) {
  const seen = new Set();
  for (const selector of selectors) {
    let nodes;
    try {
      nodes = document.querySelectorAll(selector);
    } catch (_err) {
      continue;
    }
    for (const node of nodes) {
      if (seen.has(node)) continue;
      seen.add(node);
      if (isVisible(node)) return node;
    }
  }
  return null;
}

function isDisabled(element) {
  if (!element) return true;
  if (element.disabled) return true;
  if (element.getAttribute("aria-disabled") === "true") return true;
  if (element.hasAttribute("data-disabled")) return true;
  try {
    if (element.matches(":disabled")) return true;
  } catch (_err) {
    // Some non-form elements do not support :disabled.
  }
  return false;
}

function describeElement(element, includeText) {
  if (!element) return null;
  let className = "";
  try {
    className = String(element.className || "").slice(0, 120);
  } catch (_err) {
    className = "";
  }
  const out = {
    tag: element.tagName ? element.tagName.toLowerCase() : "",
    id: element.id || "",
    dataTestid: element.getAttribute("data-testid") || "",
    ariaLabel: element.getAttribute("aria-label") || "",
    title: element.getAttribute("title") || "",
    type: element.getAttribute("type") || "",
    role: element.getAttribute("role") || "",
    disabled: isDisabled(element),
    visible: isVisible(element)
  };
  if (className) out.className = className;
  if (includeText) {
    out.text = String(element.innerText || element.textContent || "")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 80);
  }
  return out;
}

function visibleNodes(selectors) {
  for (const selector of selectors) {
    let nodes;
    try {
      nodes = Array.from(document.querySelectorAll(selector));
    } catch (_err) {
      continue;
    }
    const visible = nodes.filter((node) => isVisible(node));
    if (visible.length > 0) return visible;
  }
  return [];
}

function elementText(node) {
  return String(node.innerText || node.textContent || "")
    .replace(/\r\n/g, "\n")
    .trim();
}

/* ------------------------------------------------------------------ */
/* Visible, low-profile status badge (Shadow DOM so site CSS can't hide it) */
/* ------------------------------------------------------------------ */

const STATUS_META = {
  starting: { label: "starting", color: "#9ca3af" },
  // Neutral: "connected and polling" must never look like a green success.
  idle: { label: "idle", color: "#d1d5db" },
  disconnected: { label: "disconnected", color: "#ef4444" },
  sending: { label: "sending", color: "#f59e0b" },
  waiting: { label: "waiting reply", color: "#38bdf8" },
  // Green is earned only by a completed end-to-end request.
  success: { label: "ok", color: "#22c55e" },
  error: { label: "error", color: "#ef4444" }
};

let badge = null;
// The last request outcome stays visible through idle polls until the next
// request starts (or the relay disconnects). Green therefore always means
// "the last request received a complete reply", never merely "connected".
let lastOutcome = null; // { state: "success" | "error", detail: string } | null

function shortenStatusDetail(value, maxLength) {
  const cleaned = String(value || "").replace(/\s+/g, " ").trim();
  if (cleaned.length <= maxLength) return cleaned;
  return cleaned.slice(0, Math.max(0, maxLength - 3)) + "...";
}

function ensureBadge() {
  if (badge && badge.host.isConnected) return badge;

  const host = document.createElement("div");
  host.id = "chatgpt-commander-bridge-status";
  host.style.cssText = [
    "all: initial",
    "position: fixed !important",
    "right: 12px !important",
    "bottom: 12px !important",
    "z-index: 2147483647 !important",
    "pointer-events: none !important",
    "display: block !important"
  ].join(";");

  const root = host.attachShadow({ mode: "open" });
  const wrapper = document.createElement("div");
  wrapper.style.cssText =
    "display:inline-flex;align-items:center;gap:6px;padding:4px 9px;" +
    "border-radius:999px;background:rgba(17,24,39,.72);color:#f3f4f6;" +
    "font:500 11px/1.5 -apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;" +
    "letter-spacing:.2px;box-shadow:0 1px 4px rgba(0,0,0,.25);opacity:.85;";
  const dot = document.createElement("span");
  dot.style.cssText =
    "width:7px;height:7px;border-radius:50%;background:#9ca3af;flex:0 0 auto;";
  const text = document.createElement("span");
  wrapper.appendChild(dot);
  wrapper.appendChild(text);
  root.appendChild(wrapper);

  (document.body || document.documentElement).appendChild(host);
  badge = { host, dot, text };
  return badge;
}

function setStatus(state, detail, rememberOutcome) {
  try {
    if (state === "idle" && lastOutcome) {
      state = lastOutcome.state;
      detail = lastOutcome.detail;
    }
    if (rememberOutcome && (state === "success" || state === "error")) {
      lastOutcome = { state, detail: detail || "" };
    }
    if (state === "sending" || state === "waiting") {
      lastOutcome = null;
    }
    if (state === "disconnected" || state === "starting") {
      lastOutcome = null;
    }

    const ui = ensureBadge();
    const meta = STATUS_META[state] || STATUS_META.error;
    ui.dot.style.background = meta.color;
    let text = "Bridge: " + meta.label;
    if (state === "error") {
      const shortDetail = shortenStatusDetail(detail, 48);
      if (shortDetail) text = "Bridge: error - " + shortDetail;
    }
    if (state === "success" && detail === "已发送至 DSH") text = detail;
    if (ui.text.textContent !== text) ui.text.textContent = text;
    const titleDetail = detail ? " - " + detail : "";
    ui.host.title = "AskGPT" + titleDetail;
  } catch (_err) {
    // Status display must never break the bridge.
  }
}

/* ------------------------------------------------------------------ */
/* Relay access (through background.js; no page CORS involved)          */
/* ------------------------------------------------------------------ */

function relayFetch(path, method, body) {
  return new Promise((resolve) => {
    try {
      chrome.runtime.sendMessage(
        { type: "relayFetch", path, method: method || "GET", body },
        (response) => {
          const lastError = chrome.runtime.lastError;
          if (lastError) {
            resolve({
              ok: false,
              status: 0,
              error: lastError.message || "extension runtime error"
            });
            return;
          }
          if (!response) {
            resolve({ ok: false, status: 0, error: "empty relay response" });
            return;
          }
          resolve(response);
        }
      );
    } catch (err) {
      resolve({ ok: false, status: 0, error: errorMessage(err) });
    }
  });
}

async function postResult(payload) {
  let lastError = "relay unreachable";
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const response = await relayFetch("/result", "POST", payload);
    if (response.ok) {
      if (response.status === 200) return true;
      // 404/409 means the relay already timed out or the request was
      // superseded; retrying cannot help.
      const detail =
        response.data && response.data.error
          ? response.data.error
          : "HTTP " + response.status;
      console.warn(
        "[ChatGPT Bridge] /result rejected:",
        response.status,
        detail
      );
      return false;
    }
    lastError = response.error || "relay fetch failed";
    await sleep(700 * (attempt + 1));
  }
  console.warn("[ChatGPT Bridge] /result failed:", lastError);
  return false;
}

/* ------------------------------------------------------------------ */
/* Conversation id alignment                                           */
/* ------------------------------------------------------------------ */

function getPageConversationId() {
  const match = /^\/c\/([^/?#]+)/.exec(window.location.pathname);
  if (!match) return null;
  try {
    return decodeURIComponent(match[1]);
  } catch (_err) {
    return match[1];
  }
}

function getPollConversationId() {
  return getPageConversationId() || CURRENT_TAB_CONVERSATION_ID;
}

/* ------------------------------------------------------------------ */
/* Page interaction: composer, send, reply                             */
/* ------------------------------------------------------------------ */

function normalizeForCompare(value) {
  return String(value || "")
    .replace(/\u200b/g, "")
    .replace(/[\s\u00a0]+/g, " ")
    .trim();
}

function getComposerText(element) {
  if (!element) return "";
  if (element.tagName === "TEXTAREA" || element.tagName === "INPUT") {
    return element.value || "";
  }
  return element.innerText || element.textContent || "";
}

function composerMatches(element, text) {
  return normalizeForCompare(getComposerText(element)) === normalizeForCompare(text);
}

function fillComposer(element, text) {
  element.focus();

  if (element.tagName === "TEXTAREA" || element.tagName === "INPUT") {
    const prototype =
      element.tagName === "TEXTAREA"
        ? HTMLTextAreaElement.prototype
        : HTMLInputElement.prototype;
    const descriptor = Object.getOwnPropertyDescriptor(prototype, "value");
    if (descriptor && descriptor.set) {
      descriptor.set.call(element, text);
    } else {
      element.value = text;
    }
    element.dispatchEvent(new Event("input", { bubbles: true }));
    element.dispatchEvent(new Event("change", { bubbles: true }));
    return composerMatches(element, text);
  }

  // 1) execCommand("insertText") drives ProseMirror through real
  //    beforeinput/input events and is the most reliable simple path.
  try {
    element.focus();
    const selection = window.getSelection();
    const range = document.createRange();
    range.selectNodeContents(element);
    selection.removeAllRanges();
    selection.addRange(range);
    document.execCommand("insertText", false, text);
  } catch (_err) {
    // Fall through to the paste attempt.
  }
  if (composerMatches(element, text)) return true;

  // 2) Synthetic paste. Clears the old selection first, then lets the
  //    editor's own paste handler create paragraphs for multi-line text.
  try {
    element.focus();
    const selection = window.getSelection();
    const range = document.createRange();
    range.selectNodeContents(element);
    selection.removeAllRanges();
    selection.addRange(range);
    document.execCommand("delete", false);

    const dataTransfer = new DataTransfer();
    dataTransfer.setData("text/plain", text);
    const pasteEvent = new ClipboardEvent("paste", {
      bubbles: true,
      cancelable: true,
      clipboardData: dataTransfer
    });
    element.dispatchEvent(pasteEvent);
  } catch (_err) {
    // Fall through to the last-resort input event.
  }
  if (composerMatches(element, text)) return true;

  // 3) Last resort: replace textContent and fire input. Some React editors
  //    accept this; if not, composerMatches() reports the failure.
  try {
    element.focus();
    element.textContent = text;
    element.dispatchEvent(
      new InputEvent("input", {
        bubbles: true,
        inputType: "insertText",
        data: text
      })
    );
  } catch (_err) {
    // Verified by the return value below.
  }
  return composerMatches(element, text);
}

function isWritingBlockNode(node) {
  if (!node || !node.closest) return false;
  try {
    if (node.closest(WRITING_BLOCK_SELECTOR)) return true;
  } catch (_err) {
    // Fall through to the explicit attributes below.
  }
  // Extra belt-and-braces exclusions for the new writing/message blocks.
  const aria = node.getAttribute ? node.getAttribute("aria-label") || "" : "";
  if (/^(开始写作|Start writing)$/i.test(aria)) return true;
  return false;
}

function composerAllowed(element) {
  if (!element || !element.isConnected) return false;
  if (!isVisible(element)) return false;
  if (isDisabled(element)) return false;
  if (isWritingBlockNode(element)) return false;
  const tag = element.tagName;
  if (tag === "TEXTAREA" || tag === "INPUT") return true;
  if (!element.isContentEditable && !element.getAttribute("contenteditable")) {
    return false;
  }
  if (element.closest("form")) return true;
  if (element.hasAttribute("data-composer-markdown")) return true;
  const aria = element.getAttribute("aria-label") || "";
  if (/询问\s*ChatGPT|Ask ChatGPT|Message ChatGPT|Send a message/i.test(aria)) {
    return true;
  }
  if (element.id === "prompt-textarea") return true;
  if (element.getAttribute("data-lexical-editor") === "true") return true;
  return false;
}

function resolveComposer(candidate) {
  if (!candidate) return null;
  if (isWritingBlockNode(candidate)) return null;
  if (candidate.tagName === "TEXTAREA" || candidate.tagName === "INPUT") {
    return composerAllowed(candidate) ? candidate : null;
  }
  if (candidate.isContentEditable || candidate.getAttribute("contenteditable")) {
    if (composerAllowed(candidate)) return candidate;
    return null;
  }
  // Some UI versions put the id on a wrapper around the editable element.
  let nested;
  try {
    nested = candidate.querySelectorAll(
      'textarea, input[type="text"], [contenteditable="true"]'
    );
  } catch (_err) {
    nested = [];
  }
  for (const node of nested) {
    if (isWritingBlockNode(node)) continue;
    if (composerAllowed(node)) return node;
  }
  return null;
}

function composerPreferenceScore(element) {
  let score = 0;
  if (!element) return -1;
  if (element.hasAttribute("data-composer-markdown")) score += 100;
  const aria = element.getAttribute("aria-label") || "";
  if (/询问\s*ChatGPT|Ask ChatGPT|Message ChatGPT/i.test(aria)) score += 80;
  if (element.closest("form")) score += 40;
  if (element.getAttribute("role") === "textbox") score += 10;
  if (element.tagName === "TEXTAREA") score += 20;
  if (element.tagName === "INPUT") score += 10;
  // The observed real composer is a direct child of the form and has an
  // empty-paragraph placeholder. A missing writing-block ancestor is already
  // enforced, but keep the score explicit for debugging.
  if (isWritingBlockNode(element)) score -= 1000;
  return score;
}

function findComposer() {
  const seen = new Set();
  const candidates = [];
  for (const selector of COMPOSER_SELECTORS) {
    let nodes;
    try {
      nodes = document.querySelectorAll(selector);
    } catch (_err) {
      continue;
    }
    for (const node of nodes) {
      const resolved = resolveComposer(node);
      if (!resolved || seen.has(resolved)) continue;
      seen.add(resolved);
      candidates.push(resolved);
    }
  }
  if (candidates.length === 0) return null;
  candidates.sort((a, b) => composerPreferenceScore(b) - composerPreferenceScore(a));
  return candidates[0] || null;
}

async function waitForComposer(timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const composer = findComposer();
    if (composer) return composer;
    await sleep(250);
  }
  return null;
}

/* ----- send button discovery -------------------------------------- */

const NON_SEND_LABEL_RE =
  /(attach|upload|file|image|photo|dictate|voice|microphone|mic|record|search|web|stop|cancel|close|remove|more|share|plus|add|listen|speak|附件|上传|语音|麦克风|录音|搜索|停止|取消|关闭|移除)/i;
const SEND_LABEL_RE = /(send|submit|发送|提交)/i;

function buttonLabelText(node) {
  return [
    node.getAttribute("aria-label"),
    node.getAttribute("title"),
    node.getAttribute("data-testid"),
    node.id,
    node.getAttribute("name"),
    node.textContent
  ]
    .filter(Boolean)
    .join(" ");
}

function looksLikeSendButton(node) {
  if (!node) return false;
  const label = buttonLabelText(node);
  if (NON_SEND_LABEL_RE.test(label) && !SEND_LABEL_RE.test(label)) return false;
  if (SEND_LABEL_RE.test(label)) return true;
  return (node.getAttribute("type") || "").toLowerCase() === "submit";
}

function findNearbySendButton(composer, requireEnabled) {
  if (!composer) return null;
  let container = null;
  try {
    container = composer.closest("form");
  } catch (_err) {
    container = null;
  }
  if (!container) container = composer.parentElement;
  let depth = 0;
  while (container && depth < 6) {
    let nodes;
    try {
      nodes = Array.from(container.querySelectorAll('button, [role="button"]'));
    } catch (_err) {
      nodes = [];
    }
    for (const node of nodes) {
      if (!isVisible(node) || !looksLikeSendButton(node)) continue;
      if (requireEnabled && isDisabled(node)) continue;
      return node;
    }
    if (container === document.body) break;
    container = container.parentElement;
    depth += 1;
  }
  return null;
}

function findSendButton(requireEnabled, composer) {
  const seen = new Set();
  for (const selector of SEND_BUTTON_SELECTORS) {
    let nodes;
    try {
      nodes = document.querySelectorAll(selector);
    } catch (_err) {
      continue;
    }
    for (const node of nodes) {
      if (seen.has(node)) continue;
      seen.add(node);
      if (!isVisible(node) || !looksLikeSendButton(node)) continue;
      if (requireEnabled && isDisabled(node)) continue;
      return node;
    }
  }
  return findNearbySendButton(composer, requireEnabled);
}

async function waitForEnabledSendButton(composer, timeoutMs, hardDeadline) {
  const end = Math.min(Date.now() + timeoutMs, hardDeadline || Infinity);
  while (Date.now() < end) {
    const button = findSendButton(true, composer);
    if (button) return button;
    await sleep(120);
  }
  return null;
}

// A broad "Stop"/"停止" selector is needed for the new composer, but ignore
// visible voice/dictation controls whose label merely contains "stop".
const STOP_LABEL_IGNORE_RE =
  /(dictat|voice|microphone|record|speak|listen|听写|语音|麦克风|录音|朗读)/i;

function hasStopButton() {
  for (const selector of STOP_BUTTON_SELECTORS) {
    let nodes;
    try {
      nodes = document.querySelectorAll(selector);
    } catch (_err) {
      continue;
    }
    for (const node of nodes) {
      if (!isVisible(node)) continue;
      const label = buttonLabelText(node) || "";
      if (STOP_LABEL_IGNORE_RE.test(label)) continue;
      return true;
    }
  }
  return false;
}

/* ----- send attempts ---------------------------------------------- */

function focusComposerEnd(element) {
  if (!element) return;
  try {
    element.focus();
  } catch (_err) {
    // Ignore focus failures; try the key events anyway.
  }
  try {
    if (element.tagName === "TEXTAREA" || element.tagName === "INPUT") {
      const length = String(element.value || "").length;
      if (typeof element.setSelectionRange === "function") {
        element.setSelectionRange(length, length);
      }
      return;
    }
    const selection = window.getSelection();
    const range = document.createRange();
    range.selectNodeContents(element);
    range.collapse(false);
    selection.removeAllRanges();
    selection.addRange(range);
  } catch (_err) {
    // Selection is best effort.
  }
}

function pressEnter(element) {
  focusComposerEnd(element);
  const options = {
    key: "Enter",
    code: "Enter",
    keyCode: 13,
    which: 13,
    shiftKey: false,
    isComposing: false,
    bubbles: true,
    cancelable: true
  };
  try {
    element.dispatchEvent(new KeyboardEvent("keydown", options));
  } catch (_err) {
    // Try the remaining events.
  }
  try {
    element.dispatchEvent(new KeyboardEvent("keypress", options));
  } catch (_err) {
    // Try the remaining events.
  }
  try {
    element.dispatchEvent(new KeyboardEvent("keyup", options));
  } catch (_err) {
    // Done.
  }
}

function clickElement(button) {
  if (!button) return;
  try {
    button.focus();
  } catch (_err) {
    // Ignore.
  }
  if (typeof button.click === "function") {
    button.click();
    return;
  }
  button.dispatchEvent(
    new MouseEvent("click", {
      bubbles: true,
      cancelable: true,
      view: window,
      button: 0
    })
  );
}

function dispatchPointerClickSequence(button) {
  if (!button) return;
  try {
    button.focus();
  } catch (_err) {
    // Ignore.
  }
  const options = {
    bubbles: true,
    cancelable: true,
    view: window,
    button: 0
  };
  try {
    button.dispatchEvent(new PointerEvent("pointerdown", options));
  } catch (_err) {
    // Continue with the mouse sequence.
  }
  try {
    button.dispatchEvent(new MouseEvent("mousedown", options));
  } catch (_err) {
    // Continue.
  }
  try {
    button.dispatchEvent(new PointerEvent("pointerup", options));
  } catch (_err) {
    // Continue.
  }
  try {
    button.dispatchEvent(new MouseEvent("mouseup", options));
  } catch (_err) {
    // Continue.
  }
  try {
    button.dispatchEvent(new MouseEvent("click", options));
  } catch (_err) {
    // Ignore.
  }
}

function requestFormSubmit(composer, button) {
  let form = null;
  try {
    form = composer && composer.closest ? composer.closest("form") : null;
  } catch (_err) {
    form = null;
  }
  if (!form) return false;

  if (typeof form.requestSubmit === "function") {
    // Required because requestSubmit() would otherwise perform a native
    // navigation when no React onSubmit handler calls preventDefault().
    const guard = (event) => event.preventDefault();
    window.addEventListener("submit", guard, true);
    try {
      let submitter = null;
      try {
        if (button && button.form === form && !isDisabled(button)) submitter = button;
      } catch (_err) {
        submitter = null;
      }
      if (submitter) form.requestSubmit(submitter);
      else form.requestSubmit();
      return true;
    } catch (_err) {
      // Fall through to a synthetic submit event.
    } finally {
      window.removeEventListener("submit", guard, true);
    }
  }

  try {
    const options = { bubbles: true, cancelable: true };
    try {
      if (button && button.form === form) options.submitter = button;
    } catch (_err) {
      // No submitter.
    }
    let event;
    try {
      event = new SubmitEvent("submit", options);
    } catch (_err) {
      event = new Event("submit", { bubbles: true, cancelable: true });
    }
    // React's onSubmit still runs, while navigation is suppressed even if the
    // page has no handler at all.
    event.preventDefault();
    form.dispatchEvent(event);
    return true;
  } catch (_err) {
    return false;
  }
}

/* ----- message reader: new 2026-12 layout + legacy fallback --------- */

function legacyAssistantNodes() {
  return visibleNodes(ASSISTANT_SELECTORS);
}

function legacyUserNodes() {
  return visibleNodes(USER_SELECTORS);
}

function legacyTurnNodes() {
  return visibleNodes(CONVERSATION_TURN_SELECTORS);
}

function legacyMessageUnits() {
  const units = [];
  for (const node of legacyUserNodes()) {
    units.push({
      node,
      role: "user",
      key: "",
      text: elementText(node)
    });
  }
  for (const node of legacyAssistantNodes()) {
    units.push({
      node,
      role: "assistant",
      key: "",
      text: elementText(node)
    });
  }
  return units;
}

function newMessageUnitKey(node) {
  if (!node || !node.getAttribute) return "";
  return (
    node.getAttribute("data-content-search-unit-key") ||
    node.getAttribute("data-chatgpt-search-unit-key") ||
    ""
  );
}

function newMessageRole(node) {
  if (!node) return "";
  const key = newMessageUnitKey(node).trim();
  const match = NEW_MESSAGE_ROLE_SUFFIX_RE.exec(key);
  if (match) return match[1].toLowerCase();
  const author = node.getAttribute
    ? node.getAttribute("data-message-author-role")
    : "";
  if (author === "user" || author === "assistant") return author;
  if (node.hasAttribute && node.hasAttribute("data-chatgpt-assistant-response")) {
    return "assistant";
  }
  if (node.querySelector) {
    if (node.querySelector("[data-user-message-bubble]")) return "user";
    if (node.querySelector("[data-markdown-text-style]")) return "assistant";
  }
  return "";
}

function newMessageText(node, role) {
  if (!node) return "";
  const selectors =
    role === "user" ? NEW_USER_BODY_SELECTORS : NEW_ASSISTANT_BODY_SELECTORS;
  for (const selector of selectors) {
    let body = null;
    try {
      body = node.querySelector(selector);
    } catch (_err) {
      body = null;
    }
    if (!body) continue;
    const text = elementText(body);
    if (text) return text;
  }
  // The unit node itself may be the body (for example a legacy-style
  // [data-message-author-role] element). For new units with no body we return
  // empty instead of accidentally reading the "ChatGPT 说：" / "你说：" label.
  if (!newMessageUnitKey(node)) return elementText(node);
  return "";
}

function getNewMessageUnits() {
  let nodes = probeQueryAll(NEW_MESSAGE_UNIT_SELECTOR, document);
  let source = "content-search-unit";
  if (nodes.length === 0) {
    for (const selector of NEW_MESSAGE_UNIT_FALLBACK_SELECTORS) {
      nodes = probeQueryAll(selector, document);
      if (nodes.length > 0) {
        source = "chatgpt-search-unit";
        break;
      }
    }
  }
  const seen = new Set();
  const units = [];
  for (const node of nodes) {
    if (seen.has(node)) continue;
    seen.add(node);
    if (!isVisible(node)) continue;
    const role = newMessageRole(node);
    if (role !== "user" && role !== "assistant") continue;
    units.push({
      node,
      role,
      key: newMessageUnitKey(node).trim(),
      text: newMessageText(node, role),
      source
    });
  }
  return units;
}

function getMessageUnits() {
  const newUnits = getNewMessageUnits();
  return newUnits.length > 0 ? newUnits : legacyMessageUnits();
}

function getMessageMode() {
  return getNewMessageUnits().length > 0
    ? "new-search-unit"
    : "legacy-selectors";
}

function getAssistantNodes() {
  const units = getNewMessageUnits();
  if (units.length > 0) {
    return units.filter((unit) => unit.role === "assistant").map((unit) => unit.node);
  }
  return legacyAssistantNodes();
}

function getUserNodes() {
  const units = getNewMessageUnits();
  if (units.length > 0) {
    return units.filter((unit) => unit.role === "user").map((unit) => unit.node);
  }
  return legacyUserNodes();
}

function getConversationTurnNodes() {
  const newTurns = visibleNodes(NEW_TURN_SELECTORS);
  if (newTurns.length > 0) return newTurns;
  return legacyTurnNodes();
}

function getAssistantText(node) {
  if (!node) return "";
  if (newMessageUnitKey(node)) {
    return newMessageText(node, "assistant");
  }
  return elementText(node);
}

function getNewAssistantUnits() {
  return getNewMessageUnits().filter((unit) => unit.role === "assistant");
}

function newReplyContext(baseline) {
  const units = getNewMessageUnits();
  let lastUserIndex = -1;
  for (let i = units.length - 1; i >= 0; i -= 1) {
    if (units[i].role === "user") {
      lastUserIndex = i;
      break;
    }
  }
  const lastUser = lastUserIndex >= 0 ? units[lastUserIndex] : null;
  const knownUserKeys = Array.isArray(baseline.userKeys) ? baseline.userKeys : [];
  const allUsers = units.filter((unit) => unit.role === "user");
  let userIsNew = false;
  if (lastUser) {
    if (lastUser.key) {
      userIsNew = !knownUserKeys.includes(lastUser.key);
    } else {
      userIsNew =
        allUsers.length > baseline.userCount ||
        (baseline.normalizedPrompt !== "" &&
          normalizeForCompare(lastUser.text) === baseline.normalizedPrompt &&
          normalizeForCompare(baseline.lastUserText || "") !==
            baseline.normalizedPrompt);
    }
  }
  const after =
    lastUserIndex >= 0
      ? units
          .slice(lastUserIndex + 1)
          .filter((unit) => unit.role === "assistant")
      : [];
  return { lastUser, userIsNew, after };
}

function isAssistantReplyFinal(unit) {
  if (!unit || !unit.node) return false;
  try {
    const node = unit.node;
    // Probe2 shows data-final-response / data-local-conversation-final-assistant
    // on an ANCESTOR of the assistant unit (inside the turn), so check closest
    // first and keep querySelector as a fallback for nested markers.
    if (
      (node.closest && node.closest("[data-final-response]")) ||
      (node.querySelector && node.querySelector("[data-final-response]"))
    ) {
      return true;
    }
    if (
      (node.closest &&
        node.closest('[data-local-conversation-final-assistant="true"]')) ||
      (node.querySelector &&
        node.querySelector('[data-local-conversation-final-assistant="true"]'))
    ) {
      return true;
    }
    const turn = node.closest("[data-turn-key], [data-content-search-turn-key]");
    if (turn) {
      const state = turn.querySelector("[data-talvt-turn-state]");
      if (
        state &&
        state.getAttribute("data-talvt-turn-state") === "complete"
      ) {
        return true;
      }
    }
  } catch (_err) {
    // Completion hints are optional; stability + stop-button checks still work.
  }
  return false;
}

function isAssistantReplyGenerating(unit) {
  if (!unit || !unit.node) return false;
  try {
    const turn = unit.node.closest(
      "[data-turn-key], [data-content-search-turn-key]"
    );
    if (!turn) return false;
    const state = turn.querySelector("[data-talvt-turn-state]");
    if (!state) return false;
    const value = String(
      state.getAttribute("data-talvt-turn-state") || ""
    ).toLowerCase();
    // Observed completed turns carry "complete". Anything else is treated as
    // still generating, but only for the turn that owns the new reply.
    return value !== "" && value !== "complete";
  } catch (_err) {
    return false;
  }
}

function capturePageBaseline(composer, promptText) {
  const newUnits = getNewMessageUnits();
  const units = newUnits.length > 0 ? newUnits : legacyMessageUnits();
  const users = units.filter((unit) => unit.role === "user");
  const assistants = units.filter((unit) => unit.role === "assistant");
  const turns = getConversationTurnNodes();
  const lastAssistant = assistants[assistants.length - 1] || null;
  const lastUser = users[users.length - 1] || null;
  const prompt = typeof promptText === "string" ? promptText : "";
  return {
    messageMode: newUnits.length > 0 ? "new-search-unit" : "legacy-selectors",
    messageCount: units.length,
    assistantCount: assistants.length,
    assistantKeys: assistants.map((unit) => unit.key).filter(Boolean),
    lastAssistantKey: lastAssistant ? lastAssistant.key : "",
    lastAssistantText: lastAssistant ? lastAssistant.text : "",
    userCount: users.length,
    userKeys: users.map((unit) => unit.key).filter(Boolean),
    lastUserKey: lastUser ? lastUser.key : "",
    lastUserText: lastUser ? lastUser.text : "",
    turnCount: turns.length,
    pageConversationId: getPageConversationId(),
    stopVisible: hasStopButton(),
    composerTextLength: composer ? getComposerText(composer).length : 0,
    promptText: prompt,
    normalizedPrompt: normalizeForCompare(prompt)
  };
}

function getSendEvidence(composer, baseline) {
  const newUnits = getNewMessageUnits();
  const mode = newUnits.length > 0 ? "new-search-unit" : "legacy-selectors";
  const units = newUnits.length > 0 ? newUnits : legacyMessageUnits();
  const assistants = units.filter((unit) => unit.role === "assistant");
  const users = units.filter((unit) => unit.role === "user");
  const assistantCount = assistants.length;
  const lastAssistant = assistants[assistantCount - 1] || null;
  const lastAssistantText = lastAssistant ? lastAssistant.text : "";
  const knownAssistantKeys = Array.isArray(baseline.assistantKeys)
    ? baseline.assistantKeys
    : [];
  const assistantCountIncreased = assistantCount > baseline.assistantCount;
  const assistantKeyChanged = !!(
    lastAssistant &&
    lastAssistant.key &&
    !knownAssistantKeys.includes(lastAssistant.key)
  );
  const assistantTextChanged =
    lastAssistantText !== "" &&
    lastAssistantText !== baseline.lastAssistantText;
  const assistantChanged =
    assistantCountIncreased || assistantKeyChanged || assistantTextChanged;

  const userCount = users.length;
  const lastUser = users[userCount - 1] || null;
  const lastUserText = lastUser ? lastUser.text : "";
  const knownUserKeys = Array.isArray(baseline.userKeys)
    ? baseline.userKeys
    : [];
  const userCountIncreased = userCount > baseline.userCount;
  const userKeyChanged = !!(
    lastUser &&
    lastUser.key &&
    !knownUserKeys.includes(lastUser.key)
  );
  const userTextChanged =
    lastUserText !== "" && lastUserText !== baseline.lastUserText;
  const promptNorm = baseline.normalizedPrompt || "";
  const lastUserMatchesPrompt = !!(
    lastUser &&
    promptNorm !== "" &&
    normalizeForCompare(lastUser.text) === promptNorm
  );
  const newUserTurn =
    userKeyChanged ||
    (mode === "legacy-selectors" && userCountIncreased) ||
    (userCountIncreased &&
      (promptNorm === "" || lastUserMatchesPrompt)) ||
    (userTextChanged &&
      (promptNorm === "" || lastUserMatchesPrompt));

  const turns = getConversationTurnNodes();
  const turnCount = turns.length;
  const turnCountIncreased = turnCount > baseline.turnCount;

  const composerConnected = !!(composer && composer.isConnected);
  const composerText = composerConnected ? getComposerText(composer) : "";
  const composerCleared =
    !composerConnected || normalizeForCompare(composerText) === "";

  const pageConversationId = getPageConversationId();
  const pageChanged = pageConversationId !== baseline.pageConversationId;
  const stopVisible = hasStopButton();

  const turnEvidence =
    newUserTurn ||
    assistantChanged ||
    turnCountIncreased ||
    stopVisible ||
    pageChanged;
  const confirmed = composerCleared && turnEvidence;
  const anySignal = composerCleared || turnEvidence;

  return {
    messageMode: mode,
    confirmed,
    anySignal,
    composerConnected,
    composerCleared,
    composerTextLength: composerText.length,
    newUserTurn,
    newUserKey: userKeyChanged,
    lastUserMatchesPrompt,
    userCount,
    userCountIncreased,
    userTextChanged,
    assistantCount,
    assistantChanged,
    assistantCountIncreased,
    assistantKeyChanged,
    assistantTextChanged,
    turnCount,
    turnCountIncreased,
    stopVisible,
    pageConversationId,
    pageChanged
  };
}

async function observeSendResult(composer, baseline, observeMs, hardDeadline) {
  const end = Math.min(Date.now() + observeMs, hardDeadline || Infinity);
  let evidence = getSendEvidence(composer, baseline);
  while (!evidence.confirmed && Date.now() < end) {
    await sleep(SEND_POLL_MS);
    evidence = getSendEvidence(composer, baseline);
  }
  return { confirmed: evidence.confirmed, evidence };
}

function summarizeBaseline(baseline) {
  if (!baseline) return null;
  return {
    messageMode: baseline.messageMode,
    messageCount: baseline.messageCount,
    assistantCount: baseline.assistantCount,
    assistantKeysCount: Array.isArray(baseline.assistantKeys)
      ? baseline.assistantKeys.length
      : 0,
    lastAssistantKey: baseline.lastAssistantKey,
    lastAssistantTextLength: String(baseline.lastAssistantText || "").length,
    userCount: baseline.userCount,
    userKeysCount: Array.isArray(baseline.userKeys)
      ? baseline.userKeys.length
      : 0,
    lastUserKey: baseline.lastUserKey,
    lastUserTextLength: String(baseline.lastUserText || "").length,
    promptTextLength: String(baseline.promptText || "").length,
    turnCount: baseline.turnCount,
    pageConversationId: baseline.pageConversationId,
    stopVisible: baseline.stopVisible,
    composerTextLength: baseline.composerTextLength
  };
}

function messageReaderSummary() {
  const newUnits = getNewMessageUnits();
  const units = newUnits.length > 0 ? newUnits : legacyMessageUnits();
  const users = units.filter((unit) => unit.role === "user");
  const assistants = units.filter((unit) => unit.role === "assistant");
  const lastAssistant = assistants[assistants.length - 1] || null;
  const lastUser = users[users.length - 1] || null;
  return {
    mode: newUnits.length > 0 ? "new-search-unit" : "legacy-selectors",
    newMessageUnitCount: newUnits.length,
    messageCount: units.length,
    userCount: users.length,
    assistantCount: assistants.length,
    lastUserKey: lastUser ? lastUser.key : "",
    lastAssistantKey: lastAssistant ? lastAssistant.key : "",
    lastUserTextLength: lastUser ? String(lastUser.text || "").length : 0,
    lastAssistantTextLength: lastAssistant
      ? String(lastAssistant.text || "").length
      : 0,
    stopVisible: hasStopButton(),
    pageConversationId: getPageConversationId()
  };
}

function collectButtonCandidates(composer, limit) {
  let scope = null;
  try {
    scope = composer && composer.closest ? composer.closest("form") : null;
  } catch (_err) {
    scope = null;
  }
  let nodes;
  try {
    nodes = Array.from(
      (scope || document).querySelectorAll('button, [role="button"]')
    );
  } catch (_err) {
    return [];
  }
  const out = [];
  for (const node of nodes) {
    if (!isVisible(node)) continue;
    if (!scope) {
      const label = buttonLabelText(node);
      if (!/send|submit|发送|提交|stop|停止/i.test(label)) continue;
    }
    out.push(describeElement(node, true));
    if (out.length >= limit) break;
  }
  return out;
}

/* ----- no-send DOM probe ------------------------------------------ */

function probeQueryAll(selector, root) {
  try {
    return Array.from((root || document).querySelectorAll(selector));
  } catch (_err) {
    return [];
  }
}

function limitedOuterHtml(element, limit) {
  const max = limit || PROBE_HTML_LIMIT;
  let html = "";
  try {
    html =
      element && typeof element.outerHTML === "string" ? element.outerHTML : "";
  } catch (_err) {
    return "";
  }
  if (html.length <= max) return html;
  const suffix = "...<truncated>";
  return html.slice(0, Math.max(0, max - suffix.length)) + suffix;
}

function probeNodeSummary(node) {
  const info = describeElement(node, true) || {};
  info.outerHTML = limitedOuterHtml(node, PROBE_HTML_LIMIT);
  return info;
}

function probeComposerSummary(composer) {
  const info = Object.assign({ found: true }, describeElement(composer, false));
  info.isContentEditable = !!composer.isContentEditable;
  info.textLength = getComposerText(composer).length;
  info.matchedComposerSelectors = [];
  for (const selector of COMPOSER_SELECTORS) {
    try {
      if (composer.matches(selector)) info.matchedComposerSelectors.push(selector);
    } catch (_err) {
      // Ignore selectors the browser does not understand.
    }
  }
  try {
    info.isInsideForm = !!composer.closest("form");
    info.isInsideMain = !!composer.closest("main");
    info.isInsideFooter = !!composer.closest("footer");
    info.isProseMirror =
      !!(composer.classList && composer.classList.contains("ProseMirror"));
  } catch (_err) {
    // Optional context only.
  }
  info.isWritingBlock = isWritingBlockNode(composer);
  info.isSelectedByFindComposer = composer === findComposer();
  info.outerHTML = limitedOuterHtml(composer, PROBE_HTML_LIMIT);
  return info;
}

function findProbeScope(composer) {
  let form = null;
  let footer = null;
  try {
    form = composer.closest("form");
  } catch (_err) {
    form = null;
  }
  try {
    footer = composer.closest("footer");
  } catch (_err) {
    footer = null;
  }
  if (footer) return { node: footer, reason: "nearest_footer" };
  if (form) return { node: form, reason: "nearest_form" };
  let node = composer.parentElement;
  let steps = 0;
  while (node && steps < 3 && node !== document.body) {
    node = node.parentElement;
    steps += 1;
  }
  if (node) return { node: node, reason: "ancestor_" + steps };
  return { node: composer.parentElement || null, reason: "fallback_parent" };
}

function collectDomProbe(composer, originalText, fillOk, fillError) {
  const scopeInfo = findProbeScope(composer);
  const scope = scopeInfo.node;
  const nearbyNodes = scope ? probeQueryAll(PROBE_NEARBY_SELECTOR, scope) : [];
  const seenNearby = new Set();
  const nearbyElements = [];
  for (const node of nearbyNodes) {
    if (seenNearby.has(node)) continue;
    seenNearby.add(node);
    if (nearbyElements.length >= PROBE_NEARBY_LIMIT) break;
    nearbyElements.push(probeNodeSummary(node));
  }

  const ancestors = [];
  let parent = composer.parentElement;
  let depth = 1;
  while (parent && depth <= 3) {
    ancestors.push(Object.assign({ level: depth }, probeNodeSummary(parent)));
    parent = parent.parentElement;
    depth += 1;
  }

  let form = null;
  let footer = null;
  try {
    form = composer.closest("form");
  } catch (_err) {
    form = null;
  }
  try {
    footer = composer.closest("footer");
  } catch (_err) {
    footer = null;
  }

  const messageStructure = {};
  for (const def of PROBE_MESSAGE_DEFS) {
    const nodes = probeQueryAll(def.selector, document);
    const visible = nodes.filter((node) => isVisible(node));
    const sample = visible[0] || nodes[0] || null;
    messageStructure[def.key] = {
      selector: def.selector,
      count: nodes.length,
      visibleCount: visible.length,
      sample: sample ? probeNodeSummary(sample) : null
    };
  }

  const authorNodes = probeQueryAll("[data-message-author-role]", document);
  const authorRoleCounts = {};
  const authorRoleVisibleCounts = {};
  const authorRoleSamples = [];
  const seenRoles = new Set();
  for (const node of authorNodes) {
    const role = node.getAttribute("data-message-author-role") || "";
    authorRoleCounts[role] = (authorRoleCounts[role] || 0) + 1;
    if (isVisible(node)) {
      authorRoleVisibleCounts[role] =
        (authorRoleVisibleCounts[role] || 0) + 1;
    }
    if (!seenRoles.has(role) && authorRoleSamples.length < 6) {
      seenRoles.add(role);
      const sample = probeNodeSummary(node);
      sample.authorRole = role;
      authorRoleSamples.push(sample);
    }
  }

  const allTestIdNodes = probeQueryAll("[data-testid]", document);
  const dataTestIds = [];
  const dataTestIdCounts = {};
  let dataTestIdsTruncated = false;
  for (const node of allTestIdNodes) {
    const value = node.getAttribute("data-testid") || "";
    if (!value) continue;
    if (Object.prototype.hasOwnProperty.call(dataTestIdCounts, value)) {
      dataTestIdCounts[value] += 1;
    } else if (dataTestIds.length < 120) {
      dataTestIds.push(value);
      dataTestIdCounts[value] = 1;
    } else {
      dataTestIdsTruncated = true;
    }
  }

  const pmNodes = probeQueryAll(".ProseMirror", document);
  const editableNodes = probeQueryAll('[contenteditable="true"]', document);
  const hitComposerIndex = pmNodes.findIndex(
    (node) => node === composer || node.contains(composer)
  );
  const editors = [];
  for (let i = 0; i < pmNodes.length && i < PROBE_EDITOR_LIMIT; i += 1) {
    const node = pmNodes[i];
    const summary = probeNodeSummary(node);
    summary.index = i;
    summary.isHitComposer =
      node === composer || (node !== composer && node.contains(composer));
    summary.insideForm = !!node.closest("form");
    summary.insideMain = !!node.closest("main");
    summary.isWritingBlock = isWritingBlockNode(node);
    summary.isRealComposer = node === composer;
    summary.textLength = getComposerText(node).length;
    editors.push(summary);
  }

  let otherContentEditableTotal = 0;
  const otherContentEditableSamples = [];
  for (const node of editableNodes) {
    let isPM = false;
    try {
      isPM = !!(node.classList && node.classList.contains("ProseMirror"));
    } catch (_err) {
      isPM = false;
    }
    if (isPM) continue;
    otherContentEditableTotal += 1;
    if (otherContentEditableSamples.length < 5) {
      const summary = probeNodeSummary(node);
      summary.insideForm = !!node.closest("form");
      summary.insideMain = !!node.closest("main");
      otherContentEditableSamples.push(summary);
    }
  }

  return {
    probeVersion: 1,
    at: new Date().toISOString(),
    pagePath: (window.location && window.location.pathname) || "",
    pageConversationId: getPageConversationId(),
    pollConversationId: getPollConversationId(),
    targetConversationId: getPollConversationId(),
    stopButtonVisible: hasStopButton(),
    fill: {
      ok: !!fillOk,
      error: fillError || null,
      probeTextLength: getComposerText(composer).length,
      originalTextLength: originalText.length
    },
    composer: probeComposerSummary(composer),
    composerAncestors: ancestors,
    form: form
      ? Object.assign({ found: true }, probeNodeSummary(form))
      : { found: false },
    footer: footer
      ? Object.assign({ found: true }, probeNodeSummary(footer))
      : { found: false },
    nearbyScope: scope
      ? Object.assign({ reason: scopeInfo.reason }, probeNodeSummary(scope))
      : { reason: scopeInfo.reason, found: false },
    nearbySelector: PROBE_NEARBY_SELECTOR,
    nearbyTotal: nearbyNodes.length,
    nearbyLimit: PROBE_NEARBY_LIMIT,
    nearbyTruncated: nearbyNodes.length > nearbyElements.length,
    nearbyElements,
    messageStructure,
    authorRoleCounts,
    authorRoleVisibleCounts,
    authorRoleSamples,
    dataTestIds,
    dataTestIdCounts,
    dataTestIdsTruncated,
    prosemirror: {
      totalCount: pmNodes.length,
      visibleCount: pmNodes.filter((node) => isVisible(node)).length,
      editorLimit: PROBE_EDITOR_LIMIT,
      hitComposerIndex,
      hitComposerIsProseMirror: hitComposerIndex >= 0,
      activeComposerIsProseMirror:
        hitComposerIndex >= 0 || (pmNodes.includes(composer) ? true : false),
      editors,
      otherContentEditableTotal,
      otherContentEditableSamples
    },
    originalComposerTextLength: originalText.length
  };
}

function probeByteLength(value) {
  try {
    const text = JSON.stringify(value);
    if (typeof TextEncoder !== "undefined") {
      return new TextEncoder().encode(text).length;
    }
    return text.length;
  } catch (_err) {
    return 0;
  }
}

function fitProbeToBudget(data, budgetBytes) {
  data.probeTruncated = false;
  if (probeByteLength(data) <= budgetBytes) return data;
  data.probeTruncated = true;

  while (
    Array.isArray(data.nearbyElements) &&
    data.nearbyElements.length > 0 &&
    probeByteLength(data) > budgetBytes
  ) {
    data.nearbyElements.pop();
    data.nearbyTruncated = true;
  }
  while (
    Array.isArray(data.authorRoleSamples) &&
    data.authorRoleSamples.length > 0 &&
    probeByteLength(data) > budgetBytes
  ) {
    data.authorRoleSamples.pop();
  }
  while (
    Array.isArray(data.dataTestIds) &&
    data.dataTestIds.length > 0 &&
    probeByteLength(data) > budgetBytes
  ) {
    const value = data.dataTestIds.pop();
    if (data.dataTestIdCounts) delete data.dataTestIdCounts[value];
    data.dataTestIdsTruncated = true;
  }
  if (data.messageStructure) {
    for (const key of Object.keys(data.messageStructure)) {
      if (probeByteLength(data) <= budgetBytes) break;
      const entry = data.messageStructure[key];
      if (entry && entry.sample && typeof entry.sample.outerHTML === "string") {
        entry.sample.outerHTML =
          entry.sample.outerHTML.slice(0, 148) + "...<trimmed>";
        entry.sampleTrimmed = true;
      }
    }
  }
  if (data.prosemirror && Array.isArray(data.prosemirror.editors)) {
    while (data.prosemirror.editors.length > 0 && probeByteLength(data) > budgetBytes) {
      data.prosemirror.editors.pop();
      data.prosemirror.truncated = true;
    }
  }
  const shrinkSummary = (obj) => {
    if (obj && typeof obj.outerHTML === "string" && obj.outerHTML.length > 140) {
      obj.outerHTML = obj.outerHTML.slice(0, 128) + "...<trimmed>";
    }
  };
  if (probeByteLength(data) > budgetBytes) {
    shrinkSummary(data.composer);
    if (Array.isArray(data.composerAncestors)) {
      data.composerAncestors.forEach(shrinkSummary);
    }
    shrinkSummary(data.form);
    shrinkSummary(data.footer);
    shrinkSummary(data.nearbyScope);
  }
  if (probeByteLength(data) > budgetBytes && data.prosemirror) {
    data.prosemirror.otherContentEditableSamples = [];
    data.dataTestIdCounts = {};
  }
  if (probeByteLength(data) > budgetBytes && data.thread) {
    fitThreadProbeToBudget(data.thread, 16 * 1024);
    data.threadProbeTrimmed = true;
  }
  return data;
}

/* ----- read-only thread/message probe (probe2) -------------------- */

function truncateProbeText(text, limit) {
  const value = String(text == null ? "" : text);
  if (value.length <= limit) return value;
  return value.slice(0, Math.max(0, limit - 14)) + "...<trimmed>";
}

function writingBlockNodes() {
  // Use the first selector that finds anything as the canonical message-block
  // set, so nested writing-block wrappers are not double-counted.
  const selectors = [
    '[data-testid="chatgpt-writing-block"]',
    ".writing-block-editor",
    ".chatgpt-writing-block",
    '[aria-label="开始写作"][contenteditable="true"]'
  ];
  for (const selector of selectors) {
    const nodes = probeQueryAll(selector, document);
    if (nodes.length > 0) return nodes.slice(0, PROBE2_BLOCK_LIMIT);
  }
  return [];
}

function writingBlockEditor(block) {
  if (!block) return null;
  if (
    block.matches &&
    block.matches('.ProseMirror[contenteditable="true"], [contenteditable="true"]')
  ) {
    return block;
  }
  for (const selector of [
    '.ProseMirror[contenteditable="true"]',
    '[contenteditable="true"]'
  ]) {
    try {
      const node = block.querySelector(selector);
      if (node) return node;
    } catch (_err) {
      // Try the next selector.
    }
  }
  return null;
}

function probe2BlockCountIn(node, blocks) {
  if (!node) return 0;
  let count = 0;
  for (const block of blocks) {
    if (node === block || node.contains(block)) count += 1;
  }
  return count;
}

function probe2NodeSummary(node, htmlLimit) {
  if (!node) return null;
  const info = describeElement(node, true) || {};
  info.outerHTML = limitedOuterHtml(node, htmlLimit || 320);
  info.className = String(node.className || "").slice(0, 160);
  info.childElementCount = node.childElementCount || 0;
  info.textLength = String(node.innerText || node.textContent || "").length;
  info.dataAttrs = {};
  try {
    let count = 0;
    for (const attr of Array.from(node.attributes || [])) {
      if (!attr.name.startsWith("data-")) continue;
      if (count >= 12) break;
      info.dataAttrs[attr.name] = String(attr.value || "").slice(0, 100);
      count += 1;
    }
  } catch (_err) {
    info.dataAttrs = {};
  }
  return info;
}

function probe2ButtonSummary(node) {
  const info = probe2NodeSummary(node, 260);
  info.label = buttonLabelText(node).replace(/\s+/g, " ").trim().slice(0, 160);
  info.disabled = isDisabled(node);
  return info;
}

function probe2Buttons(scope, limit) {
  if (!scope) return [];
  const nodes = probeQueryAll(
    'button, [role="button"], input[type="submit"]',
    scope
  );
  const out = [];
  const seen = new Set();
  for (const node of nodes) {
    if (out.length >= limit) break;
    if (!isVisible(node)) continue;
    const label = buttonLabelText(node).replace(/\s+/g, " ").trim();
    const key =
      label + "|" + (node.getAttribute("data-testid") || "") + "|" + (node.getAttribute("aria-label") || "");
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(probe2ButtonSummary(node));
  }
  return out;
}

function probe2RoleLabels(scope, limit) {
  if (!scope) return [];
  const out = [];
  const seen = new Set();
  const candidates = probeQueryAll(
    "h1, h2, h3, h4, h5, h6, div, span, p, label, button, strong, em, header",
    scope
  );
  for (const node of candidates) {
    if (out.length >= limit) break;
    let ownText = "";
    try {
      for (const child of Array.from(node.childNodes || [])) {
        if (child.nodeType === 3) ownText += child.textContent;
      }
    } catch (_err) {
      ownText = "";
    }
    ownText = ownText.replace(/\s+/g, " ").trim();
    const aria = String(node.getAttribute("aria-label") || "").trim();
    let candidate = ownText;
    if (!candidate || candidate.length > 90) candidate = aria;
    if (!candidate || candidate.length > 90) continue;
    if (!PROBE2_ROLE_LABEL_RE.test(candidate)) continue;
    const key = candidate + "|" + node.tagName + "|" + (node.className || "");
    if (seen.has(key)) continue;
    seen.add(key);
    const info = probe2NodeSummary(node, 200);
    info.labelText = candidate;
    info.exactLabel =
      /^(你说|ChatGPT\s*说|You said|ChatGPT said|User|Assistant|你|ChatGPT)\s*[:：]?$/i.test(
        candidate
      );
    out.push(info);
  }
  return out;
}

function probe2RoleHintNodes(scope, limit) {
  if (!scope) return [];
  const nodes = probeQueryAll(
    '[data-message-author-role], [data-author-role], [data-role], [data-turn], ' +
      '[data-testid*="user" i], [data-testid*="assistant" i], [data-testid*="message" i], ' +
      '[class*="user-message" i], [class*="assistant" i], [class*="agent-turn" i]',
    scope
  );
  const out = [];
  for (const node of nodes) {
    if (out.length >= limit) break;
    if (!isVisible(node)) continue;
    out.push(probe2NodeSummary(node, 200));
  }
  return out;
}

function getThreadProbeRoot(blocks) {
  let root = null;
  try {
    root = document.querySelector('[data-request-input-activity-root="true"]');
  } catch (_err) {
    root = null;
  }
  if (!root && blocks.length > 0) {
    let common = blocks[0].parentElement;
    while (common && common !== document.body) {
      if (blocks.every((block) => common.contains(block))) {
        root = common;
        break;
      }
      common = common.parentElement;
    }
  }
  if (!root) root = document.querySelector("main") || document.body;
  return root;
}

function collectThreadProbe(composerArg) {
  const composer = composerArg || findComposer();
  const blocks = writingBlockNodes();
  const root = getThreadProbeRoot(blocks);
  const writingBlockCountsBySelector = {};
  for (const selector of [
    '[data-testid="chatgpt-writing-block"]',
    ".writing-block-editor",
    '[aria-label="开始写作"][contenteditable="true"]'
  ]) {
    writingBlockCountsBySelector[selector] = probeQueryAll(selector, document).length;
  }

  const writingBlocks = [];
  for (let i = 0; i < blocks.length; i += 1) {
    const block = blocks[i];
    const editor = writingBlockEditor(block);
    const editorText = editor ? getComposerText(editor) : "";
    const editorTextContent = editor ? String(editor.textContent || "") : "";
    const blockInnerText = String(block.innerText || block.textContent || "");
    const ancestors = [];
    let ownWrapper = block;
    let node = block.parentElement;
    let depth = 1;
    while (node && depth <= PROBE2_ANCESTOR_LIMIT) {
      const count = probe2BlockCountIn(node, blocks);
      const summary = probe2NodeSummary(node, 320);
      summary.level = depth;
      summary.containsWritingBlocks = count;
      summary.isThreadRoot = node === root;
      summary.hasButtons = probeQueryAll('button, [role="button"]', node).length > 0;
      ancestors.push(summary);
      if (count === 1) ownWrapper = node;
      if (node === root) break;
      node = node.parentElement;
      depth += 1;
    }

    const parentOfWrapper = ownWrapper.parentElement;
    const wrapperParentSingleBlock =
      !!parentOfWrapper && probe2BlockCountIn(parentOfWrapper, blocks) === 1;
    const prevSibling = ownWrapper.previousElementSibling;
    const nextSibling = ownWrapper.nextElementSibling;
    const ownButtons = probe2Buttons(ownWrapper, 12);
    const parentButtons = wrapperParentSingleBlock
      ? probe2Buttons(parentOfWrapper, 20)
      : [];

    const roleLabels = [];
    const labelKeys = new Set();
    const addLabels = (scope, limit) => {
      for (const label of probe2RoleLabels(scope, limit)) {
        const key = label.labelText + "|" + label.tag + "|" + label.className;
        if (labelKeys.has(key)) continue;
        labelKeys.add(key);
        roleLabels.push(label);
      }
    };
    addLabels(ownWrapper, 8);
    if (wrapperParentSingleBlock) addLabels(parentOfWrapper, 6);
    if (prevSibling) addLabels(prevSibling, 4);
    if (nextSibling) addLabels(nextSibling, 4);

    const roleHintNodes = probe2RoleHintNodes(ownWrapper, 8);
    if (wrapperParentSingleBlock) {
      roleHintNodes.push(...probe2RoleHintNodes(parentOfWrapper, 4));
    }

    const prevSiblingText = prevSibling
      ? String(prevSibling.innerText || prevSibling.textContent || "").slice(0, 120)
      : "";
    const labelBlob =
      roleLabels.map((item) => item.labelText).join(" ") + " " + prevSiblingText;
    const buttonBlob = ownButtons
      .concat(parentButtons)
      .map((item) => item.label)
      .join(" ");
    const hintBlob = roleHintNodes
      .map((item) =>
        [item.dataTestid, item.ariaLabel, item.className, item.text].join(" ")
      )
      .join(" ");

    let roleGuess = "unknown";
    const roleEvidence = [];
    if (/ChatGPT\s*说|ChatGPT\s*said/i.test(labelBlob)) {
      roleGuess = "assistant";
      roleEvidence.push("label:ChatGPT说");
    } else if (/你说|You said/i.test(labelBlob)) {
      roleGuess = "user";
      roleEvidence.push("label:你说");
    }
    if (roleGuess === "unknown") {
      if (/assistant|agent-turn/i.test(hintBlob)) {
        roleGuess = "assistant";
        roleEvidence.push("hint:assistant");
      } else if (/user-message|author-role[^ ]*user/i.test(hintBlob)) {
        roleGuess = "user";
        roleEvidence.push("hint:user");
      }
    }
    if (roleGuess === "unknown") {
      if (/(edit message|编辑消息|修改消息|编辑此消息)/i.test(buttonBlob)) {
        roleGuess = "user";
        roleEvidence.push("button:edit");
      } else if (
        /(read aloud|朗读|regenerate|重新生成|good response|bad response|好的回答|不好的回答|speak)/i.test(
          buttonBlob
        )
      ) {
        roleGuess = "assistant";
        roleEvidence.push("button:assistant_action");
      }
    }

    writingBlocks.push({
      index: i,
      visible: isVisible(block),
      tag: block.tagName ? block.tagName.toLowerCase() : "",
      dataTestid: block.getAttribute("data-testid") || "",
      ariaLabel: block.getAttribute("aria-label") || "",
      role: block.getAttribute("role") || "",
      className: String(block.className || "").slice(0, 160),
      editorFound: !!editor,
      editorAriaLabel: editor ? editor.getAttribute("aria-label") || "" : "",
      editorIsComposer: !!editor && editor === composer,
      textLength: editorText.length,
      textPreview: editorText.replace(/\s+/g, " ").trim().slice(0, 220),
      textTail: editorText.replace(/\s+/g, " ").trim().slice(-140),
      editorInnerTextLength: editorText.length,
      editorTextContentLength: editorTextContent.length,
      editorTextContentPreview: editorTextContent
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 220),
      blockInnerTextLength: blockInnerText.length,
      blockTextPreview: blockInnerText.replace(/\s+/g, " ").trim().slice(0, 160),
      outerHTML: limitedOuterHtml(block, PROBE_HTML_LIMIT_PROBE2),
      editorOuterHTML: editor
        ? limitedOuterHtml(editor, PROBE_HTML_LIMIT_PROBE2)
        : "",
      wrapper: Object.assign(
        {
          howChosen:
            ownWrapper === block
              ? "block_itself"
              : ownWrapper === root
                ? "thread_root"
                : "highest_ancestor_with_only_this_block"
        },
        probe2NodeSummary(ownWrapper, PROBE_HTML_LIMIT_PROBE2)
      ),
      ancestors,
      wrapperButtons: ownButtons,
      parentButtons,
      previousSibling: prevSibling
        ? probe2NodeSummary(prevSibling, 500)
        : null,
      nextSibling: nextSibling ? probe2NodeSummary(nextSibling, 500) : null,
      roleLabels,
      roleHintNodes,
      roleGuess,
      roleEvidence
    });
  }

  const directChildren = [];
  if (root) {
    for (const child of Array.from(root.children || []).slice(0, 40)) {
      const info = probe2NodeSummary(child, 280);
      info.blockIndexes = [];
      for (let i = 0; i < blocks.length; i += 1) {
        if (child === blocks[i] || child.contains(blocks[i])) {
          info.blockIndexes.push(i);
        }
      }
      info.hasWritingBlock = info.blockIndexes.length > 0;
      info.buttonCount = probeQueryAll(
        'button, [role="button"]',
        child
      ).length;
      directChildren.push(info);
    }
  }

  const roleSelectorCounts = {};
  for (const selector of [
    "article",
    '[data-testid^="conversation-turn"]',
    "[data-message-author-role]",
    "[data-author-role]",
    "[data-role]",
    "[data-turn]",
    '[data-testid*="user" i]',
    '[data-testid*="assistant" i]',
    '[data-testid*="message" i]',
    '[class*="user-message" i]',
    '[class*="assistant" i]',
    '[class*="agent-turn" i]'
  ]) {
    roleSelectorCounts[selector] = root
      ? probeQueryAll(selector, root).length
      : probeQueryAll(selector, document).length;
  }

  const roleLabelElements = root ? probe2RoleLabels(root, PROBE2_LABEL_LIMIT) : [];
  const threadButtons = root ? probe2Buttons(root, PROBE2_BUTTON_LIMIT) : [];

  return {
    probeVersion: 2,
    at: new Date().toISOString(),
    pagePath: (window.location && window.location.pathname) || "",
    pageConversationId: getPageConversationId(),
    pollConversationId: getPollConversationId(),
    targetConversationId: getPollConversationId(),
    composer: composer ? probeComposerSummary(composer) : { found: false },
    writingBlockCountsBySelector,
    writingBlockCount: blocks.length,
    visibleWritingBlockCount: blocks.filter((block) => isVisible(block)).length,
    writingBlocks,
    threadRoot: root
      ? Object.assign(
          { found: true, directChildCount: (root.children || []).length },
          probe2NodeSummary(root, PROBE_HTML_LIMIT_PROBE2),
          {
            textLength: String(root.innerText || root.textContent || "").length,
            textPreview: elementText(root).slice(0, 320),
            directChildren,
            roleLabelElements,
            buttons: threadButtons
          }
        )
      : { found: false },
    roleSelectorCounts,
    roleLabelElements,
    threadButtons,
    warnings: []
  };
}

function fitThreadProbeToBudget(data, budgetBytes) {
  if (!data) return data;
  data.threadProbeTruncated = false;
  if (probeByteLength(data) <= budgetBytes) return data;
  data.threadProbeTruncated = true;

  const trimHtml = (obj, limit) => {
    if (!obj) return;
    if (typeof obj.outerHTML === "string") {
      obj.outerHTML = truncateProbeText(obj.outerHTML, limit);
    }
    if (typeof obj.editorOuterHTML === "string") {
      obj.editorOuterHTML = truncateProbeText(obj.editorOuterHTML, limit);
    }
  };
  for (const block of data.writingBlocks || []) {
    trimHtml(block, 360);
    trimHtml(block.wrapper, 360);
    trimHtml(block.previousSibling, 240);
    trimHtml(block.nextSibling, 240);
    for (const ancestor of block.ancestors || []) trimHtml(ancestor, 180);
    for (const button of block.wrapperButtons || []) trimHtml(button, 180);
    for (const button of block.parentButtons || []) trimHtml(button, 180);
    for (const label of block.roleLabels || []) trimHtml(label, 140);
  }
  if (data.threadRoot) {
    trimHtml(data.threadRoot, 360);
    for (const child of data.threadRoot.directChildren || []) trimHtml(child, 160);
    for (const label of data.threadRoot.roleLabelElements || []) trimHtml(label, 140);
    for (const button of data.threadRoot.buttons || []) trimHtml(button, 160);
  }
  for (const button of data.threadButtons || []) trimHtml(button, 160);
  for (const label of data.roleLabelElements || []) trimHtml(label, 140);

  const over = () => probeByteLength(data) > budgetBytes;
  while (data.threadRoot && data.threadRoot.directChildren && data.threadRoot.directChildren.length > 0 && over()) {
    data.threadRoot.directChildren.pop();
    data.threadRoot.directChildrenTruncated = true;
  }
  while (data.threadButtons && data.threadButtons.length > 0 && over()) {
    data.threadButtons.pop();
    data.threadButtonsTruncated = true;
  }
  while (data.roleLabelElements && data.roleLabelElements.length > 0 && over()) {
    data.roleLabelElements.pop();
    data.roleLabelsTruncated = true;
  }
  if (data.threadRoot) {
    while (data.threadRoot.roleLabelElements && data.threadRoot.roleLabelElements.length > 0 && over()) {
      data.threadRoot.roleLabelElements.pop();
    }
    while (data.threadRoot.buttons && data.threadRoot.buttons.length > 0 && over()) {
      data.threadRoot.buttons.pop();
    }
  }
  for (const block of data.writingBlocks || []) {
    if (!over()) break;
    for (const ancestor of block.ancestors || []) delete ancestor.outerHTML;
    if (Array.isArray(block.ancestors)) block.ancestorsHtmlTrimmed = true;
    block.roleHintNodes = [];
    for (const button of block.wrapperButtons || []) delete button.outerHTML;
    for (const button of block.parentButtons || []) delete button.outerHTML;
    if (block.previousSibling) delete block.previousSibling.outerHTML;
    if (block.nextSibling) delete block.nextSibling.outerHTML;
    for (const label of block.roleLabels || []) delete label.outerHTML;
  }
  while ((data.writingBlocks || []).length > 1 && over()) {
    data.writingBlocks.pop();
    data.writingBlocksTruncated = true;
  }
  return data;
}

function clearComposer(element) {
  if (!element) return false;
  try {
    element.focus();
  } catch (_err) {
    // Continue with best effort.
  }
  if (element.tagName === "TEXTAREA" || element.tagName === "INPUT") {
    try {
      const prototype =
        element.tagName === "TEXTAREA"
          ? HTMLTextAreaElement.prototype
          : HTMLInputElement.prototype;
      const descriptor = Object.getOwnPropertyDescriptor(prototype, "value");
      if (descriptor && descriptor.set) {
        descriptor.set.call(element, "");
      } else {
        element.value = "";
      }
      element.dispatchEvent(new Event("input", { bubbles: true }));
      element.dispatchEvent(new Event("change", { bubbles: true }));
    } catch (_err) {
      // Verified by the return value below.
    }
    return composerMatches(element, "");
  }
  try {
    const selection = window.getSelection();
    if (selection) {
      const range = document.createRange();
      range.selectNodeContents(element);
      selection.removeAllRanges();
      selection.addRange(range);
      try {
        document.execCommand("delete", false);
      } catch (_err) {
        // Fall through to the textContent fallback.
      }
    }
  } catch (_err) {
    // Fall through to the textContent fallback.
  }
  if (composerMatches(element, "")) return true;
  try {
    element.textContent = "";
    element.dispatchEvent(
      new InputEvent("input", {
        bubbles: true,
        inputType: "deleteContentBackward"
      })
    );
  } catch (_err) {
    // Verified by the return value below.
  }
  return composerMatches(element, "");
}

function restoreComposer(composer, originalText) {
  const result = {
    originalTextLength: originalText.length,
    originalTextWasEmpty: normalizeForCompare(originalText) === "",
    cleared: false,
    restored: false,
    finalTextLength: 0,
    finalMatchesOriginal: false,
    error: ""
  };
  try {
    result.cleared = clearComposer(composer);
    if (result.cleared) {
      if (result.originalTextWasEmpty) {
        result.restored = true;
      } else {
        result.restored = fillComposer(composer, originalText);
      }
    } else {
      // Clear was not confirmed; a full replace may still restore the draft.
      result.restored = fillComposer(composer, originalText);
      result.cleared = composerMatches(composer, "");
    }
  } catch (err) {
    result.error = errorMessage(err);
  }
  result.finalTextLength = getComposerText(composer).length;
  result.finalMatchesOriginal = composerMatches(composer, originalText);
  return result;
}

async function runDomProbe(composer) {
  const originalText = getComposerText(composer);
  let fillOk = false;
  let fillError = "";
  let data = null;
  let restore = null;
  try {
    try {
      fillOk = fillComposer(composer, PROBE_TEXT);
    } catch (err) {
      fillError = errorMessage(err);
    }
    await sleep(fillOk ? PROBE_SETTLE_MS : 200);
    try {
      data = collectDomProbe(composer, originalText, fillOk, fillError);
    } catch (err) {
      data = {
        probeVersion: 1,
        at: new Date().toISOString(),
        pagePath: (window.location && window.location.pathname) || "",
        pageConversationId: getPageConversationId(),
        pollConversationId: getPollConversationId(),
        targetConversationId: getPollConversationId(),
        errors: ["collect_failed: " + errorMessage(err)]
      };
    }
  } finally {
    try {
      restore = restoreComposer(composer, originalText);
    } catch (err) {
      restore = {
        error: errorMessage(err),
        finalMatchesOriginal: false,
        cleared: false,
        restored: false
      };
    }
    await sleep(PROBE_RESTORE_WAIT_MS);
    if (restore) {
      restore.finalTextLength = getComposerText(composer).length;
      restore.finalMatchesOriginal = composerMatches(composer, originalText);
    }
  }
  if (!data) {
    data = {
      probeVersion: 1,
      at: new Date().toISOString(),
      pagePath: (window.location && window.location.pathname) || ""
    };
  }
  try {
    // Thread structure is read-only and independent of the probe text: it is
    // collected after the composer draft has been restored.
    data.thread = collectThreadProbe(findComposer() || composer);
    fitThreadProbeToBudget(data.thread, PROBE_THREAD_BUDGET_BYTES);
  } catch (err) {
    data.thread = { error: "thread_probe_failed: " + errorMessage(err) };
  }
  data.restore = restore || {
    error: "restore_not_run",
    finalMatchesOriginal: false
  };
  data.warnings = Array.isArray(data.warnings) ? data.warnings : [];
  if (!fillOk) {
    data.warnings.push(
      "probe_text_fill_failed" + (fillError ? ": " + fillError : "")
    );
  }
  if (!data.restore || data.restore.finalMatchesOriginal !== true) {
    data.warnings.push(
      "composer_restore_unconfirmed: final text differs from the original draft"
    );
  }
  data.originalComposerTextLength = originalText.length;
  data.probeTextLength = PROBE_TEXT.length;
  fitProbeToBudget(data, PROBE_BUDGET_BYTES);
  return data;
}

function collectDiagnostics(composer, baseline, extra) {
  const sendButton = (() => {
    try {
      return findSendButton(false, composer);
    } catch (_err) {
      return null;
    }
  })();
  const enabledSendButton = (() => {
    try {
      return findSendButton(true, composer);
    } catch (_err) {
      return null;
    }
  })();
  let candidates = [];
  try {
    candidates = collectButtonCandidates(composer, 12);
  } catch (_err) {
    candidates = [];
  }

  const diagnostics = {
    version: DIAGNOSTICS_VERSION,
    at: new Date().toISOString(),
    pagePath: (window.location && window.location.pathname) || "",
    pageConversationId: getPageConversationId(),
    pollConversationId: getPollConversationId(),
    targetConversationId: getPollConversationId(),
    composer: composer
      ? Object.assign(
          {
            found: true,
            isContentEditable: !!composer.isContentEditable,
            textLength: getComposerText(composer).length
          },
          describeElement(composer, false)
        )
      : { found: false },
    sendButton: sendButton ? describeElement(sendButton, true) : null,
    enabledSendButton: enabledSendButton
      ? describeElement(enabledSendButton, true)
      : null,
    sendButtonCandidates: candidates,
    stopButtonVisible: hasStopButton(),
    userCount: getUserNodes().length,
    assistantCount: getAssistantNodes().length,
    turnCount: getConversationTurnNodes().length,
    messageReader: messageReaderSummary(),
    baseline: summarizeBaseline(baseline)
  };

  if (extra && typeof extra === "object") {
    for (const key of Object.keys(extra)) {
      if (extra[key] !== undefined) diagnostics[key] = extra[key];
    }
  }
  return diagnostics;
}

async function triggerSend(composer, baseline) {
  const deadline = Date.now() + SEND_CONFIRM_TIMEOUT_MS;
  const attempts = [];
  const actionErrors = [];
  let lastEvidence = getSendEvidence(composer, baseline);
  let anySignal = lastEvidence.anySignal;
  const remaining = () => Math.max(0, deadline - Date.now());

  const runAttempt = async (name, action, observeMs) => {
    attempts.push(name);
    try {
      action();
    } catch (err) {
      actionErrors.push({ method: name, error: errorMessage(err) });
    }
    const observation = await observeSendResult(
      composer,
      baseline,
      Math.min(observeMs, remaining()),
      deadline
    );
    lastEvidence = observation.evidence;
    anySignal = anySignal || lastEvidence.anySignal;
    return observation;
  };

  const success = (confirmedBy) => ({
    attempts: attempts.slice(),
    actionErrors: actionErrors.slice(),
    confirmedBy,
    evidence: lastEvidence
  });

  const sendButton = await waitForEnabledSendButton(
    composer,
    Math.min(SEND_BUTTON_WAIT_MS, remaining()),
    deadline
  );

  if (sendButton) {
    const observation = await runAttempt(
      "button_click",
      () => clickElement(sendButton),
      2000
    );
    if (observation.confirmed) return success("button_click");
  } else {
    attempts.push("send_button_not_found");
  }

  if (!anySignal && remaining() > 0) {
    const observation = await runAttempt(
      "enter_key",
      () => pressEnter(composer),
      1200
    );
    if (observation.confirmed) return success("enter_key");
  }

  if (!anySignal && remaining() > 0) {
    attempts.push("form_request_submit");
    let submitted = false;
    try {
      submitted = requestFormSubmit(composer, sendButton);
    } catch (err) {
      actionErrors.push({ method: "form_request_submit", error: errorMessage(err) });
    }
    if (submitted) {
      const observation = await observeSendResult(
        composer,
        baseline,
        Math.min(1200, remaining()),
        deadline
      );
      lastEvidence = observation.evidence;
      anySignal = anySignal || lastEvidence.anySignal;
      if (observation.confirmed) return success("form_request_submit");
    } else {
      attempts.push("no_form");
    }
  }

  if (!anySignal && remaining() > 0) {
    const pointerButton = findSendButton(true, composer);
    if (pointerButton) {
      const observation = await runAttempt(
        "button_pointer_sequence",
        () => dispatchPointerClickSequence(pointerButton),
        1000
      );
      if (observation.confirmed) return success("button_pointer_sequence");
    } else {
      attempts.push("pointer_button_not_found");
    }
  }

  if (remaining() > 0) {
    const observation = await observeSendResult(
      composer,
      baseline,
      remaining(),
      deadline
    );
    lastEvidence = observation.evidence;
    if (observation.confirmed) return success("delayed_confirmation");
  }

  lastEvidence = getSendEvidence(composer, baseline);
  const button = (() => {
    try {
      return findSendButton(false, composer);
    } catch (_err) {
      return null;
    }
  })();
  const buttonName = button
    ? (
        button.getAttribute("aria-label") ||
        button.getAttribute("data-testid") ||
        button.id ||
        "button"
      ).slice(0, 60) + (isDisabled(button) ? " (disabled)" : "")
    : "not_found";
  const seconds = Math.round(SEND_CONFIRM_TIMEOUT_MS / 1000);
  const detail =
    "no send confirmation within " +
    seconds +
    "s; attempts=" +
    attempts.join(",") +
    "; composerCleared=" +
    lastEvidence.composerCleared +
    "; newUserTurn=" +
    lastEvidence.newUserTurn +
    "; stop=" +
    lastEvidence.stopVisible +
    "; sendButton=" +
    buttonName;

  const diagnostics = collectDiagnostics(composer, baseline, {
    phase: "send",
    attempts: attempts.slice(),
    actionErrors: actionErrors.slice(),
    evidence: lastEvidence
  });
  const err = new Error("send_not_confirmed: " + detail);
  err.code = "send_not_confirmed";
  err.diagnostics = diagnostics;
  throw err;
}

async function waitForAssistantReply(baseline, timeoutMs) {
  const startedAt = Date.now();
  let sawNewOrChanged = false;
  let candidate = "";
  let candidateSince = 0;
  let lastDiag = null;

  while (Date.now() - startedAt < timeoutMs) {
    const newUnits = getNewMessageUnits();
    const useNewReader =
      baseline.messageMode === "new-search-unit" || newUnits.length > 0;
    let replyText = "";
    let replyUnit = null;
    let sawThisTick = false;

    if (useNewReader) {
      const assistants = newUnits.filter((unit) => unit.role === "assistant");
      const knownKeys = Array.isArray(baseline.assistantKeys)
        ? baseline.assistantKeys
        : [];
      const lastAssistant = assistants[assistants.length - 1] || null;
      const newAssistantKeys = assistants.filter(
        (unit) => unit.key && !knownKeys.includes(unit.key)
      );
      const countChanged = assistants.length > baseline.assistantCount;
      const keyChanged = !!(
        lastAssistant &&
        lastAssistant.key &&
        !knownKeys.includes(lastAssistant.key)
      );
      const textChanged = !!(
        lastAssistant &&
        lastAssistant.text &&
        lastAssistant.text !== baseline.lastAssistantText
      );
      sawThisTick =
        newAssistantKeys.length > 0 || countChanged || keyChanged || textChanged;
      if (sawThisTick) sawNewOrChanged = true;

      const context = newReplyContext(baseline);
      if (context.userIsNew && context.after.length > 0) {
        // The new user message is visible, so only assistant units after it
        // belong to this request. Multiple assistant units in one turn are
        // combined in DOM order.
        replyUnit = context.after[context.after.length - 1];
        replyText = context.after
          .map((unit) => unit.text)
          .filter(Boolean)
          .join("\n\n");
      } else if (!context.userIsNew && sawThisTick && lastAssistant) {
        // Virtualized thread: the new user message may be unmounted, but a
        // newly-keyed/changed assistant unit is still attributable.
        replyUnit = lastAssistant;
        replyText = lastAssistant.text;
      }
      lastDiag = {
        mode: "new-search-unit",
        assistantCount: assistants.length,
        newAssistantKeys: newAssistantKeys.length,
        countChanged,
        keyChanged,
        textChanged,
        userIsNew: context.userIsNew,
        replyUnitsAfterUser: context.after.length,
        replyTextLength: replyText.length
      };
    } else {
      // Legacy DOM fallback (article / data-message-author-role).
      const nodes = getAssistantNodes();
      const lastText =
        nodes.length > 0 ? getAssistantText(nodes[nodes.length - 1]) : "";
      const countChanged = nodes.length > baseline.assistantCount;
      const textChanged =
        lastText !== "" && lastText !== baseline.lastAssistantText;
      sawThisTick = countChanged || textChanged;
      if (sawThisTick) sawNewOrChanged = true;
      replyText = lastText;
      lastDiag = {
        mode: "legacy-selectors",
        assistantCount: nodes.length,
        countChanged,
        textChanged,
        replyTextLength: replyText.length
      };
    }

    const stopVisible = hasStopButton();
    const stillGenerating = replyUnit
      ? isAssistantReplyGenerating(replyUnit)
      : false;
    if (sawNewOrChanged && replyText) {
      if (replyText !== candidate) {
        candidate = replyText;
        candidateSince = Date.now();
      }
      const finalHint = replyUnit ? isAssistantReplyFinal(replyUnit) : false;
      // A turn marked complete via its own attributes needs only a short
      // settle; otherwise keep the conservative stop-button + stability rule.
      const stableMs = finalHint
        ? Math.min(REPLY_STABLE_MS, 800)
        : REPLY_STABLE_MS;
      if (
        !stopVisible &&
        !stillGenerating &&
        candidate === replyText &&
        Date.now() - candidateSince >= stableMs
      ) {
        return replyText;
      }
    }
    await sleep(REPLY_POLL_MS);
  }
  const err = new Error(
    "reply_timeout: no completed assistant reply within " +
      Math.round(timeoutMs / 1000) +
      "s; reader=" +
      (lastDiag ? JSON.stringify(lastDiag) : "none")
  );
  err.diagnosticsExtra = { replyReader: lastDiag };
  throw err;
}

/* ------------------------------------------------------------------ */
/* One relay request                                                   */
/* ------------------------------------------------------------------ */

async function handleRequest(request) {
  const requestId =
    request && typeof request.id === "string" ? request.id : "";
  const conversationId =
    request && typeof request.conversationId === "string"
      ? request.conversationId
      : "";
  const text = request && typeof request.text === "string" ? request.text : "";
  const diagnose = !!(request && request.diagnose === true);
  const probe = !!(request && request.probe === true);
  const probe2 = !!(request && request.probe2 === true);

  if (!requestId || !conversationId) {
    setStatus("error", "malformed request received from relay");
    return;
  }

  let composer = null;
  let baseline = null;
  let phase = "validate";

  const buildDiagnostics = (extra) => {
    try {
      return collectDiagnostics(
        composer,
        baseline,
        Object.assign({ phase }, extra || {})
      );
    } catch (err) {
      return {
        version: DIAGNOSTICS_VERSION,
        at: new Date().toISOString(),
        phase,
        diagnostics_error: errorMessage(err)
      };
    }
  };

  const fail = async (message, options) => {
    const opts = options || {};
    const diagnostics =
      opts.diagnostics || buildDiagnostics(opts.diagnosticsExtra || {});
    setStatus("error", message, true);
    console.warn(
      "[ChatGPT Bridge] request failed",
      requestId.slice(0, 8),
      message
    );
    try {
      await postResult({
        requestId,
        conversationId,
        ok: false,
        error: String(message).slice(0, 1000),
        diagnostics
      });
    } catch (err) {
      // Never let a failed /result POST escape handleRequest and stall polling.
      console.warn(
        "[ChatGPT Bridge] failed to post failure result:",
        errorMessage(err)
      );
    }
  };

  if (!probe && !probe2 && !text.trim()) {
    await fail("empty_request_text: relay sent an empty prompt", {
      diagnosticsExtra: { phase: "validate" }
    });
    return;
  }

  try {
    phase = "validate";
    const pageId = getPageConversationId();
    if (
      pageId &&
      conversationId !== CURRENT_TAB_CONVERSATION_ID &&
      pageId !== conversationId
    ) {
      await fail(
        "conversation_mismatch_before_send: page=" +
          pageId +
          " request=" +
          conversationId
      );
      return;
    }

    setStatus(
      "sending",
      "request " + requestId.slice(0, 8) + " -> " + conversationId
    );

    // Read-only thread probe (probe2): never focus/fill/clear/submit the
    // composer, never press Enter. It only walks the existing message DOM and
    // posts the structure back through /result diagnostics.
    if (probe2 && !probe) {
      phase = "probe2";
      setStatus(
        "sending",
        "read-only DOM probe2 " + requestId.slice(0, 8) + " (no send)"
      );
      let threadData;
      try {
        threadData = collectThreadProbe(findComposer());
      } catch (err) {
        await fail("probe2_failed: " + errorMessage(err), {
          diagnosticsExtra: { phase: "probe2" }
        });
        return;
      }
      fitThreadProbeToBudget(threadData, 46 * 1024);
      let probe2Diagnostics = buildDiagnostics({
        phase: "probe2",
        threadProbe: threadData
      });
      if (probeByteLength(probe2Diagnostics) > PROBE2_DIAGNOSTICS_BUDGET_BYTES) {
        fitThreadProbeToBudget(threadData, 16 * 1024);
        probe2Diagnostics = buildDiagnostics({
          phase: "probe2",
          threadProbe: threadData
        });
      }
      if (probeByteLength(probe2Diagnostics) > PROBE2_DIAGNOSTICS_BUDGET_BYTES) {
        threadData = {
          probeVersion: 2,
          error: "probe2_too_large_after_trim",
          writingBlockCount: threadData.writingBlockCount,
          roleSelectorCounts: threadData.roleSelectorCounts
        };
        probe2Diagnostics = buildDiagnostics({
          phase: "probe2",
          threadProbe: threadData
        });
      }
      phase = "probe2-result";
      let accepted = false;
      try {
        accepted = await postResult({
          requestId,
          conversationId,
          ok: true,
          text:
            "Read-only DOM probe2 complete (no message sent, composer untouched); " +
            "probe data is in diagnostics.threadProbe",
          diagnostics: probe2Diagnostics
        });
      } catch (err) {
        await fail("probe2_result_failed: " + errorMessage(err), {
          diagnostics: probe2Diagnostics
        });
        return;
      }
      if (accepted) {
        setStatus(
          "idle",
          "DOM probe2 complete (read-only); polling " + getPollConversationId()
        );
      } else {
        setStatus(
          "error",
          "relay rejected the probe2 result (the request may have timed out)",
          true
        );
      }
      return;
    }

    phase = "composer";
    composer = await waitForComposer(COMPOSER_WAIT_MS);
    if (!composer) {
      await fail("composer_not_found: ChatGPT prompt box was not found");
      return;
    }

    // No-send DOM probe: brief input to reveal the send control, collect the
    // real DOM structure, restore the draft, then post diagnostics. Never
    // call triggerSend(), press Enter, or submit a form in this branch.
    if (probe) {
      phase = "probe";
      setStatus(
        "sending",
        "DOM probe " + requestId.slice(0, 8) + " (no send)"
      );
      let probeData;
      try {
        probeData = await runDomProbe(composer);
      } catch (err) {
        await fail("probe_failed: " + errorMessage(err), {
          diagnosticsExtra: { phase: "probe" }
        });
        return;
      }
      const probeDiagnostics = buildDiagnostics({
        phase: "probe",
        probe: probeData
      });
      const warnings = Array.isArray(probeData.warnings)
        ? probeData.warnings
        : [];
      const probeText =
        warnings.length > 0
          ? "DOM probe complete (no message sent); warnings: " +
            warnings.join("; ")
          : "DOM probe complete (no message sent); probe data is in diagnostics.probe";
      phase = "probe-result";
      const accepted = await postResult({
        requestId,
        conversationId,
        ok: true,
        text: probeText,
        diagnostics: probeDiagnostics
      });
      if (accepted) {
        // A probe is not an assistant reply: go back to neutral idle, never
        // green success.
        setStatus(
          "idle",
          "DOM probe complete (no send); polling " + getPollConversationId()
        );
      } else {
        setStatus(
          "error",
          "relay rejected the probe result (the request may have timed out)",
          true
        );
      }
      return;
    }

    // The message reader handles both the 2026-12 data-content-search-unit-key
    // layout (with data-user-message-bubble / data-markdown-text-style bodies)
    // and the legacy article/data-message-author-role DOM. Do not block real
    // sends merely because chatgpt-writing-block widgets are present: those are
    // embedded widgets inside assistant messages, not conversation messages.

    // If the page is still generating from a previous manual message, wait
    // briefly for it to become idle instead of overwriting an active turn.
    const idleDeadline = Date.now() + PAGE_IDLE_WAIT_MS;
    while (hasStopButton() && Date.now() < idleDeadline) {
      await sleep(500);
    }
    if (hasStopButton()) {
      await fail("page_busy_generating: ChatGPT stop button still present");
      return;
    }

    phase = "fill";
    if (!fillComposer(composer, text)) {
      await fail("composer_fill_failed: text could not be placed in the prompt box", {
        diagnosticsExtra: { phase: "fill" }
      });
      return;
    }
    await sleep(150);

    phase = "send";
    baseline = capturePageBaseline(composer, text);

    let sendInfo;
    try {
      sendInfo = await triggerSend(composer, baseline);
    } catch (err) {
      if (err && err.code === "send_not_confirmed") {
        await fail(errorMessage(err), { diagnostics: err.diagnostics });
      } else {
        await fail(errorMessage(err), { diagnosticsExtra: { phase: "send" } });
      }
      return;
    }

    phase = "reply";
    setStatus(
      "waiting",
      "request " + requestId.slice(0, 8) + ": waiting for assistant reply"
    );

    const reply = await waitForAssistantReply(baseline, REPLY_TIMEOUT_MS);

    // A free/new-chat page may have navigated to /c/<new-id> while replying.
    // The answer still belongs to the request we were given and is posted
    // under that request's conversationId. Log the observed URL for diagnosis.
    const finalPageId = getPageConversationId();
    if (finalPageId && finalPageId !== conversationId) {
      console.warn(
        "[ChatGPT Bridge] page conversation changed during reply:",
        finalPageId,
        "request:",
        conversationId
      );
    }

    phase = "result";
    const resultPayload = {
      requestId,
      conversationId,
      ok: true,
      text: reply
    };
    if (diagnose) {
      resultPayload.diagnostics = buildDiagnostics({
        phase: "result",
        sendAttempts: sendInfo.attempts || [],
        sendConfirmedBy: sendInfo.confirmedBy || ""
      });
    }
    const accepted = await postResult(resultPayload);
    if (accepted) {
      setStatus(
        "success",
        "request " +
          requestId.slice(0, 8) +
          " received a complete reply; polling " +
          getPollConversationId(),
        true
      );
    } else {
      setStatus(
        "error",
        "relay rejected the result (the request may have timed out)",
        true
      );
    }
  } catch (err) {
    const diagnostics =
      err && err.diagnostics
        ? err.diagnostics
        : buildDiagnostics((err && err.diagnosticsExtra) || {});
    await fail(errorMessage(err), { diagnostics });
  }
}

/* ------------------------------------------------------------------ */
/* Poll loop                                                           */
/* ------------------------------------------------------------------ */

// Only intercept a real send gesture in the main composer, never transcript text.
function showDshList(result, command, current) {
  const { rows, warning } = JSON.parse(result);
  const titles = new Map();
  for (const a of document.querySelectorAll('nav a[href*="/c/"],aside a[href*="/c/"]')) {
    const id = /\/c\/([\w-]+)\/?$/.exec(a.pathname)?.[1];
    if (id && a.origin === location.origin) titles.set(id, a.innerText.trim());
  }
  if (current && !titles.get(current)) titles.set(current, document.title);
  if (command === "tolist") {
    const known = new Set(rows.map(r => r.gpt));
    for (const gpt of titles.keys()) if (!known.has(gpt))
      rows.push({ gpt, title: "—", status: "无转发记录" });
  }
  const host = document.createElement("div");
  const shadow = host.attachShadow({ mode: "closed" });
  const el = (tag, parent, text = "") => {
    const item = document.createElement(tag);
    item.textContent = text;
    parent.append(item);
    return item;
  };
  const dialog = el("dialog", shadow);
  const style = el("style", shadow);
  style.textContent = `
    *{box-sizing:border-box}
    dialog{--mint:#BCEBD9;--pale:#CCFFCC;--bg:#FFFFFF;text-align:left;--panel:#FFFFFF;--line:#E4E5E8;--fg:#232529;--muted:#636871;--green:#236648;--blue:#555B64;
      color-scheme:light;background:var(--bg);color:var(--fg);width:min(900px,95vw);max-width:none;max-height:86dvh;
      border:1px solid var(--line);border-radius:20px;padding:0;box-shadow:0 22px 90px #11131833;font:14px/1.5 system-ui,"Microsoft YaHei",sans-serif;overflow:hidden}
    dialog[open]{display:flex;flex-direction:column}
    dialog::backdrop{background:#10111480;backdrop-filter:blur(4px)}
    header,footer,.tools,.bar,.tabs,.legend{display:flex;align-items:center;gap:10px}
    header{padding:20px 24px 14px}h2{margin:0;font-size:19px;font-weight:650;flex:1}
    button,input{font:inherit;color:inherit;background:none;border:0;border-radius:9px;padding:8px 14px;cursor:pointer}
    button:hover,summary:hover{background:#191B200B}button:focus-visible,input:focus-visible,summary:focus-visible{outline:2px solid var(--green)}
    header button{font-size:22px;line-height:1;color:var(--muted);padding:7px 10px}
    .tools{padding:0 24px 16px;justify-content:space-between;flex-wrap:wrap;border-bottom:1px solid var(--line)}
    .tabs{background:#EFF0F2;border-radius:11px;padding:3px;gap:3px}
    .tabs button{color:var(--muted);padding:6px 15px;font-size:13px}
    input{cursor:text;border:1px solid var(--line);background:#FFFFFF;width:min(260px,100%);font-size:13px}
    main{overflow:auto;overscroll-behavior:contain;padding:18px 24px;min-height:100px}
    .map{background:radial-gradient(#E2E4E7 0.85px,transparent 1px) 0 0/18px 18px,#F8F9FA;border:1px solid var(--line);border-radius:14px;padding:16px}
    .bar,.pair{display:grid;grid-template-columns:minmax(0,40%) 20% minmax(0,40%);align-items:center;gap:0}
    .bar{font-size:12px;font-weight:600;letter-spacing:.4px;margin-bottom:8px}
    .bar span:first-child{color:var(--green)}.bar span:last-child{grid-column:3;color:var(--blue)}
    .pair{position:relative;margin:0}.pair+.pair{margin-top:10px}
    .stack{display:grid;gap:12px;min-width:0}
    .node{position:relative;padding:11px 14px;border:1px solid #DFE1E4;background:var(--panel);border-radius:12px;min-width:0;box-shadow:0 3px 8px #15171A0A}
    .map svg{pointer-events:none}
    .map .node{cursor:grab;touch-action:none;user-select:none;transition:box-shadow .18s}
    .map .node a{-webkit-user-drag:none}
    .map .node.moving,.map .node.moving a{cursor:grabbing}
    .map .node.moving{z-index:5;border-color:#65BC91;box-shadow:0 0 0 3px #B3F5CD66,0 13px 30px #143C2926,0 2px 5px #10182012;will-change:transform}
    .map .node{text-align:center;height:82px;display:flex;flex-direction:column;justify-content:center}
    .target{border-color:#95D99E;background:var(--pale);--fg:#173D27}
    .current{border-color:#89CDB4;background:var(--mint);--fg:#103D30}
    a,strong,small{display:block;overflow:hidden;white-space:nowrap;text-overflow:ellipsis}
    a,strong{font-weight:600;color:var(--fg);text-decoration:none}
    a:hover{color:var(--green);text-decoration:underline}
    small,footer,.hint,summary{font-size:12px;color:var(--muted)}
    small{margin-top:4px}.current small{color:#164F3F}.target small{color:#285D37}
    svg{width:100%;height:100%;display:block;overflow:visible}
    .list .pair{border-bottom:1px solid var(--line);padding:6px 0;margin:0}
    .list .node{border:0;box-shadow:none;background:none;padding:8px 4px}
    .list a,.list strong{white-space:normal;overflow-wrap:anywhere}
    .arrow{text-align:center;color:var(--green)}
    details{margin-top:12px;border:1px solid var(--line);border-radius:11px;overflow:hidden}
    summary{cursor:pointer;padding:11px 14px;font-size:13px}
    details .node{border:0;box-shadow:none;border-radius:0;border-top:1px solid var(--line)}
    .hint{padding:10px 0;margin:0}footer{border-top:1px solid var(--line);padding:12px 24px;flex-wrap:wrap;justify-content:space-between}
    input::placeholder{color:#727780}
    .list .current{background:var(--mint);padding-inline:10px}
    .list .target{background:var(--pale);padding-inline:10px}
    .current small,.target small{font-weight:550}
    .current a:hover{color:#232529}
    header{display:grid;grid-template-columns:38px 1fr 38px}
    h2{grid-column:2;text-align:center}
    header button{grid-column:3}
    .tabs{position:relative;overflow:hidden;gap:0;touch-action:pan-y;user-select:none;isolation:isolate}
    .tabs::before{content:"";position:absolute;pointer-events:none;left:3px;top:50%;margin-top:-16px;width:68px;height:32px;clip-path:var(--contour,none);
      background:var(--tint,var(--mint));border-radius:10px;box-shadow:0 2px 5px #1829351c,inset 0 1px 0 #ffffff70;
      transform:translateX(var(--slide,0%)) scale(var(--sx,1),var(--sy,1));will-change:transform}
    .tabs button{position:relative;overflow:hidden;width:68px;flex:none;padding:6px 0;cursor:grab;background:transparent;box-shadow:none}
    .tabs button:active{cursor:grabbing}
    .tabs button:first-child{transform:translateX(calc(-1 * var(--push,0px))) scale(var(--leftScale,1))}
    .tabs button:last-child{transform:translateX(var(--push,0px)) scale(var(--rightScale,1))}
    .tabs button[aria-pressed=true]{font-weight:600;color:#173C32}
    .flash{position:absolute;pointer-events:none;width:14px;height:14px;top:50%;left:50%;margin:-7px;border-radius:50%;background:white;animation:flash .34s ease-out forwards}
    @keyframes flash{from{transform:scale(.3);opacity:1}to{transform:scale(7);opacity:0}}
    .map .node{transition:box-shadow .18s,scale .22s cubic-bezier(.2,.9,.25,1.3),background-color .2s,border-color .2s}
    .map .stack .node{transform-origin:right center}
    .map .target{transform-origin:left center}
    dialog[data-view=list]{--bg:#F5F8FC;--panel:#F0F5FB;--line:#D8E3EF;--green:#435F83;--blue:#496688;--muted:#566B82;--fg:#22364B}
    dialog[data-view=list] details .node{background:#EDF3FA;--fg:#294764;border-color:#D5E2F1}
    dialog[data-view=list] details .node:nth-of-type(even){background:#E5EFFA}
    dialog[data-view=list] details .node:hover{background:#D8E8F8}
    dialog[data-view=list] details .node small{color:#526E8E}
    dialog[data-view=list] .tabs{background:#E3EBF5}
    dialog[data-view=list] button[aria-pressed=true]{color:#203D61}
    .list{background:#EDF3FA;border:1px solid var(--line);padding:14px;border-radius:14px}
    .list .node{background:#FAFCFF;padding:10px}
    .list .current{background:#D3E4F6;--fg:#1F3F63}
    .list .target{background:#E1ECF9;--fg:#2A4667}
    .list .node small{color:#486580}
    .list .pair:last-child{border:0}
    @media(prefers-reduced-motion:reduce){.tabs button,.map .node{transition:none}}
    footer{flex-shrink:0;gap:6px 16px}
    .tuning{display:flex;align-items:center;gap:8px;flex:1 1 285px;flex-wrap:wrap;font-variant-numeric:tabular-nums}
    .tuning label{display:flex;flex:1;align-items:center;gap:9px;white-space:nowrap;color:var(--fg);font-weight:600}
    .tuning input[type=range]{width:auto;min-width:76px;flex:1;padding:0;margin:0;height:22px;cursor:ew-resize;accent-color:#418D77}
    [data-view=list] .tuning input[type=range]{accent-color:#5278A4}
    .tuning output{font-size:14px;color:var(--fg);font-weight:650;min-width:38px}
    .tuning button{padding:3px 7px;border:1px solid var(--line);font-size:12px}
    .tuning small{flex:1 0 100%;margin:0;white-space:normal;overflow-wrap:anywhere}
    @media(max-width:580px){header,.tools,main,footer{padding:12px}.map{padding:9px}.node{padding:7px}.bar,.pair{grid-template-columns:minmax(0,43%) 14% minmax(0,43%)}input{width:100%}dialog{font-size:13px}h2{font-size:16px}small{font-size:11px}}
  `;
  const head = el("header", dialog);
  el("h2", head, command === "tolist" ? "会话关系" : "当前对话");
  const close = el("button", head, "×");
  close.setAttribute("aria-label", "关闭");
  close.onclick = () => dialog.close();
  dialog.onclose = () => host.remove();
  const tools = el("div", dialog); tools.className = "tools";
  const tabs = el("div", tools); tabs.className = "tabs";
  const graph = el("button", tabs, "关系图");
  const list = el("button", tabs, "列表");
  const search = el("input", tools);
  search.type = "search"; search.placeholder = "搜索对话、会话或 ID";
  const main = el("main", dialog);
  const foot = el("footer", dialog);
  const summary = el("span",foot);
  const tuning = el("div",foot); tuning.className = "tuning";
  const label = el("label",tuning,"峰值阻尼");
  const slider = el("input",label);
  slider.type = "range"; slider.min = "1"; slider.max = "6"; slider.step = "0.1";
  const readout = el("output",tuning);
  const reset = el("button",tuning,"重置");
  const stats = el("small",tuning);
  const pref = "askgpt.thumb.peak.v2";
  let damping = 6;
  try {
    const saved = Number(localStorage.getItem(pref));
    if (saved >= 1 && saved <= 6) damping = saved;
  } catch {}
  slider.value = String(damping);
  const ramp = .20;
  function resistance(p) {
    const t = Math.min(1, Math.max(0, Math.min(p,1-p)) / ramp);
    return 1 + (damping-1)*t*(2-t);
  }
  // Integrate resistance over the track so reversing a drag retraces the same path.
  function effort(p) {
    const near = d => {
      const t = Math.min(1, d/ramp);
      return d + (damping-1)*(ramp*t*t*(1-t/3) + Math.max(0,d-ramp));
    };
    return p <= .5 ? near(p) : 2*near(.5)-near(1-p);
  }
  function positionAt(value) {
    const total = effort(1);
    if (value <= 0) return value;
    if (value >= total) return 1 + value-total;
    let lo = 0, hi = 1;
    for (let i=0;i<22;i++) {
      const mid = (lo+hi)/2;
      if (effort(mid)<value) lo=mid;
      else hi=mid;
    }
    return (lo+hi)/2;
  }
  let lastMouse = 0, lastTravel = 0;
  function displayStats(p = 0, mouse = lastMouse, distance = lastTravel) {
    lastMouse = mouse;
    lastTravel = distance;
    const current = resistance(p);
    stats.textContent = "实时 " + current.toFixed(2) + "×　时间常数 " + Math.round(24*current) +
      " ms　鼠标 " + Math.abs(mouse).toFixed(0) + " px　气泡 " + Math.abs(distance).toFixed(1) + " px";
  }
  function tune() {
    damping = Number(slider.value);
    readout.textContent = damping.toFixed(1) + "×";
    displayStats();
    try { localStorage.setItem(pref, String(damping)); } catch {}
  }
  readout.textContent = damping.toFixed(1) + "×";
  displayStats();
  slider.oninput = tune;
  reset.onclick = () => { slider.value = "6"; tune(); };
  const linked = r => r.gpt && r.dsh && r.status !== "无转发记录";
  const rank = r => current && r.gpt === current ? 0 : linked(r) ? 1 : r.gpt ? 2 : 3;
  rows.sort((a,b) => rank(a) - rank(b));
  let map = true;
  function node(parent, r, gpt) {
    const card = el("div", parent);
    const here = gpt && current && current === r.gpt;
    card.className = "node" + (here ? " current" : gpt ? "" : " target");
    const id = gpt ? r.gpt : r.dsh;
    const name = gpt ? titles.get(id) || (id ? "GPT · " + id.slice(0,8) : "新对话") : r.title;
    const title = el(gpt && id ? "a" : "strong", card, name);
    card.title = [name,id,r.status].filter(Boolean).join("\n");
    if (gpt && id) {
      title.href = "https://chatgpt.com/c/" + encodeURIComponent(id);
      title.target = "_blank"; title.rel = "noopener noreferrer";
    }
    const tag = gpt ? (here ? "当前 · " : "") + (linked(r) ? r.status.replace(/^\d{4}[年/.-]/, "").replace(/(\d{1,2}:\d{2}):\d{2}$/, "$1") : "暂无转发")
      : (r.defaultTarget ? "默认目标 · " : "") + (id ? id.slice(-8) : "未配置");
    el("small", card, tag);
    return card;
  }
  function enableMotion(cards, svg) {
    // Read live anchors so that several cards can spring back independently.
    function redraw() {
      if (!svg) return;
      const box = svg.getBoundingClientRect();
      if (!box.width) return;
      const sx = 160 / box.width;
      const dest = cards[cards.length - 1].getBoundingClientRect();
      const x2 = (dest.left - box.left) * sx;
      const y2 = dest.top + dest.height / 2 - box.top;
      for (let i = 0; i < cards.length - 1; i++) {
        const src = cards[i].getBoundingClientRect();
        const x = (src.right - box.left) * sx;
        const y = src.top + src.height / 2 - box.top;
        const bend = Math.max(36, Math.abs(x2 - x) * .45);
        svg.children[i].setAttribute("d", "M"+x+" "+y+" C"+(x+bend)+" "+y+" "+(x2-bend)+" "+y2+" "+(x2-8)+" "+y2);
      }
      svg.lastElementChild.setAttribute("transform", "translate("+(x2-160)+" "+(y2-box.height/2)+")");
    }
    for (const card of cards) {
      let drag, frame, x = 0, y = 0, suppress = false;
      function move(dx, dy, tilt) {
        x = dx; y = dy;
        card.style.transform = dx || dy || tilt ? "translate("+dx+"px,"+dy+"px) rotate("+tilt+"deg)" : "";
        redraw();
      }
      card.ondragstart = () => false;
      card.onclick = e => {
        if (suppress && e.detail !== 0) { e.preventDefault(); e.stopPropagation(); }
        suppress = false;
      };
      card.onpointerdown = e => {
        if (drag || !e.isPrimary || e.button !== 0) return;
        suppress = false;
        cancelAnimationFrame(frame);
        frame = null;
        drag = { id:e.pointerId, left:e.clientX, top:e.clientY, x, y,
          tx:x, ty:y, vx:0, vy:0, last:performance.now(),
          limit:Math.max(110, Math.min(300, dialog.clientWidth * .35)),
          reduced:window.matchMedia("(prefers-reduced-motion: reduce)").matches };
        // Capture on the original element to keep normal link clicks working.
        e.target.setPointerCapture(e.pointerId);
      };
      function follow(now) {
        frame = null;
        if (!drag || !card.isConnected || !dialog.open) return;
        const dt = Math.max(.001, (now - drag.last) / 1000);
        drag.last = now;
        // Short, frame-rate independent lag; settle even when the pointer stops.
        const gain = 1 - Math.exp(-dt / .048);
        const dx = drag.tx - x, dy = drag.ty - y;
        if (Math.hypot(dx, dy) < .12) {
          drag.vx = drag.vy = 0;
          move(drag.tx, drag.ty, 0);
          return;
        }
        drag.vx = dx * gain / dt;
        drag.vy = dy * gain / dt;
        move(x + dx * gain, y + dy * gain, 0);
        frame = requestAnimationFrame(follow);
      }
      card.onpointermove = e => {
        if (!drag || drag.id !== e.pointerId) return;
        const dx = e.clientX - drag.left, dy = e.clientY - drag.top;
        if (!suppress && Math.hypot(dx, dy) < 5) return;
        suppress = true;
        card.classList.add("moving");
        // Apply resistance radially, preserving direction on diagonal pulls.
        const ratio = 1 / (1 + 2 * Math.hypot(dx,dy) / drag.limit);
        drag.tx = drag.x + dx * ratio;
        drag.ty = drag.y + dy * ratio;
        if (drag.reduced) move(drag.tx,drag.ty,0);
        else if (frame === null) frame = requestAnimationFrame(follow);
      };
      function release(e) {
        if (!drag || drag.id !== e.pointerId) return;
        cancelAnimationFrame(frame);
        const speed = Math.hypot(drag.vx, drag.vy);
        const carry = e.type === "pointercancel" ? 0 : Math.min(.52, 720 / (speed || 1));
        const vx = drag.vx * carry, vy = drag.vy * carry;
        drag = null;
        const startX = x, startY = y;
        const finish = () => { card.classList.remove("moving"); move(0,0,0); };
        if ((!x && !y) || window.matchMedia("(prefers-reduced-motion: reduce)").matches) return finish();
        const start = performance.now();
        const tilt = Math.sign(x || y) * Math.min(2.6, Math.hypot(x,y) / 32);
        function tick(now) {
          if (!card.isConnected || !dialog.open) return;
          const t = Math.max(0, (now-start)/1000);
          if (t >= .78) return finish();
          // Damped spring with the measured release velocity as initial velocity.
          const decay = Math.exp(-11*t);
          const impulse = Math.sin(17*t) / 17;
          const spring = Math.cos(17*t) + 11 * impulse;
          const wiggle = tilt * Math.sin(26*t) * Math.exp(-6.5*t);
          move(decay*(startX*spring + vx*impulse), decay*(startY*spring + vy*impulse), wiggle);
          frame = requestAnimationFrame(tick);
        }
        frame = requestAnimationFrame(tick);
      }
      card.onpointerup = card.onpointercancel = card.onlostpointercapture = release;
    }
  }
  function wires(pair, group) {
    const svg = document.createElementNS("http://www.w3.org/2000/svg","svg");
    const height = group.length * 94 - 12;
    svg.setAttribute("viewBox", "0 0 160 " + height);
    svg.setAttribute("preserveAspectRatio", "none");
    svg.style.height = height + "px";
    svg.setAttribute("aria-hidden","true");
    pair.append(svg);
    const mid = height / 2;
    group.forEach((r,i) => {
      const path = document.createElementNS(svg.namespaceURI, "path");
      path.setAttribute("d", "M0 " + (41+i*94) + " C72 " + (41+i*94) + " 84 " + mid + " 152 " + mid);
      path.setAttribute("fill","none");
      path.setAttribute("stroke",linked(r) ? "#639D88" : "#A3A7AF");
      path.setAttribute("stroke-width","1.6");
      path.setAttribute("vector-effect","non-scaling-stroke");
      if (!linked(r)) path.setAttribute("stroke-dasharray","5 5");
      svg.append(path);
    });
    const arrow = document.createElementNS(svg.namespaceURI,"path");
    arrow.setAttribute("d","M149 "+(mid-5)+" L160 "+mid+" L149 "+(mid+5)+" Z");
    arrow.setAttribute("fill",linked(group[0]) ? "#639D88" : "#A3A7AF");
    svg.append(arrow);
    return svg;
  }
  function render() {
    dialog.setAttribute("data-view", map ? "map" : "list");
    graph.setAttribute("aria-pressed", String(map));
    list.setAttribute("aria-pressed", String(!map));
    main.replaceChildren(); main.scrollTop = 0;
    const q = search.value.trim().toLowerCase();
    const visible = rows.filter(r => [titles.get(r.gpt), r.gpt, r.dsh, r.title].join(" ").toLowerCase().includes(q));
    const fallback = rows.find(r => r.defaultTarget && r.dsh);
    const groups = new Map(), other = [], dsh = [];
    for (const r of visible) {
      if (!r.gpt && command === "tolist") {
        if (!(r.defaultTarget && visible.some(v => current && v.gpt === current && !v.dsh))) dsh.push(r);
        continue;
      }
      if (!linked(r) && r.gpt !== current && command === "tolist") { other.push(r); continue; }
      const entry = !r.dsh && fallback ? {...r, dsh:fallback.dsh, title:fallback.title, defaultTarget:true} : r;
      const key = map ? (linked(r) ? "history:" : "default:") + entry.dsh : groups.size;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(entry);
    }
    if (warning) el("p", main, warning).className = "hint";
    if (groups.size) {
      const body = el("div",main); body.className = map ? "map" : "list";
      const bar = el("div",body); bar.className = "bar";
      el("span",bar,"●  ChatGPT 对话"); el("span",bar,"●  DSH 会话");
      for (const group of groups.values()) {
        const pair = el("div",body); pair.className = "pair";
        const stack = el("div",pair); stack.className = "stack";
        const cards = group.map(r => node(stack,r,true));
        const r = group[0];
        let svg;
        if (map && r.dsh) svg = wires(pair,group);
        else el("div",pair, linked(r) ? "→" : r.dsh ? "⇢" : "—").className = "arrow";
        if (r.dsh) cards.push(node(pair,r,false));
        else el("small",pair,"未配置目标");
        if (map) enableMotion(cards,svg);
      }
    } else if (!visible.length) el("p",main,q ? "没有匹配的会话" : "暂无会话").className = "hint";
    else if (!q) el("p",main,"暂无转发记录。使用 todsh 成功发送后，关系会显示在这里。").className = "hint";
    function section(label, items, gpt) {
      if (!items.length) return;
      const box = el("details",main);
      box.open = !!q || gpt && !groups.size;
      el("summary",box,label + "  ·  " + items.length);
      for (const r of items) node(box,r,gpt);
    }
    section("其他 GPT 对话",other,true);
    section("无转发记录的 DSH 会话",dsh,false);
    summary.textContent = "已转发 " + visible.filter(linked).length + " 组";
    summary.title = map ? "实线：已转发，虚线：默认目标" : "悬停查看完整 ID 和时间";
  }
  function switchView(button) {
    const changed = map !== (button === graph);
    map = button === graph;
    if (changed) render();
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    const flash = el("span", button);
    flash.className = "flash";
    flash.onanimationend = () => flash.remove();
    if (changed) main.animate([
      {opacity:.4, transform:"translateX(" + (map ? -8 : 8) + "px)"},
      {opacity:1, transform:"translateX(0)"}
    ], {duration:230, easing:"cubic-bezier(.2,.7,.2,1)"});
  }
  // The thumb and both labels share a single continuous position.
  let slide = null, slid = false, progress = 0, settling = 0;
  const reduced = window.matchMedia("(prefers-reduced-motion: reduce)");
  const lobeCrossover = .39;
  // Quintic easing joins both plateaus with zero slope and acceleration.
  function smoothPhase(t) {
    const u = Math.max(0, Math.min(1, t));
    return u*u*u*(10 + u*(6*u-15));
  }
  // Smooth horizontal pointer speed in CSS pixels per second. Time-based
  // filtering keeps the same feel at different mouse polling rates.
  function sampleSpeed(state, x, now) {
    const dt = Math.max(1,now-state.sampleTime);
    const speed = Math.min(3000, Math.abs(x-state.sampleX)*1000/dt);
    state.speed += (speed-state.speed)*(1-Math.exp(-dt/42));
    state.sampleX = x;
    state.sampleTime = now;
    return smoothPhase((state.speed-100)/1100);
  }
  // Work in travel coordinates: the moving tip is always on the right.
  function lobeShape(p, fast = 0) {
    const width = .12 + .26*fast;
    const phase = smoothPhase(.5 + (p-lobeCrossover)/width);
    const appear = smoothPhase(p/.095);
    const bud = smoothPhase((p-.115)/.18);
    const close = smoothPhase((p-.51)/.32);
    const merge = smoothPhase((p-.86)/.14);
    const mix = (a,b,t) => a+(b-a)*t;
    const left = mix(0,8.5,phase)*(1-merge);
    const right = appear*mix(mix(14.85,8.5,bud),0,phase);
    const waist = appear*mix(15, mix(12.8,10.7,close),bud)*(1-merge);
    const cx = mix(48, mix(43, mix(24,15,close),phase),appear);
    // A short, nearly flat tip grows into a lobe. The trailing shoulder
    // then moves in until only a few pixels separate the two lobes.
    const a = mix(14,mix(17,mix(10,7,close),phase),appear);
    const b = mix(54,mix(65,mix(59,54,phase),bud),appear);
    const span = mix(9,2.1,close);
    const outerL = Math.min(4, (16-left)*.6);
    const outerR = Math.min(4, (16-right)*.6);
    const d = [
      "M0 16", "C0",left+outerL,3,left,a,left,
      "C",cx-span,left,cx-span,waist,cx,waist,
      "C",cx+span,waist,cx+span,right,b,right,
      "C",Math.max(65,b),right,68,right+outerR,68,16,
      "C68",32-right-outerR,Math.max(65,b),32-right,b,32-right,
      "C",cx+span,32-right,cx+span,32-waist,cx,32-waist,
      "C",cx-span,32-waist,cx-span,32-left,a,32-left,
      "C3",32-left,0,32-left-outerL,0,16,"Z"
    ].join(" ");
    return {d, left, right, waist, span, appear, merge};
  }
  let reverseThumb = false;
  let thumbPosition = 0, motionBlend = 0;
  function paintThumb(value, pulse = 0) {
    thumbPosition = value;
    progress = Math.max(0, Math.min(1, value));
    const p = progress;
    if (slide && slid) displayStats(p, slide.delta, (value - slide.start)*slide.width);
    else displayStats(p);
    const squeeze = reduced.matches ? 0 : Math.sin(Math.PI * p);
    const color = [188,235,217].map((v,i) => Math.round(v + ([201,220,241][i]-v)*p));
    const set = (key,val) => tabs.style.setProperty("--"+key,String(val));
    set("slide", (100*p)+"%");
    set("tint","rgb("+color.join(",")+")");
    const travel = reverseThumb ? 1-p : p;
    const shape = lobeShape(travel,motionBlend);
    const plain = reduced.matches || shape.appear < .0001 || shape.merge > .9999;
    set("contour", plain ? "none" : 'path("' + shape.d + '")');
    const maxWidth = 1 + 2 * Math.min(p, 1-p);
    const length = 1 + .76*squeeze*squeeze + .17*shape.appear*(1-smoothPhase(travel/.4)) + pulse;
    set("sx", (reverseThumb ? -1 : 1)*Math.min(maxWidth, length));
    set("sy", 1);
    set("push", (5*squeeze)+"px");
    set("leftScale",1 - .09*squeeze);
    set("rightScale",1 + .06*p - .17*squeeze + pulse*.5);
  }
  function followThumb(now) {
    if (!slide || !dialog.open) return;
    slide.frame = null;
    const dt = Math.max(.001,(now-slide.last)/1000);
    slide.last = now;
    const distance = slide.target - thumbPosition;
    // Blend over distance too, so holding the pointer still freezes the shape.
    const mix = (1-Math.exp(-dt/.035))*Math.min(1, Math.abs(distance)*40);
    motionBlend += (slide.fast-motionBlend)*mix;
    if (Math.abs(distance) < .001) {
      slide.velocity = 0;
      return paintThumb(slide.target);
    }
    // Viscous follow with a little extra resistance through the squeeze.
    // Re-evaluate damping within a frame, even after a large pointer jump.
    let next = thumbPosition;
    const count = Math.min(240, Math.ceil(dt/.004));
    for (let i=0; i<count; i++) {
      const tau = .024 * resistance(next);
      const stepTime = dt/count;
      const delta = (slide.target-next) * (1-Math.exp(-stepTime/tau));
      const limit = stepTime * 5;
      next += delta + motionBlend*(limit*Math.tanh(delta/limit)-delta);
    }
    const step = next-thumbPosition;
    slide.velocity = step/dt;
    paintThumb(thumbPosition+step);
    slide.frame = requestAnimationFrame(followThumb);
  }
  function settle(goal, velocity = 0) {
    cancelAnimationFrame(settling);
    const origin = thumbPosition, start = performance.now();
    const decay = 14 + 4*motionBlend;
    const frequency = 17 - 4*motionBlend;
    if (reduced.matches) return paintThumb(goal);
    function step(now) {
      if (!dialog.open) return;
      const t = Math.max(0,(now-start)/1000);
      if (t >= .46) { motionBlend = 0; return paintThumb(goal); }
      const k = 1 - Math.exp(-decay*t)*(Math.cos(frequency*t)+decay/frequency*Math.sin(frequency*t));
      const pulse = (.105-.065*motionBlend)*Math.sin(20*t)*Math.exp(-7*t);
      const inertia = velocity*Math.exp(-decay*t)*Math.sin(frequency*t)/frequency;
      paintThumb(origin + (goal-origin)*k + inertia, pulse);
      settling = requestAnimationFrame(step);
    }
    settling = requestAnimationFrame(step);
  }
  function choose(button, velocity = 0) {
    if (!slid) reverseThumb = button === graph;
    settle(button === graph ? 0 : 1, velocity);
    switchView(button);
  }
  for (const button of [graph,list]) {
    button.onclick = e => {
      if (!slid || !e.detail) choose(button);
      slid = false;
    };
    button.onpointerdown = e => {
      if (!e.isPrimary || e.button !== 0 || slide) return;
      slid = false;
      reverseThumb = !map;
      slide = {id:e.pointerId, x:e.clientX, sampleX:e.clientX, sampleTime:e.timeStamp ?? performance.now(), speed:0, fast:0, start:thumbPosition, width:button.offsetWidth, last:performance.now(), frame:null, velocity:0};
      button.setPointerCapture(e.pointerId);
    };
    button.onpointermove = e => {
      if (slide?.id !== e.pointerId) return;
      slide.fast = sampleSpeed(slide, e.clientX, e.timeStamp ?? performance.now());
      const delta = e.clientX - slide.x;
      if (!slid && Math.abs(delta) < 4) return;
      if (!slid) slide.last = performance.now();
      slid = true;
      cancelAnimationFrame(settling);
      slide.delta = delta;
      const raw = positionAt(effort(slide.start) + delta / slide.width);
      const edge = Math.max(0,Math.min(1,raw));
      const excess = raw-edge;
      slide.target = edge + .085*Math.tanh(excess*3);
      if (reduced.matches) return paintThumb(edge);
      if (slide.frame === null) slide.frame = requestAnimationFrame(followThumb);
    };
    button.onpointerup = button.onpointercancel = button.onlostpointercapture = e => {
      if (slide?.id !== e.pointerId) return;
      const {frame,velocity} = slide;
      cancelAnimationFrame(frame);
      slide = null;
      if (!slid) return;
      if (e.type === "pointerup") {
        // Commit the side of the visible larger lobe only on release.
        choose(progress >= (reverseThumb ? 1-lobeCrossover : lobeCrossover) ? list : graph, Math.max(-3,Math.min(3,velocity)));
      }
      else settle(map ? 0 : 1);
    };
  }
  search.oninput = render;
  render();
  document.body.append(host);
  dialog.showModal();
}

let dshPending = false;
let dshRetry = null;
async function routeToDsh(event) {
  if (!event.isTrusted || event.defaultPrevented) return;
  if (event.type === "keydown" && (event.key !== "Enter" || event.shiftKey ||
      event.isComposing || event.keyCode === 229)) return;
  const editor = findComposer();
  if (!editor) return;
  if (event.type === "keydown" && !editor.contains(event.target)) return;
  if (event.type === "click") {
    const button = event.target.closest?.("button");
    if (!button || !(button === findSendButton(false, editor) ||
        button.matches('[data-testid="send-button"],#composer-submit-button'))) return;
  }
  const draft = getComposerText(editor);
  const match = /^\s*todsh(?=$|[\s:：])[\s:：]*([\s\S]*)$/i.exec(draft);
  const listOnly = /^\/?(tolist|toshow)$/i.exec(draft.trim())?.[1].toLowerCase();
  if (!match && !listOnly) return;
  event.preventDefault();
  event.stopImmediatePropagation();
  if (dshPending || event.repeat) return;
  if (listOnly) {
    dshPending = true;
    try {
      const current = /\/c\/([\w-]{1,128})\/?$/.exec(window.location.pathname)?.[1] || "";
      const reply = await relayFetch("/" + listOnly, "POST", { current });
      if (!reply.data?.ok) {
        setStatus("error", listOnly + ": " + (reply.status === 404 ? "请重启中继" : reply.data?.error || reply.error || "查询失败"), true);
        return;
      }
      try { showDshList(reply.data.list, listOnly, current); }
      catch { return setStatus("error", "请重启新版中继再查询", true); }
      if (editor.isConnected && getComposerText(editor) === draft) clearComposer(editor);

    } finally { dshPending = false; }
    return;
  }
  const body = match[1].trim();
  if (!body) return setStatus("error", "todsh 后请输入正文", true);
  dshPending = true;
  try {
    const id = /(?:^|\/)c\/([a-zA-Z0-9_-]{1,128})\/?$/.exec(window.location.pathname)?.[1];
    const source = id ? "https://chatgpt.com/c/" + id : "未分配对话 ID";
    const text = "[ChatGPT] " + source + "\n" + body;
    if (dshRetry?.text !== text) dshRetry = { text, id: crypto.randomUUID() };
    setStatus("sending", "DSH");
    const reply = await relayFetch("/todsh", "POST", dshRetry);
    if (!reply.ok || !reply.data?.ok) {
      setStatus("error", "DSH: " + (reply.data?.error || reply.error || "发送未确认"), true);
      return;
    }
    dshRetry = null;
    if (editor.isConnected && getComposerText(editor) === draft) clearComposer(editor);
    setStatus("success", "已发送至 DSH", true);
  } finally {
    dshPending = false;
  }
}
window.addEventListener("keydown", routeToDsh, true);
window.addEventListener("click", routeToDsh, true);

let pollLoopStarted = false;

async function pollLoop() {
  if (pollLoopStarted) return;
  pollLoopStarted = true;

  while (true) {
    const conversationId = getPollConversationId();
    try {
      const response = await relayFetch(
        "/poll?conversationId=" +
          encodeURIComponent(conversationId) +
          "&wait=" +
          POLL_WAIT_SECONDS,
        "GET"
      );

      if (!response.ok) {
        setStatus("disconnected", response.error || "cannot reach relay");
        await sleep(ERROR_RETRY_MS);
        continue;
      }

      if (response.status === 204) {
        // Neutral idle unless the last request left a success/failure outcome.
        setStatus("idle", "polling conversation " + conversationId);
        continue;
      }

      if (response.status === 200) {
        const request = response.data && response.data.request;
        if (request) {
          try {
            await handleRequest(request);
          } catch (err) {
            // handleRequest should post every failure itself; this is a final
            // safety net so a bug can never stop the poll loop.
            console.error("[ChatGPT Bridge] handleRequest threw:", err);
            setStatus(
              "error",
              "request handling failed: " + errorMessage(err),
              true
            );
          }
        } else {
          setStatus("error", "relay returned 200 without a request object");
          await sleep(ERROR_RETRY_MS);
        }
        continue;
      }

      if (response.status === 400) {
        setStatus(
          "error",
          "relay rejected /poll: " +
            ((response.data && response.data.error) || "bad request")
        );
        await sleep(ERROR_RETRY_MS);
        continue;
      }

      setStatus("disconnected", "unexpected relay HTTP " + response.status);
      await sleep(ERROR_RETRY_MS);
    } catch (err) {
      setStatus("disconnected", errorMessage(err));
      await sleep(ERROR_RETRY_MS);
    }
  }
}

/* ------------------------------------------------------------------ */
/* Boot                                                                */
/* ------------------------------------------------------------------ */

setStatus("starting", "polling conversation " + getPollConversationId());
pollLoop().catch((err) => {
  setStatus("disconnected", errorMessage(err));
  console.error("[ChatGPT Bridge] poll loop stopped:", err);
});
