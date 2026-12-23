'use strict';

/**
 * Browser-less unit test for the 1.0.4 message reader (new 2026-12 search-unit
 * DOM) and send/reply helpers. It loads the real extension/content.js source
 * in a Node vm with a tiny fake DOM; it does NOT open a browser or contact the
 * relay. Run with: node reader_fixture_test.js
 */

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');

const TARGET_ID = '11111111-2222-4333-8444-555555555555';
const sourcePath = path.join(__dirname, 'extension', 'content.js');
let source = fs.readFileSync(sourcePath, 'utf8');
const bootAt = source.indexOf('/* Boot');
if (bootAt < 0) throw new Error('Boot section not found in content.js');
const bootSeparator = source.lastIndexOf(
  '/* ------------------------------------------------------------------ */',
  bootAt
);
if (bootSeparator < 0) throw new Error('Boot separator not found in content.js');
source = source.slice(0, bootSeparator);

const state = {
  units: [],
  turns: [],
  stopButtons: [],
  legacyAssistant: [],
  legacyUser: [],
  legacyTurn: []
};

function attrsToString(attrs) {
  return Object.keys(attrs)
    .map((name) => name + '="' + attrs[name] + '"')
    .join(' ');
}

function makeNode(attrs, options) {
  const opts = options || {};
  const node = {
    isConnected: true,
    tagName: opts.tag || 'DIV',
    _text: opts.innerText || '',
    get innerText() {
      return this._text;
    },
    set innerText(value) {
      this._text = String(value || '');
    },
    get textContent() {
      return this._text;
    },
    set textContent(value) {
      this._text = String(value || '');
    },
    _attrs: Object.assign({}, attrs || {}),
    _bodySelectors: opts.bodySelectors || {},
    _closest: opts.closest || {},
    _queryMap: opts.queryMap || {},
    get id() {
      return this._attrs.id || '';
    },
    get className() {
      return this._attrs.class || '';
    },
    getAttribute(name) {
      return Object.prototype.hasOwnProperty.call(this._attrs, name)
        ? this._attrs[name]
        : null;
    },
    hasAttribute(name) {
      return Object.prototype.hasOwnProperty.call(this._attrs, name);
    },
    getAttributeNames() {
      return Object.keys(this._attrs);
    },
    querySelector(selector) {
      if (Object.prototype.hasOwnProperty.call(this._bodySelectors, selector)) {
        return this._bodySelectors[selector];
      }
      if (Object.prototype.hasOwnProperty.call(this._queryMap, selector)) {
        return this._queryMap[selector];
      }
      return null;
    },
    querySelectorAll() {
      return [];
    },
    matches() {
      return false;
    },
    closest(selector) {
      if (Object.prototype.hasOwnProperty.call(this._closest, selector)) {
        return this._closest[selector];
      }
      return null;
    },
    contains(other) {
      return other === this;
    },
    getClientRects() {
      return [{}];
    },
    getBoundingClientRect() {
      return { width: 100, height: 20, top: 0, left: 0 };
    },
    focus() {},
    scrollIntoView() {},
    get outerHTML() {
      return '<div ' + attrsToString(this._attrs) + '></div>';
    }
  };
  return node;
}

function makeUnit(role, key, text, options) {
  const opts = options || {};
  const body = makeNode({}, { innerText: text, tag: 'DIV' });
  const bodySelectors =
    role === 'user'
      ? {
          '[data-user-message-bubble] .whitespace-pre-wrap': body,
          '[data-user-message-bubble]': body
        }
      : {
          '[data-markdown-text-style="assistant-message"]': body,
          '[data-markdown-text-style]': body,
          '.markdown.prose': body
        };
  const visibleLabel = role === 'user' ? '\u4f60\u8bf4\uff1a' : 'ChatGPT \u8bf4\uff1a';
  return makeNode(
    {
      'data-content-search-unit-key': key,
      'data-message-author-role': role,
      class: 'fake-unit'
    },
    {
      innerText: visibleLabel + text,
      bodySelectors,
      closest: opts.closest || {}
    }
  );
}

const documentStub = {
  querySelectorAll(selector) {
    if (
      selector === '[data-content-search-unit-key]' ||
      selector === '[data-chatgpt-search-unit-key]'
    ) {
      return selector === '[data-content-search-unit-key]' ? state.units : [];
    }
    if (
      selector === '[data-turn-key]' ||
      selector === '[data-content-search-turn-key]'
    ) {
      return state.turns;
    }
    if (selector === '[data-message-author-role="assistant"]') {
      return state.legacyAssistant;
    }
    if (selector === '[data-message-author-role="user"]') {
      return state.legacyUser;
    }
    if (selector === 'article[data-testid^="conversation-turn-"]') {
      return state.legacyTurn;
    }
    // STOP_BUTTON_SELECTORS and every other selector return nothing.
    return [];
  },
  querySelector() {
    return null;
  },
  createElement() {
    return makeNode({});
  },
  body: makeNode({}),
  documentElement: makeNode({})
};

const windowStub = {
  location: { pathname: '/c/' + TARGET_ID },
  getComputedStyle() {
    return { display: 'block', visibility: 'visible', opacity: '1' };
  },
  addEventListener() {},
  removeEventListener() {},
  setTimeout,
  clearTimeout
};

const sandbox = {
  console,
  document: documentStub,
  window: windowStub,
  chrome: {
    runtime: { sendMessage: async () => ({}) },
    storage: { local: { get: async () => ({}), set: async () => {} } }
  },
  setTimeout,
  clearTimeout,
  setInterval,
  clearInterval,
  Date,
  Intl,
  URL,
  URLSearchParams,
  fetch: async () => {
    throw new Error('fixture test must not fetch');
  }
};
vm.createContext(sandbox);
vm.runInContext(source, sandbox, { filename: 'content.js (fixture test)' });

function readTarget() {
  return sandbox.getPageConversationId();
}

assert.strictEqual(readTarget(), TARGET_ID, 'target conversation id');

// Baseline: old user + old assistant already visible in the thread.
const oldUser = makeUnit('user', TARGET_ID + ':0:user', 'old question');
const oldAssistant = makeUnit(
  'assistant',
  TARGET_ID + ':1:assistant',
  'old answer'
);
const oldTurn = makeNode({ 'data-turn-key': 'turn-0' });
const finalMarker = makeNode({ 'data-final-response': 'true' });
const turnStateBox = makeNode({ 'data-talvt-turn-state': 'complete' });
const newTurn = makeNode(
  { 'data-turn-key': 'turn-1' },
  {
    queryMap: { '[data-talvt-turn-state]': turnStateBox }
  }
);

state.units = [oldUser, oldAssistant];
state.turns = [oldTurn];

const prompt = '\u8bf7\u53ea\u56de\u590d\uff1abridge ok';
const composer = makeNode({ 'data-composer-markdown': '' }, { innerText: prompt });

const baseline = sandbox.capturePageBaseline(composer, prompt);
assert.strictEqual(baseline.messageMode, 'new-search-unit');
assert.strictEqual(baseline.userCount, 1, 'one old user unit');
assert.strictEqual(baseline.assistantCount, 1, 'one old assistant unit');
assert.strictEqual(baseline.lastUserKey, TARGET_ID + ':0:user');
assert.strictEqual(baseline.lastAssistantKey, TARGET_ID + ':1:assistant');
assert.strictEqual(baseline.promptText, prompt);
assert.strictEqual(baseline.normalizedPrompt, prompt);
assert.strictEqual(baseline.composerTextLength, prompt.length);

// Before send: composer still holds the prompt -> NOT confirmed.
let evidence = sandbox.getSendEvidence(composer, baseline);
assert.strictEqual(evidence.messageMode, 'new-search-unit');
assert.strictEqual(evidence.composerCleared, false);
assert.strictEqual(evidence.newUserTurn, false);
assert.strictEqual(evidence.confirmed, false);

// A send that clears the composer without any new user/assistant signal must
// still NOT be confirmed.
composer.innerText = '';
evidence = sandbox.getSendEvidence(composer, baseline);
assert.strictEqual(evidence.composerCleared, true);
assert.strictEqual(evidence.confirmed, false);

// Real send: composer cleared + a new user unit appears.
composer.innerText = prompt;
const newUser = makeUnit(
  'user',
  TARGET_ID + ':2:user',
  prompt
);
state.units = [oldUser, oldAssistant, newUser];
state.turns = [oldTurn, newTurn];
composer.innerText = '';
evidence = sandbox.getSendEvidence(composer, baseline);
assert.strictEqual(evidence.composerCleared, true);
assert.strictEqual(evidence.newUserKey, true);
assert.strictEqual(evidence.newUserTurn, true);
assert.strictEqual(evidence.lastUserMatchesPrompt, true);
assert.strictEqual(evidence.confirmed, true, 'send confirmed on new user unit');

// New user visible, assistant not yet streamed into the thread.
let context = sandbox.newReplyContext(baseline);
assert.strictEqual(context.userIsNew, true);
assert.strictEqual(context.after.length, 0, 'no assistant after new user yet');

// Assistant reply appears; role label must NOT leak into extracted text.
const newAssistant = makeUnit(
  'assistant',
  TARGET_ID + ':3:assistant',
  'bridge ok',
  {
    closest: {
      '[data-turn-key], [data-content-search-turn-key]': newTurn,
      '[data-final-response]': finalMarker
    }
  }
);
// Simulate the new layout's final-response ancestor through closest().
newAssistant._closest['[data-final-response]'] = finalMarker;
state.units = [oldUser, oldAssistant, newUser, newAssistant];
context = sandbox.newReplyContext(baseline);
assert.strictEqual(context.userIsNew, true);
assert.strictEqual(context.after.length, 1);
assert.strictEqual(context.after[0].text, 'bridge ok');
assert.strictEqual(context.after[0].text.includes('ChatGPT'), false);
assert.strictEqual(context.after[0].text.includes('\u8bf4\uff1a'), false);

assert.strictEqual(
  sandbox.isAssistantReplyFinal(context.after[0]),
  true,
  'final marker on an ANCESTOR is recognized'
);
assert.strictEqual(
  sandbox.isAssistantReplyGenerating(context.after[0]),
  false,
  'complete turn is not generating'
);

// An incomplete turn must be treated as generating and not final.
const incompleteStateBox = makeNode({ 'data-talvt-turn-state': 'streaming' });
const incompleteTurn = makeNode(
  { 'data-turn-key': 'turn-2' },
  { queryMap: { '[data-talvt-turn-state]': incompleteStateBox } }
);
const streamingAssistant = makeUnit(
  'assistant',
  TARGET_ID + ':5:assistant',
  'partial',
  {
    closest: { '[data-turn-key], [data-content-search-turn-key]': incompleteTurn }
  }
);
state.units = [oldUser, oldAssistant, newUser, streamingAssistant];
const streamingUnit = sandbox
  .getNewMessageUnits()
  .find((unit) => unit.key === TARGET_ID + ':5:assistant');
assert.ok(streamingUnit, 'streaming unit parsed by new reader');
assert.strictEqual(sandbox.isAssistantReplyFinal(streamingUnit), false);
assert.strictEqual(sandbox.isAssistantReplyGenerating(streamingUnit), true);

// The summary must not expose message text, only counts/lengths/keys.
state.units = [oldUser, oldAssistant, newUser, newAssistant];
const summary = sandbox.messageReaderSummary();
assert.strictEqual(summary.mode, 'new-search-unit');
assert.strictEqual(summary.newMessageUnitCount, 4);
assert.strictEqual(summary.userCount, 2);
assert.strictEqual(summary.assistantCount, 2);
assert.strictEqual(summary.lastUserKey, TARGET_ID + ':2:user');
assert.strictEqual(summary.lastAssistantKey, TARGET_ID + ':3:assistant');
assert.strictEqual('lastAssistantText' in summary, false);
assert.strictEqual('text' in summary, false);

// The new reader must report zero legacy selectors and still parse messages.
assert.strictEqual(sandbox.getAssistantNodes().length, 2);
assert.strictEqual(sandbox.getUserNodes().length, 2);
assert.strictEqual(sandbox.getConversationTurnNodes().length, 2);

console.log('PASS reader_fixture_test: new unit role/text extraction, label exclusion,');
console.log('     ancestor final-marker detection, generating state, send confirmation,');
console.log('     reply context, and non-leaking diagnostics (no browser, no relay).');
