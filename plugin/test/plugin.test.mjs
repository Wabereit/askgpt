import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, join } from 'node:path';

const testDir = dirname(fileURLToPath(import.meta.url));
const pluginRoot = dirname(testDir);

// The plugin resolves @deepseek-ai/dsh-tools from the DSH host at runtime.
// For standalone tests, point it at the extracted host package copy.
const testDshTools = process.env.DSH_TOOLS_PATH || join(pluginRoot, 'devtools/testdeps/node_modules/@deepseek-ai/dsh-tools/lib/index.js');
if (!process.env.DSH_TOOLS_PATH) process.env.DSH_TOOLS_PATH = testDshTools;

const {
  apply,
  createTools,
  ASK_TOOL_NAME,
  STATUS_TOOL_NAME,
} = await import('../index.js');
const {
  DEFAULT_RELAY_URL,
  DEFAULT_TIMEOUT_SEC,
  MAX_TIMEOUT_SEC,
  CLIENT_TIMEOUT_MARGIN_MS,
  RelayError,
  clientTimeoutMs,
  normalizeTimeoutSec,
  resolveRelayUrl,
} = await import('../lib/bridge.js');
const { validateJsonSchemaValue } = await import(pathToFileURL(testDshTools).href);

const { startMockRelay, deadBaseUrl } = await import('./mock-relay.mjs');

// Output values are validated against the schema the host actually receives:
// defineTool's compiled output.schema (author-facing `type: 'json'` is compiled
// to raw JSON Schema there, so the raw validator is only fed compiled schemas).
function assertAskOutput(ask, value) {
  assert.deepEqual(validateJsonSchemaValue(ask.output.schema, value, ''), []);
}
function assertStatusOutput(status, value) {
  assert.deepEqual(validateJsonSchemaValue(status.output.schema, value, ''), []);
}

// Real host defineTool loaded through the same fallback path the plugin uses.
const { loadDefineTool } = await import('../index.js');
const realDefineTool = await loadDefineTool();

function buildTools({ relayUrl, env = {}, marginMs, statusTimeoutMs } = {}) {
  return createTools({
    defineTool: realDefineTool,
    getConfig: () => (relayUrl === undefined ? {} : { relayUrl }),
    env,
    marginMs,
    statusTimeoutMs,
  });
}

let relay;
let deadUrl;

before(async () => {
  relay = await startMockRelay();
  deadUrl = await deadBaseUrl();
});
after(async () => {
  await relay?.close();
});
function resetRelay() {
  relay.state.mode = 'ok';
  relay.state.healthStatus = 200;
  relay.state.healthBody = { ok: true, service: 'chatgpt-commander-relay', page: 'ready' };
  relay.state.requests = [];
  relay.state.conversationId = undefined;
  relay.state.replyText = (text) => `echo:${text}`;
}

describe('relay URL / timeout configuration', () => {
  test('defaults and overrides resolve with env > config > default precedence', () => {
    assert.equal(DEFAULT_RELAY_URL, 'http://127.0.0.1:8765');
    assert.equal(resolveRelayUrl({ config: {}, env: {} }), 'http://127.0.0.1:8765');
    assert.equal(resolveRelayUrl({ config: { relayUrl: 'http://127.0.0.1:19999/' }, env: {} }), 'http://127.0.0.1:19999');
    assert.equal(
      resolveRelayUrl({ config: { relayUrl: 'http://127.0.0.1:19999' }, env: { CHATGPT_BRIDGE_URL: 'http://127.0.0.1:28888/' } }),
      'http://127.0.0.1:28888',
    );
    assert.equal(resolveRelayUrl({ config: {}, env: { CHATGPT_BRIDGE_URL: '  ' } }), DEFAULT_RELAY_URL);
  });

  test('invalid relay URLs are rejected', () => {
    assert.throws(() => resolveRelayUrl({ config: { relayUrl: 'ftp://127.0.0.1:8765' }, env: {} }), /protocol must be http/);
    assert.throws(() => resolveRelayUrl({ config: { relayUrl: 123 }, env: {} }), /must be a string/);
    assert.throws(() => resolveRelayUrl({ config: { relayUrl: 'not a url' }, env: {} }), /invalid relay URL/);
  });

  test('timeout defaults to 300, caps at 900, rejects non-positive values', () => {
    assert.equal(DEFAULT_TIMEOUT_SEC, 300);
    assert.equal(MAX_TIMEOUT_SEC, 900);
    assert.equal(normalizeTimeoutSec(undefined), 300);
    assert.equal(normalizeTimeoutSec(600), 600);
    assert.equal(normalizeTimeoutSec(5000), 900);
    assert.throws(() => normalizeTimeoutSec(0), /positive number/);
    assert.throws(() => normalizeTimeoutSec(-5), /positive number/);
    assert.throws(() => normalizeTimeoutSec(Number.NaN), /positive number/);
  });

  test('HTTP client deadline is timeoutSec + 15 s', () => {
    assert.equal(CLIENT_TIMEOUT_MARGIN_MS, 15_000);
    assert.equal(clientTimeoutMs(300), 315_000);
    assert.equal(clientTimeoutMs(900), 915_000);
    assert.equal(clientTimeoutMs(0.5), 15_500);
  });
});

describe('chatgpt_bridge_status', () => {
  test('healthy relay: reports ok, reachable, httpStatus and health body; schema + render valid', async () => {
    resetRelay();
    const tools = buildTools({ relayUrl: relay.baseUrl, env: {} });
    const status = tools.find((tool) => tool.name === STATUS_TOOL_NAME);
    assert.ok(status, 'status tool registered');
    const value = await status.execute({});
    assert.equal(value.ok, true);
    assert.equal(value.reachable, true);
    assert.equal(value.relayUrl, relay.baseUrl);
    assert.equal(value.httpStatus, 200);
    assert.deepEqual(value.health, { ok: true, service: 'chatgpt-commander-relay', page: 'ready' });
    assert.ok(value.elapsedMs >= 0);
    assertStatusOutput(status, value);
    const rendered = status.output.render({}, value);
    assert.equal(rendered.length, 1);
    assert.equal(rendered[0].type, 'text');
    assert.deepEqual(JSON.parse(rendered[0].text), value);
    assert.deepEqual(relay.state.requests.map((r) => `${r.method} ${r.url}`), ['GET /health']);
  });

  test('unhealthy HTTP status is reported with error, not thrown', async () => {
    resetRelay();
    relay.state.healthStatus = 503;
    relay.state.healthBody = { ok: false, error: 'starting up' };
    const status = buildTools({ relayUrl: relay.baseUrl, env: {} }).find((tool) => tool.name === STATUS_TOOL_NAME);
    const value = await status.execute({});
    assert.equal(value.ok, false);
    assert.equal(value.reachable, true);
    assert.equal(value.httpStatus, 503);
    assert.match(value.error, /503.*starting up/);
    assertStatusOutput(status, value);
  });

  test('unreachable relay is reported explicitly, not thrown', async () => {
    const status = buildTools({ relayUrl: deadUrl, env: {} }).find((tool) => tool.name === STATUS_TOOL_NAME);
    const value = await status.execute({});
    assert.equal(value.ok, false);
    assert.equal(value.reachable, false);
    assert.equal(value.relayUrl, deadUrl);
    assert.match(value.error, /unreachable/);
    assert.match(value.error, /chatgpt_bridge_status/);
    assertStatusOutput(status, value);
  });

  test('health probe timeout is reported as unreachable with a timeout error', async () => {
    resetRelay();
    relay.state.mode = 'hang';
    // health handler answers immediately; simulate a hanging health endpoint by pointing at a server that never replies.
    const http = await import('node:http');
    const hangServer = http.createServer(() => {});
    await new Promise((resolve) => hangServer.listen(0, '127.0.0.1', resolve));
    const hangUrl = `http://127.0.0.1:${hangServer.address().port}`;
    try {
      const status = buildTools({ relayUrl: hangUrl, env: {}, statusTimeoutMs: 120 }).find((tool) => tool.name === STATUS_TOOL_NAME);
      const started = Date.now();
      const value = await status.execute({});
      assert.equal(value.ok, false);
      assert.equal(value.reachable, false);
      assert.match(value.error, /did not answer GET/);
      assert.ok(Date.now() - started < 2000);
      assertStatusOutput(status, value);
    } finally {
      hangServer.closeAllConnections?.();
      await new Promise((resolve) => hangServer.close(resolve));
    }
  });

  test('status rejects unexpected arguments', async () => {
    const status = buildTools({ relayUrl: relay.baseUrl, env: {} }).find((tool) => tool.name === STATUS_TOOL_NAME);
    await assert.rejects(() => status.execute({ unexpected: 1 }), /takes no arguments/);
  });

  test('env CHATGPT_BRIDGE_URL overrides plugin config at call time', async () => {
    resetRelay();
    const tools = buildTools({ relayUrl: deadUrl, env: { CHATGPT_BRIDGE_URL: relay.baseUrl } });
    const status = tools.find((tool) => tool.name === STATUS_TOOL_NAME);
    const value = await status.execute({});
    assert.equal(value.ok, true);
    assert.equal(value.relayUrl, relay.baseUrl);
  });

  test('invalid relayUrl config is reported by status, not thrown', async () => {
    const status = buildTools({ relayUrl: 'ftp://127.0.0.1:8765', env: {} }).find((tool) => tool.name === STATUS_TOOL_NAME);
    const value = await status.execute({});
    assert.equal(value.ok, false);
    assert.equal(value.reachable, false);
    assert.match(value.error, /configuration error/);
    assertStatusOutput(status, value);
  });
});

describe('chatgpt_ask', () => {
  test('success: POST /ask {text, timeoutSec} default 300, returns reply text; schema + render valid', async () => {
    resetRelay();
    const ask = buildTools({ relayUrl: relay.baseUrl, env: {} }).find((tool) => tool.name === ASK_TOOL_NAME);
    assert.ok(ask, 'ask tool registered');
    const value = await ask.execute({ text: '你好，ChatGPT' });
    assert.equal(value.text, 'echo:你好，ChatGPT');
    assert.equal(value.timeoutSec, 300);
    assert.ok(value.elapsedMs >= 0);
    assert.equal('conversationId' in value, false);
    assertAskOutput(ask, value);
    const rendered = ask.output.render({ text: '你好，ChatGPT' }, value);
    assert.deepEqual(rendered, [{ type: 'text', text: 'echo:你好，ChatGPT' }]);
    const askReq = relay.state.requests.find((r) => r.url === '/ask');
    assert.equal(askReq.method, 'POST');
    assert.deepEqual(askReq.body, { text: '你好，ChatGPT', timeoutSec: 300 });
  });

  test('custom timeoutSec is forwarded and values above 900 are capped', async () => {
    resetRelay();
    const ask = buildTools({ relayUrl: relay.baseUrl, env: {} }).find((tool) => tool.name === ASK_TOOL_NAME);
    const custom = await ask.execute({ text: 'q1', timeoutSec: 42.5 });
    assert.equal(custom.timeoutSec, 42.5);
    assert.deepEqual(relay.state.requests.at(-1).body, { text: 'q1', timeoutSec: 42.5 });

    const capped = await ask.execute({ text: 'q2', timeoutSec: 5000 });
    assert.equal(capped.timeoutSec, 900);
    assert.deepEqual(relay.state.requests.at(-1).body, { text: 'q2', timeoutSec: 900 });
  });

  test('relay 200 with optional conversationId keeps it and passes output schema', async () => {
    resetRelay();
    relay.state.conversationId = 'conv-123';
    const ask = buildTools({ relayUrl: relay.baseUrl, env: {} }).find((tool) => tool.name === ASK_TOOL_NAME);
    const value = await ask.execute({ text: 'hi' });
    assert.equal(value.conversationId, 'conv-123');
    assertAskOutput(ask, value);
  });

  test('409 busy -> clear busy error', async () => {
    resetRelay();
    relay.state.mode = 'busy';
    const ask = buildTools({ relayUrl: relay.baseUrl, env: {} }).find((tool) => tool.name === ASK_TOOL_NAME);
    await assert.rejects(
      () => ask.execute({ text: 'q' }),
      (error) => error instanceof RelayError && error.code === 'busy' && error.status === 409
        && /busy \(HTTP 409\)/.test(error.message) && /another ask is in flight/.test(error.message),
    );
  });

  test('504 timeout -> clear relay timeout error', async () => {
    resetRelay();
    relay.state.mode = 'timeout';
    const ask = buildTools({ relayUrl: relay.baseUrl, env: {} }).find((tool) => tool.name === ASK_TOOL_NAME);
    await assert.rejects(
      () => ask.execute({ text: 'q', timeoutSec: 5 }),
      (error) => error instanceof RelayError && error.code === 'relay-timeout' && error.status === 504
        && /timed out waiting for ChatGPT \(HTTP 504\) after timeoutSec=5s/.test(error.message)
        && /larger timeoutSec/.test(error.message),
    );
  });

  test('400 invalid -> clear rejected-request error', async () => {
    resetRelay();
    relay.state.mode = 'invalid';
    const ask = buildTools({ relayUrl: relay.baseUrl, env: {} }).find((tool) => tool.name === ASK_TOOL_NAME);
    await assert.rejects(
      () => ask.execute({ text: 'q' }),
      (error) => error instanceof RelayError && error.code === 'bad-request' && error.status === 400
        && /rejected the request as invalid \(HTTP 400\).*text must be a non-empty string/.test(error.message),
    );
  });

  test('other HTTP errors and malformed payloads are reported', async () => {
    resetRelay();
    relay.state.mode = 'bad';
    const ask = buildTools({ relayUrl: relay.baseUrl, env: {} }).find((tool) => tool.name === ASK_TOOL_NAME);
    await assert.rejects(() => ask.execute({ text: 'q' }), /returned HTTP 500: relay exploded/);

    relay.state.mode = 'badpayload';
    await assert.rejects(() => ask.execute({ text: 'q' }), /unexpected 200 payload/);
  });

  test('connection failure -> clear unreachable error naming the relay URL', async () => {
    const ask = buildTools({ relayUrl: deadUrl, env: {} }).find((tool) => tool.name === ASK_TOOL_NAME);
    await assert.rejects(
      () => ask.execute({ text: 'q' }),
      (error) => error instanceof RelayError && error.code === 'unreachable'
        && error.message.includes('unreachable at')
        && error.message.includes(deadUrl)
        && /chatgpt_bridge_status/.test(error.message),
    );
  });

  test('HTTP client timeout fires at timeoutSec + margin (hung relay)', async () => {
    resetRelay();
    relay.state.mode = 'hang';
    const ask = buildTools({ relayUrl: relay.baseUrl, env: {}, marginMs: 120 }).find((tool) => tool.name === ASK_TOOL_NAME);
    const started = Date.now();
    await assert.rejects(
      () => ask.execute({ text: 'hang', timeoutSec: 0.05 }),
      (error) => error instanceof RelayError && error.code === 'client-timeout'
        && /HTTP client timed out after 170ms/.test(error.message)
        && /timeoutSec=0\.05s \+ 0s client margin/.test(error.message),
    );
    const elapsed = Date.now() - started;
    assert.ok(elapsed >= 130 && elapsed < 3000, `client timeout elapsed=${elapsed}ms`);
  });

  test('caller abort signal cancels the request', async () => {
    resetRelay();
    relay.state.mode = 'hang';
    const ask = buildTools({ relayUrl: relay.baseUrl, env: {} }).find((tool) => tool.name === ASK_TOOL_NAME);
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 30);
    await assert.rejects(
      () => ask.execute({ text: 'cancel me' }, { signal: controller.signal }),
      (error) => error instanceof RelayError && error.code === 'aborted' && /cancelled/.test(error.message),
    );
  });
});

describe('argument validation (via real defineTool)', () => {
  test('missing text -> ToolArgsError from defineTool schema validation', async () => {
    const ask = buildTools({ relayUrl: relay.baseUrl, env: {} }).find((tool) => tool.name === ASK_TOOL_NAME);
    await assert.rejects(
      () => ask.execute({}),
      (error) => error.name === 'ToolArgsError' && /invalid arguments/.test(error.message) && /text/.test(error.message),
    );
  });

  test('wrong timeoutSec type -> ToolArgsError', async () => {
    const ask = buildTools({ relayUrl: relay.baseUrl, env: {} }).find((tool) => tool.name === ASK_TOOL_NAME);
    await assert.rejects(
      () => ask.execute({ text: 'q', timeoutSec: '10' }),
      (error) => error.name === 'ToolArgsError' && /timeoutSec/.test(error.message),
    );
  });

  test('empty/whitespace text and unknown arguments are rejected manually', async () => {
    const ask = buildTools({ relayUrl: relay.baseUrl, env: {} }).find((tool) => tool.name === ASK_TOOL_NAME);
    await assert.rejects(() => ask.execute({ text: '   ' }), /text must be a non-empty string/);
    await assert.rejects(() => ask.execute({ text: 'q', extra: true }), /unexpected argument\(s\): extra/);
  });

  test('non-positive timeoutSec is rejected', async () => {
    const ask = buildTools({ relayUrl: relay.baseUrl, env: {} }).find((tool) => tool.name === ASK_TOOL_NAME);
    await assert.rejects(() => ask.execute({ text: 'q', timeoutSec: 0 }), /timeoutSec must be a positive number/);
    await assert.rejects(() => ask.execute({ text: 'q', timeoutSec: -1 }), /timeoutSec must be a positive number/);
  });

  test('tool parameter schemas are valid object schemas with expected properties', () => {
    const tools = buildTools({ relayUrl: relay.baseUrl, env: {} });
    const ask = tools.find((tool) => tool.name === ASK_TOOL_NAME);
    const status = tools.find((tool) => tool.name === STATUS_TOOL_NAME);
    assert.equal(ask.parameters.type, 'object');
    assert.equal(ask.parameters.properties.text.type, 'string');
    assert.equal(ask.parameters.properties.timeoutSec.type, 'number');
    assert.deepEqual(ask.parameters.required, ['text']);
    assert.equal(status.parameters.type, 'object');
    assert.deepEqual(status.parameters.properties, {});
    assert.deepEqual(status.parameters.required, undefined);
    assert.equal(ask.output.schema.type, 'object');
    assert.equal(status.output.schema.type, 'object');
    assert.equal(typeof ask.output.render, 'function');
    assert.equal(typeof status.output.render, 'function');
  });
});

describe('plugin entry apply()', () => {
  test('registers chatgpt_ask + chatgpt_bridge_status through ctx.tools.register and returns a disposer', async () => {
    resetRelay();
    const registered = new Map();
    const ctx = {
      tools: {
        register(definition) {
          assert.equal(registered.has(definition.name), false, 'no duplicate registration');
          registered.set(definition.name, definition);
          return () => registered.delete(definition.name);
        },
      },
    };
    const dispose = await apply(ctx, { relayUrl: relay.baseUrl });
    assert.deepEqual([...registered.keys()].sort(), [ASK_TOOL_NAME, STATUS_TOOL_NAME].sort());
    assert.equal(typeof dispose, 'function');

    const value = await registered.get(ASK_TOOL_NAME).execute({ text: 'via apply' });
    assert.equal(value.text, 'echo:via apply');
    const statusValue = await registered.get(STATUS_TOOL_NAME).execute({});
    assert.equal(statusValue.ok, true);

    dispose();
    assert.equal(registered.size, 0);
  });

  test('apply fails clearly when the tools service is unavailable', async () => {
    await assert.rejects(() => apply({}, {}), /ctx\.tools\.register is unavailable/);
  });
});
