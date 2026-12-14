import assert from "node:assert/strict";
import test from "node:test";
import { hasGodPrefix, stripGodPrefix } from "../../../dist/packages/workflows/src/god-route.js";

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
