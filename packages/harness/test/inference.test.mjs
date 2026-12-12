import assert from "node:assert/strict";
import { mkdtempSync, renameSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import { createInferenceScheduler, MaintenanceDeferred } from "../../../dist/packages/harness/src/inference.js";
import { inferOnBackend, ModelOutputError } from "../../../dist/packages/harness/src/index.js";

function configure(t) {
  const directory = mkdtempSync(join(tmpdir(), "clungus-inference-"));
  const path = join(directory, "pool.json");
  const old = process.env.CLUNGUS_INFERENCE_CONFIG;
  process.env.CLUNGUS_INFERENCE_CONFIG = path;
  t.after(() => {
    if (old === undefined) delete process.env.CLUNGUS_INFERENCE_CONFIG;
    else process.env.CLUNGUS_INFERENCE_CONFIG = old;
    unlinkSync(path);
    rmdirSync(directory);
  });
  return (endpoints, chat, job = chat) => {
    writeFileSync(path + ".next", JSON.stringify({ endpoints, pools: { chat, job } }));
    renameSync(path + ".next", path);
  };
}

const fixtures = {
  a: { provider: "openai-compatible", baseUrl: "http://a.invalid/v1", model: "a", slots: 2 },
  b: { provider: "openai-compatible", baseUrl: "http://b.invalid/v1", model: "b", slots: 2 },
  oai: { provider: "openai", model: "gpt-5-mini", slots: 3, apiKeyEnv: "CLUNGUS_TEST_INFERENCE_KEY" },
  router: { provider: "openrouter", model: "openai/gpt-5-mini", slots: 1, apiKeyEnv: "CLUNGUS_TEST_INFERENCE_KEY" },
};

test("chat reclaims an occupied single slot from compaction", async t => {
  const configurePools = configure(t);
  configurePools({ a: { ...fixtures.a, slots: 1 } }, ["a"]);
  const run = createInferenceScheduler();
  const signal = AbortSignal.timeout(5000);
  const started = Promise.withResolvers();
  const maintenance = run("maintenance", signal, (_backend, executionSignal) => {
    started.resolve();
    return new Promise((_, reject) => executionSignal.addEventListener("abort", () => reject(executionSignal.reason), { once: true }));
  });
  await started.promise;
  const chat = run("chat", signal, async () => "reply");
  await assert.rejects(maintenance, MaintenanceDeferred);
  assert.equal(await chat, "reply");
  assert.equal(await run("maintenance", signal, async () => "resumed"), "resumed");
});

test("shared capacity, reservation, cancellation and replacement while queued", async t => {
  const write = configure(t);
  write(fixtures, ["a", "b"]);
  const run = createInferenceScheduler();
  const signal = AbortSignal.timeout(5000);
  const gate = Promise.withResolvers();
  const started = [];
  const pause = backend => { started.push(backend.id); return gate.promise; };
  const held = [run("job", signal, pause), run("job", signal, pause), run("job", signal, pause)];
  const queued = run("job", signal, backend => backend.model.id);
  held.push(run("chat", signal, pause));
  await tick();
  assert.deepEqual(started.sort(), ["a", "a", "b", "b"]);
  const cancelling = new AbortController();
  const cancelled = run("chat", cancelling.signal, () => assert.fail("cancelled work ran"));
  cancelling.abort(new Error("cancelled"));
  await assert.rejects(cancelled, /cancelled/);

  // Renaming or reducing an in-use host cannot manufacture capacity.
  write({ alias: { ...fixtures.a, model: "new-alias", slots: 1 } }, ["alias"]);
  let aliasEntered = false;
  const waiting = run("chat", signal, backend => { aliasEntered = true; return backend.id; });
  await tick();
  assert.equal(aliasEntered, false);
  // A new host can take queued turns before the previous calls release their slots.
  write(fixtures, ["oai"], ["router"]);
  assert.equal(await queued, "openai/gpt-5-mini");
  assert.equal(await waiting, "oai");
  gate.resolve();
  await Promise.all(held);
  write(fixtures, [], ["a"]);
  await assert.rejects(run("chat", signal, () => assert.fail("unexpected inference")), /empty/);
  writeFileSync(process.env.CLUNGUS_INFERENCE_CONFIG, "{");
  await assert.rejects(run("job", signal, () => assert.fail("stale pool used")), /valid JSON/);
});

const tools = [{ name: "read_label", description: "Read a label", parameters: { type: "object", properties: {} } }];
function sse(events) {
  return new Response(events.map(event => "data: " + JSON.stringify(event) + "\n\n").join(""),
    { headers: { "content-type": "text/event-stream" } });
}
function completion(delta, finish) {
  return sse([{ choices: [{ index: 0, delta, finish_reason: finish }] }]);
}

test("an in-flight Responses tool turn can continue on OpenRouter and a private endpoint", async t => {
  const write = configure(t);
  write(fixtures, ["oai"]);
  const run = createInferenceScheduler();
  const signal = AbortSignal.timeout(10000);
  const oldKey = process.env.CLUNGUS_TEST_INFERENCE_KEY;
  process.env.CLUNGUS_TEST_INFERENCE_KEY = "synthetic-test-key";
  t.after(() => {
    if (oldKey === undefined) delete process.env.CLUNGUS_TEST_INFERENCE_KEY;
    else process.env.CLUNGUS_TEST_INFERENCE_KEY = oldKey;
  });
  const started = Promise.withResolvers();
  const finish = Promise.withResolvers();
  const requests = [];
  // Intercept the SDK transport. The test makes zero network requests.
  t.mock.method(globalThis, "fetch", async (url, options) => {
    const path = String(url);
    const body = JSON.parse(options.body);
    assert.equal(options.redirect, "error");
    const credential = new Headers(options.headers).get("authorization");
    assert.equal(credential, path.startsWith("http://a.invalid/") ? "Bearer local" : "Bearer synthetic-test-key");
    requests.push({ path, body });
    if (path === "https://api.openai.com/v1/responses") {
      started.resolve();
      await finish.promise;
      const item = { type: "function_call", call_id: "request_1", id: "fc_item_1", name: "read_label", arguments: "{}" };
      return sse([
        { type: "response.output_item.added", output_index: 0, item: { ...item, arguments: "" } },
        { type: "response.output_item.done", output_index: 0, item },
        { type: "response.completed", response: { status: "completed", usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } },
      ]);
    }
    if (path === "https://openrouter.ai/api/v1/chat/completions") return completion({ content: "label received" }, "stop");
    assert.equal(path, "http://a.invalid/v1/chat/completions");
    return completion({ tool_calls: [{ index: 0, id: "bad", type: "function",
      function: { name: "unknown", arguments: "{}" } }] }, "tool_calls");
  });
  const messages = [{ role: "user", content: "Read the label" }];
  const turn = () => run("chat", signal, backend => inferOnBackend(backend, { messages, tools }, signal));
  const first = turn();
  await started.promise;
  write(fixtures, ["router"]);
  finish.resolve();
  const answer = await first;
  assert.deepEqual(answer.route, { endpoint: "oai", provider: "openai", model: "gpt-5-mini", api: "openai-responses" });
  const [call] = answer.calls;
  messages.push({ role: "model", assistant: answer.assistant }, { role: "tool", id: call.id, name: call.name, content: "maple" });
  const next = await turn();
  assert.equal(next.route.endpoint, "router");
  assert.equal(next.text, "label received");
  const replay = requests[1].body.messages;
  const replayedCall = replay.find(message => message.tool_calls)?.tool_calls[0];
  const result = replay.find(message => message.role === "tool");
  assert.equal(replayedCall.function.name, "read_label");
  assert.equal(replayedCall.id, result.tool_call_id);
  assert.equal(result.content, "maple");
  write(fixtures, ["a"]);
  await assert.rejects(turn(), ModelOutputError);
  delete process.env.CLUNGUS_TEST_INFERENCE_KEY;
  write(fixtures, ["oai"]);
  await assert.rejects(turn(), /Missing CLUNGUS_TEST_INFERENCE_KEY/);
  assert.equal(requests.length, 3);
});
