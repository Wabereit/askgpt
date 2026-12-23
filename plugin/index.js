/**
 * chatgpt-commander-bridge — DSH plugin entry.
 *
 * Registers two host tools:
 *   chatgpt_ask            -> POST {relayUrl}/ask and return the ChatGPT reply
 *   chatgpt_bridge_status  -> GET  {relayUrl}/health and report reachability
 *
 * Relay URL precedence: env CHATGPT_BRIDGE_URL > row config.relayUrl >
 * http://127.0.0.1:8765.
 */

import { createTools, ASK_TOOL_NAME, STATUS_TOOL_NAME } from './lib/tools.js';

export const name = 'chatgpt-commander-bridge';
export const inject = ['tools'];

/**
 * Resolve the host's defineTool. When loaded by DSH, the runtime package
 * interception resolves the bare package specifier. For standalone tests,
 * DSH_TOOLS_PATH may point at an installed lib/index.js.
 */
export async function loadDefineTool() {
  try {
    const mod = await import('@deepseek-ai/dsh-tools');
    if (mod?.defineTool) return mod.defineTool;
  } catch {
    /* fall through to DSH_TOOLS_PATH */
  }
  const override = process.env.DSH_TOOLS_PATH;
  if (override) {
    const { pathToFileURL } = await import('node:url');
    const href = override.startsWith('file:') ? override : pathToFileURL(override).href;
    const mod = await import(href);
    if (mod?.defineTool) return mod.defineTool;
  }
  throw new Error('chatgpt-commander-bridge: cannot resolve @deepseek-ai/dsh-tools (set DSH_TOOLS_PATH for local development)');
}

/**
 * Mount the plugin: register both tools and return a disposer.
 * @param {any} ctx cordis context carrying `tools`
 * @param {{ relayUrl?: string }} [config] row config from cordis.patch.yml
 */
export async function apply(ctx, config = {}) {
  if (!ctx?.tools?.register) {
    throw new Error('chatgpt-commander-bridge: ctx.tools.register is unavailable; is the tools service loaded?');
  }
  const defineTool = await loadDefineTool();
  const tools = createTools({
    defineTool,
    getConfig: () => config ?? {},
    env: process.env,
  });
  const disposers = tools.map((tool) => ctx.tools.register(tool));
  return () => {
    for (const dispose of disposers.reverse()) {
      try {
        dispose?.();
      } catch {
        /* best-effort unregister */
      }
    }
  };
}

export { createTools, ASK_TOOL_NAME, STATUS_TOOL_NAME };
