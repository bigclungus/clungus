import assert from "node:assert/strict";
import test from "node:test";
import { godPrompt, hasGodPrefix, stripGodPrefix } from "../../../dist/packages/workflows/src/god-route.js";

test("detect and strip the [god] Discord message prefix", () => {
  for (const text of ["[god] hello", "[GOD] hello", "  [god]hello", "[god]"])
    assert.equal(hasGodPrefix(text), true);
  for (const text of ["hello [god]", "god", "[] god", ""])
    assert.equal(hasGodPrefix(text), false);
  assert.equal(stripGodPrefix("[god] hello"), "hello");
  assert.equal(stripGodPrefix("[GOD]\nkeep going"), "keep going");
  assert.equal(stripGodPrefix("  [god]  a b "), "a b ");
  assert.equal(stripGodPrefix("plain message"), "plain message");
});

test("a [god] turn prompt is only the bare user message with no tools", () => {
  const prompt = godPrompt(stripGodPrefix("[god] what is hentai"));
  assert.deepEqual(prompt.messages, [{ role: "user", content: "what is hentai" }]);
  assert.deepEqual(prompt.tools, []);
  assert.equal(prompt.messages.length, 1);
  assert.equal(prompt.messages.some(message => message.role === "system"), false);
});
