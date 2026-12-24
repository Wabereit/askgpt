import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import { randomUUID } from "node:crypto";
const source = fs.readFileSync(new URL("./extension/content.js", import.meta.url), "utf8");
const handlers = {}, sent = [];
let draft = "", ok = false, listed = false;
const editor = { contains: e => e === editor, isConnected: true };
const button = { closest: () => button };
vm.runInNewContext(source.slice(source.indexOf("let dshPending"), source.indexOf("let pollLoopStarted")), {
  window: { location: { pathname: "/g/project/c/test_123" }, addEventListener: (type, fn) => handlers[type] = fn },
  showDshList: value => listed = value, crypto: { randomUUID }, findComposer: () => editor, getComposerText: () => draft,
  clearComposer: () => draft = "", findSendButton: () => button, setStatus() {},
  relayFetch: async (path, method, body) => {
    if (path === "/tolist") return { data: { ok: true, list: "test" } };
    assert.equal(path, "/todsh");
    assert.equal(method, "POST");
    sent.push(body);
    return { ok, data: { ok } };
  }
});
function key(extra = {}) {
  return handlers.keydown({ isTrusted:true, key:"Enter", type:"keydown", target: editor,
    preventDefault(){}, stopImmediatePropagation(){}, ...extra });
}
for (draft of ["todsh", "todshX", "mention todsh"]) await key();
draft = "ToDSH: first\nsecond";
for (const e of [{isTrusted:false}, {shiftKey:true}, {isComposing:true}]) await key(e);
assert.equal(sent.length, 0);
await Promise.all([key(), key()]);
assert.equal(sent.length, 1);
assert.equal(sent[0].text, "[ChatGPT] https://chatgpt.com/c/test_123\nfirst\nsecond");
assert.ok(draft);
ok = true;
await key({type:"click", target:button});
assert.equal(sent[0].id, sent[1].id);
assert.equal(draft, "");
draft = "todsh again";
const pending = key();
draft = "changed";
await pending;
assert.equal(draft, "changed");
draft = "tolist";
await key();
assert.equal(listed, "test");
assert.equal(draft, "");
assert.equal(sent.length, 3);
console.log("PASS todsh and tolist");
