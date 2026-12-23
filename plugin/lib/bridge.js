/**
 * HTTP client logic for the local AskGPT relay.
 *
 * Relay contract (relay listens on http://127.0.0.1:8765 by default):
 *   GET  /health -> 200 JSON
 *   POST /ask    { text, timeoutSec, conversationId? }
 *                -> 200 { ok: true, text } | 409 busy | 504 timeout | 400 invalid
 *   POST /result is called by the Edge extension, never by this plugin.
 *
 * This module has no DSH imports so it can be unit-tested standalone.
 */

export const DEFAULT_RELAY_URL = 'http://127.0.0.1:8765';
export const DEFAULT_TIMEOUT_SEC = 300;
export const MAX_TIMEOUT_SEC = 900;
/** Extra HTTP-client budget on top of the relay's own timeoutSec (default 15 s). */
export const CLIENT_TIMEOUT_MARGIN_MS = 15_000;
/** Budget for the lightweight GET /health probe. */
export const STATUS_TIMEOUT_MS = 5_000;

/** Error raised by the relay client; `code` is stable for callers/tests. */
export class RelayError extends Error {
  constructor(message, { code = 'relay-error', status, cause } = {}) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = 'RelayError';
    this.code = code;
    if (status !== undefined) this.status = status;
  }
}

/**
 * Validate and canonicalize a relay base URL (no trailing slash).
 * @param {unknown} raw
 * @returns {string}
 */
export function normalizeRelayUrl(raw) {
  if (typeof raw !== 'string' || raw.trim() === '') {
    throw new RelayError('relay URL must be a non-empty string', { code: 'invalid-config' });
  }
  let url;
  try {
    url = new URL(raw.trim());
  } catch (cause) {
    throw new RelayError(`invalid relay URL ${JSON.stringify(raw)}: ${cause?.message ?? cause}`, { code: 'invalid-config', cause });
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new RelayError(`invalid relay URL ${JSON.stringify(raw)}: protocol must be http: or https:`, { code: 'invalid-config' });
  }
  return url.toString().replace(/\/+$/, '');
}

function pickUrl(value, source) {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') {
    throw new RelayError(`${source} must be a string`, { code: 'invalid-config' });
  }
  const trimmed = value.trim();
  return trimmed === '' ? undefined : trimmed;
}

/**
 * Resolve the relay base URL. Precedence: env CHATGPT_BRIDGE_URL > config.relayUrl
 * > built-in default http://127.0.0.1:8765. Values are read at call time.
 * @param {{ config?: { relayUrl?: unknown }, env?: Record<string, string | undefined> }} [options]
 * @returns {string}
 */
export function resolveRelayUrl({ config = {}, env = process.env } = {}) {
  const fromEnv = pickUrl(env?.CHATGPT_BRIDGE_URL, 'CHATGPT_BRIDGE_URL');
  const fromConfig = pickUrl(config?.relayUrl, 'config.relayUrl');
  return normalizeRelayUrl(fromEnv ?? fromConfig ?? DEFAULT_RELAY_URL);
}

/**
 * Normalize timeoutSec: default 300, clamp above 900 down to 900, reject
 * non-positive / non-finite values.
 * @param {unknown} raw
 * @returns {number}
 */
export function normalizeTimeoutSec(raw) {
  if (raw === undefined || raw === null) return DEFAULT_TIMEOUT_SEC;
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) {
    throw new RelayError(
      `invalid arguments: timeoutSec must be a positive number of seconds (default ${DEFAULT_TIMEOUT_SEC}, max ${MAX_TIMEOUT_SEC})`,
      { code: 'invalid-args' },
    );
  }
  return Math.min(raw, MAX_TIMEOUT_SEC);
}

/** HTTP client timeout in milliseconds: timeoutSec * 1000 + margin (default 15 s). */
export function clientTimeoutMs(timeoutSec, marginMs = CLIENT_TIMEOUT_MARGIN_MS) {
  return Math.round(timeoutSec * 1000) + marginMs;
}

function snippet(text, max = 300) {
  const s = String(text ?? '').replace(/\s+/g, ' ').trim();
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

function relayErrorDetail(json, text) {
  if (json && typeof json === 'object' && !Array.isArray(json)) {
    for (const key of ['error', 'message', 'detail', 'reason', 'code']) {
      const value = json[key];
      if (typeof value === 'string' && value.trim() !== '') return value.trim();
    }
  }
  return snippet(text);
}

async function readBody(response) {
  let text = '';
  try {
    text = await response.text();
  } catch {
    text = '';
  }
  let json;
  if (text.length > 0) {
    try {
      json = JSON.parse(text);
    } catch {
      json = undefined;
    }
  }
  return { text, json };
}

function makeClientSignal(execSignal, timeoutMs) {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new Error('chatgpt bridge HTTP client timeout'));
  }, timeoutMs);
  if (timer.unref) timer.unref();
  const onAbort = () => controller.abort(execSignal?.reason ?? new Error('aborted'));
  if (execSignal !== undefined && execSignal !== null) {
    if (execSignal.aborted) onAbort();
    else execSignal.addEventListener('abort', onAbort, { once: true });
  }
  return {
    signal: controller.signal,
    timedOut: () => timedOut,
    cleanup() {
      clearTimeout(timer);
      execSignal?.removeEventListener?.('abort', onAbort);
    },
  };
}

function errorMessage(cause) {
  if (cause instanceof Error) {
    const code = cause.cause?.code ?? cause.code;
    const base = cause.message || cause.name;
    return code && !base.includes(String(code)) ? `${base} (${code})` : base;
  }
  return String(cause);
}

/**
 * Ask the relay to send a prompt to the ChatGPT page and wait for the reply.
 * @param {{
 *   baseUrl: string,
 *   text: string,
 *   timeoutSec?: number,
 *   marginMs?: number,
 *   execSignal?: AbortSignal,
 *   fetchImpl?: typeof fetch,
 * }} options
 * @returns {Promise<{ text: string, timeoutSec: number, elapsedMs: number, conversationId?: string }>}
 */
export async function askRelay({
  baseUrl,
  text,
  timeoutSec,
  marginMs = CLIENT_TIMEOUT_MARGIN_MS,
  execSignal,
  fetchImpl = fetch,
}) {
  if (typeof text !== 'string' || text.trim() === '') {
    throw new RelayError('invalid arguments: text must be a non-empty string', { code: 'invalid-args' });
  }
  const effectiveTimeout = normalizeTimeoutSec(timeoutSec);
  const base = normalizeRelayUrl(baseUrl);
  const url = `${base}/ask`;
  const limitMs = clientTimeoutMs(effectiveTimeout, marginMs);
  const client = makeClientSignal(execSignal, limitMs);
  const started = Date.now();
  let response;
  let body;
  try {
    response = await fetchImpl(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ text, timeoutSec: effectiveTimeout }),
      signal: client.signal,
    });
    body = await readBody(response);
  } catch (cause) {
    if (client.timedOut()) {
      throw new RelayError(
        `ChatGPT bridge HTTP client timed out after ${limitMs}ms while waiting for ${url} `
        + `(timeoutSec=${effectiveTimeout}s + ${Math.round(marginMs / 1000)}s client margin). `
        + 'The relay never answered; check whether it is alive and whether the ChatGPT page/extension is responding.',
        { code: 'client-timeout', cause },
      );
    }
    if (execSignal?.aborted) {
      throw new RelayError('chatgpt_ask was cancelled before the relay answered', { code: 'aborted', cause });
    }
    throw new RelayError(
      `ChatGPT bridge relay is unreachable at ${base}: ${errorMessage(cause)}. `
      + 'Make sure the relay is running and listening on the configured URL; '
      + 'use chatgpt_bridge_status to probe GET /health.',
      { code: 'unreachable', cause },
    );
  } finally {
    client.cleanup();
  }

  const elapsedMs = Date.now() - started;
  const status = response.status;
  const detail = relayErrorDetail(body.json, body.text);

  if (status === 200) {
    const payload = body.json;
    if (payload === undefined || payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
      throw new RelayError(
        `ChatGPT bridge relay returned an invalid 200 response (expected JSON {ok:true,text}): ${snippet(body.text) || '(empty body)'}`,
        { code: 'bad-response', status },
      );
    }
    if (payload.ok !== true || typeof payload.text !== 'string') {
      throw new RelayError(
        `ChatGPT bridge relay returned an unexpected 200 payload (expected {ok:true,text}): ${snippet(body.text)}`
        + (detail && payload.text === undefined ? ` — ${detail}` : ''),
        { code: 'bad-response', status },
      );
    }
    const result = { text: payload.text, timeoutSec: effectiveTimeout, elapsedMs };
    if (typeof payload.conversationId === 'string') result.conversationId = payload.conversationId;
    return result;
  }

  if (status === 409) {
    throw new RelayError(
      `ChatGPT bridge relay is busy (HTTP 409): another question is still in flight.`
      + (detail ? ` Relay said: ${detail}` : ' Wait for the current question to finish and try again.'),
      { code: 'busy', status },
    );
  }
  if (status === 504) {
    throw new RelayError(
      `ChatGPT bridge relay timed out waiting for ChatGPT (HTTP 504) after timeoutSec=${effectiveTimeout}s.`
      + (detail ? ` Relay said: ${detail}` : '')
      + ` Try again with a larger timeoutSec (max ${MAX_TIMEOUT_SEC}) or check the ChatGPT page/extension.`,
      { code: 'relay-timeout', status },
    );
  }
  if (status === 400) {
    throw new RelayError(
      `ChatGPT bridge relay rejected the request as invalid (HTTP 400)`
      + (detail ? `: ${detail}` : `: ${snippet(body.text) || '(no detail)'}`),
      { code: 'bad-request', status },
    );
  }
  throw new RelayError(
    `ChatGPT bridge relay returned HTTP ${status}${detail ? `: ${detail}` : ''}`,
    { code: 'http-error', status },
  );
}

/**
 * Probe GET /health. Never throws for an unreachable or unhealthy relay: it
 * reports the condition in the returned structured object instead.
 * @param {{
 *   baseUrl: string,
 *   timeoutMs?: number,
 *   execSignal?: AbortSignal,
 *   fetchImpl?: typeof fetch,
 * }} options
 * @returns {Promise<{ ok: boolean, reachable: boolean, relayUrl: string, httpStatus?: number, health?: unknown, error?: string, elapsedMs: number }>}
 */
export async function getHealth({
  baseUrl,
  timeoutMs = STATUS_TIMEOUT_MS,
  execSignal,
  fetchImpl = fetch,
}) {
  let base;
  try {
    base = normalizeRelayUrl(baseUrl);
  } catch (cause) {
    return {
      ok: false,
      reachable: false,
      relayUrl: typeof baseUrl === 'string' ? baseUrl : String(baseUrl),
      error: errorMessage(cause),
      elapsedMs: 0,
    };
  }
  const url = `${base}/health`;
  const client = makeClientSignal(execSignal, timeoutMs);
  const started = Date.now();
  try {
    const response = await fetchImpl(url, {
      method: 'GET',
      headers: { accept: 'application/json' },
      signal: client.signal,
    });
    const body = await readBody(response);
    const elapsedMs = Date.now() - started;
    const result = {
      ok: response.status >= 200 && response.status < 300,
      reachable: true,
      relayUrl: base,
      httpStatus: response.status,
      elapsedMs,
    };
    if (body.json !== undefined) result.health = body.json;
    if (!result.ok) {
      const detail = relayErrorDetail(body.json, body.text);
      result.error = `relay /health returned HTTP ${response.status}${detail ? `: ${detail}` : ''}`;
    }
    return result;
  } catch (cause) {
    const elapsedMs = Date.now() - started;
    let error;
    if (client.timedOut()) {
      error = `relay did not answer GET ${url} within ${timeoutMs}ms (chatgpt_bridge_status probe timed out)`;
    } else if (execSignal?.aborted) {
      error = 'health probe was cancelled';
    } else {
      error = `relay is unreachable at ${base}: ${errorMessage(cause)}. `
        + 'Is the relay running and listening on this URL? '
        + 'chatgpt_bridge_status will keep reporting unreachable until it starts.';
    }
    return {
      ok: false,
      reachable: false,
      relayUrl: base,
      error,
      elapsedMs,
    };
  } finally {
    client.cleanup();
  }
}
