/**
 * Tool definitions for the AskGPT bridge. `defineTool` is injected
 * from the host (@deepseek-ai/dsh-tools) so this module stays testable without
 * resolving the host package at import time.
 */

import {
  CLIENT_TIMEOUT_MARGIN_MS,
  DEFAULT_TIMEOUT_SEC,
  MAX_TIMEOUT_SEC,
  STATUS_TIMEOUT_MS,
  askRelay,
  getHealth,
  normalizeTimeoutSec,
  resolveRelayUrl,
} from './bridge.js';

export const ASK_TOOL_NAME = 'chatgpt_ask';
export const STATUS_TOOL_NAME = 'chatgpt_bridge_status';

/**
 * Validate chatgpt_ask arguments beyond what defineTool's schema checks.
 * @param {unknown} args
 * @returns {{ text: string, timeoutSec: number }}
 */
export function validateAskArgs(args) {
  if (args === null || typeof args !== 'object' || Array.isArray(args)) {
    throw new Error('invalid arguments: expected an object with { text, timeoutSec? }');
  }
  const extra = Object.keys(args).filter((key) => key !== 'text' && key !== 'timeoutSec');
  if (extra.length > 0) {
    throw new Error(`invalid arguments: unexpected argument(s): ${extra.join(', ')}`);
  }
  if (typeof args.text !== 'string' || args.text.trim() === '') {
    throw new Error('invalid arguments: text must be a non-empty string');
  }
  let timeoutSec;
  try {
    timeoutSec = normalizeTimeoutSec(args.timeoutSec);
  } catch (cause) {
    throw new Error(cause?.message ?? String(cause));
  }
  return { text: args.text, timeoutSec };
}

/**
 * Build the two DSH tool definitions.
 * @param {{
 *   defineTool: Function,
 *   getConfig?: () => { relayUrl?: unknown } | undefined,
 *   env?: Record<string, string | undefined>,
 *   fetchImpl?: typeof fetch,
 *   marginMs?: number,
 *   statusTimeoutMs?: number,
 * }} options
 */
export function createTools({
  defineTool,
  getConfig = () => ({}),
  env = process.env,
  fetchImpl = fetch,
  marginMs = CLIENT_TIMEOUT_MARGIN_MS,
  statusTimeoutMs = STATUS_TIMEOUT_MS,
} = {}) {
  if (typeof defineTool !== 'function') throw new TypeError('createTools requires defineTool');

  const resolveBaseUrl = () => {
    let config;
    try {
      config = getConfig() ?? {};
    } catch (cause) {
      throw new Error(`chatgpt_commander_bridge configuration error: cannot read plugin config: ${cause?.message ?? cause}`);
    }
    try {
      return resolveRelayUrl({ config, env });
    } catch (cause) {
      throw new Error(`chatgpt_commander_bridge configuration error: ${cause?.message ?? cause}`);
    }
  };

  const ask = defineTool({
    name: ASK_TOOL_NAME,
    description:
      'Send the user\'s question to the user\'s logged-in ChatGPT page through the local AskGPT relay '
      + 'and wait for the assistant reply. The relay forwards the text to the Edge extension on the ChatGPT tab '
      + 'and resolves with the finished reply. Use this when the user asks you to consult ChatGPT. '
      + `timeoutSec defaults to ${DEFAULT_TIMEOUT_SEC} and is capped at ${MAX_TIMEOUT_SEC}; the HTTP client waits `
      + '15 seconds beyond timeoutSec before giving up. Returns the assistant reply text. '
      + 'A 409 error means another question is in flight; a 504 error means ChatGPT did not answer in time.',
    parameters: {
      text: {
        type: 'string',
        required: true,
        description: 'Question/prompt to send to the ChatGPT page. Must be non-empty.',
      },
      timeoutSec: {
        type: 'number',
        description: `Seconds to wait for ChatGPT to finish answering (default ${DEFAULT_TIMEOUT_SEC}, max ${MAX_TIMEOUT_SEC}). Values above ${MAX_TIMEOUT_SEC} are capped to ${MAX_TIMEOUT_SEC}.`,
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          text: { type: 'string', required: true },
          timeoutSec: { type: 'number', required: true },
          elapsedMs: { type: 'number', required: true },
          conversationId: { type: 'string' },
        },
      },
      render(_args, value) {
        return [{ type: 'text', text: value.text }];
      },
    },
    async execute(args, exec) {
      const { text, timeoutSec } = validateAskArgs(args);
      const baseUrl = resolveBaseUrl();
      return askRelay({
        baseUrl,
        text,
        timeoutSec,
        marginMs,
        execSignal: exec?.signal,
        fetchImpl,
      });
    },
  });

  const status = defineTool({
    name: STATUS_TOOL_NAME,
    description:
      'Check whether the local AskGPT relay is reachable by calling GET /health. '
      + 'Returns a structured status object (rendered as JSON) with ok/reachable/relayUrl/httpStatus/health/error/elapsedMs. '
      + 'If the relay is not running, returns ok:false, reachable:false and an explanatory error instead of throwing.',
    parameters: {},
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean', required: true },
          reachable: { type: 'boolean', required: true },
          relayUrl: { type: 'string', required: true },
          httpStatus: { type: 'integer' },
          health: { type: 'json' },
          error: { type: 'string' },
          elapsedMs: { type: 'number', required: true },
        },
      },
      render(_args, value) {
        return [{ type: 'text', text: JSON.stringify(value, null, 2) }];
      },
    },
    async execute(args, exec) {
      const keys = args !== null && typeof args === 'object' && !Array.isArray(args) ? Object.keys(args) : [];
      if (keys.length > 0) {
        throw new Error(`invalid arguments: ${STATUS_TOOL_NAME} takes no arguments (got: ${keys.join(', ')})`);
      }
      let baseUrl;
      try {
        baseUrl = resolveBaseUrl();
      } catch (cause) {
        let configured = '';
        try {
          const raw = getConfig()?.relayUrl;
          if (typeof raw === 'string') configured = raw;
        } catch {
          /* unreadable config: report the configuration error with an empty URL */
        }
        return {
          ok: false,
          reachable: false,
          relayUrl: configured,
          error: `configuration error: ${cause?.message ?? cause}`,
          elapsedMs: 0,
        };
      }
      return getHealth({
        baseUrl,
        timeoutMs: statusTimeoutMs,
        execSignal: exec?.signal,
        fetchImpl,
      });
    },
  });

  return [ask, status];
}
