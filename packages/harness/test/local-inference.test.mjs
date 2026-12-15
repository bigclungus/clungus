import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import { createLocalInference } from "../../../dist/packages/harness/src/index.js";
import { InferenceConfigError } from "../../../dist/packages/harness/src/backends.js";
import { InferenceCapacityError } from "../../../dist/packages/harness/src/provider-limits.js";

const local = { url: "http://127.0.0.1:18082/v1", model: "Qwen4-35B-A3B", context: 1024 };

test("local admission is independent of live routing, credentials and caller mutations", async t => {
  const previous = process.env.CLUNGUS_INFERENCE_CONFIG;
  process.env.CLUNGUS_INFERENCE_CONFIG = "/nonexistent/local-inference/pools.json";
  t.after(() => {
    if (previous === undefined) delete process.env.CLUNGUS_INFERENCE_CONFIG;
    else process.env.CLUNGUS_INFERENCE_CONFIG = previous;
  });
  const options = { ...local, url: local.url + "/" };
  const worker = createLocalInference(options);
  options.url = "https://hosted.invalid";
  const signal = AbortSignal.timeout(5000);
  const output = { text: "move east", input: 120 };
  const result = await worker.run(signal, async (config, admitted) => {
    assert.equal(admitted, signal);
    assert.deepEqual(config, { ...local, portable: false });
    config.model = "other";
    return output;
  });
  assert.equal(result, output);
  assert.equal(await worker.run(signal, async config => config.model), local.model);
});

test("local admission validates endpoint, slot count, context and model before scheduling", () => {
  for (const url of ["https://localhost.example/v1", "http://localhost@hosted.invalid", "http://user@localhost",
    "file:///v1", "http://127.0.0.1/v1?key=abc", "http://[::1]/v1#key", "invalid"]) {
    assert.throws(() => createLocalInference({ ...local, url }), InferenceConfigError);
  }
  for (const override of [{ slots: 0 }, { slots: 1.1 }, { model: " " }, { context: NaN },
    { context: undefined }, { context: -1 }, { apiKeyEnv: "OPENAI_API_KEY" }]) {
    assert.throws(() => createLocalInference({ ...local, ...override }), InferenceConfigError);
  }
  for (const url of ["https://localhost/v1", "http://[::1]:8080/v1"]) {
    assert.doesNotThrow(() => createLocalInference({ ...local, url }));
  }
});

test("local jobs keep a single slot until cancellation settles and skip aborted queued jobs", async () => {
  const worker = createLocalInference(local);
  const active = new AbortController();
  const queued = new AbortController();
  const release = Promise.withResolvers();
  const started = [];
  const first = worker.run(active.signal, async () => { started.push(1); await release.promise; });
  const second = worker.run(queued.signal, async () => { started.push(2); });
  const third = worker.run(AbortSignal.timeout(5000), async () => { started.push(3); return 3; });
  await tick();
  active.abort(new Error("active cancelled"));
  queued.abort(new Error("queue cancelled"));
  await assert.rejects(second, /queue cancelled/);
  assert.deepEqual(started, [1]);
  release.resolve();
  await assert.rejects(first, /active cancelled/);
  assert.equal(await third, 3);
  assert.deepEqual(started, [1, 3]);
});

test("all dedicated slots admit jobs and share the native capacity cooldown", async () => {
  const worker = createLocalInference({ ...local, slots: 2 });
  const signal = AbortSignal.timeout(5000);
  const gate = Promise.withResolvers();
  const started = [];
  const jobs = [1, 2, 3].map(n => worker.run(signal, async () => {
    started.push(n);
    await gate.promise;
    return n;
  }));
  await tick();
  assert.deepEqual(started, [1, 2]);
  gate.resolve();
  assert.deepEqual(await Promise.all(jobs), [1, 2, 3]);
  await assert.rejects(worker.run(signal, async () => { throw new InferenceCapacityError(5000); }), InferenceCapacityError);
  await assert.rejects(worker.run(signal, async () => assert.fail("unexpected fallback")), InferenceCapacityError);
});
