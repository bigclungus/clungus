import assert from "node:assert/strict";
import { mkdtempSync, renameSync, rmSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import { createInferenceScheduler, MaintenanceDeferred } from "../../../dist/packages/harness/src/inference.js";
import { InferenceCapacityError, InferenceQuotaError } from "../../../dist/packages/harness/src/provider-limits.js";
import { createServer } from "node:http";
import { once } from "node:events";
import { setTimeout as sleep } from "node:timers/promises";
import { inferOnBackend, modelStep, ModelOutputError } from "../../../dist/packages/harness/src/index.js";
import { godPrompt } from "../../../dist/packages/workflows/src/god-route.js";

function configure(t) {
  const directory = mkdtempSync(join(tmpdir(), "clungus-inference-"));
  const path = join(directory, "pool.json");
  const old = process.env.CLUNGUS_INFERENCE_CONFIG;
  process.env.CLUNGUS_INFERENCE_CONFIG = path;
  t.after(() => {
    if (old === undefined) delete process.env.CLUNGUS_INFERENCE_CONFIG;
    else process.env.CLUNGUS_INFERENCE_CONFIG = old;
    unlinkSync(path);
    rmSync(path + ".relay-pools.json", {force:true});
    rmSync(path + ".chat-model", {force:true});
    rmSync(path + ".job-model", {force:true});
    rmSync(path + ".vision-model", {force:true});
    rmSync(path + ".model-limits.json", {force:true});
    rmdirSync(directory);
  });
  return (endpoints, chat, job = chat, vision, relayPools) => {
    writeFileSync(path + ".next", JSON.stringify({ endpoints, pools: { chat, job, vision } }));
    renameSync(path + ".next", path);
    if (relayPools) writeFileSync(path + ".relay-pools.json",JSON.stringify(relayPools));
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

test("single-tool classifiers can use a Chat Completions route without forced-tool support", async t => {
  configure(t)({relay:fixtures.a}, ["relay"], ["relay"], undefined, {relay:"chat"});
  const requested = [];
  t.mock.method(globalThis, "fetch", async (_url, init) => {
    const payload = JSON.parse(init.body);
    requested.push(payload.tool_choice);
    assert.ok(payload.messages.some(message=>message.role==="system" && message.content.includes(tools[0].name)));
    if (requested.length === 3 || payload.tool_choice !== "auto")
      return new Response("Provider rejected this classifier", {status:404});
    return completion({tool_calls:[{index:0,id:"call_fixture",type:"function",function:{name:tools[0].name,arguments:"{}"}}]},"tool_calls");
  });
  const run = createInferenceScheduler();
  const signal = AbortSignal.timeout(5000);
  const classify = purpose => run("chat", signal, (backend, admitted) => inferOnBackend(backend,
    {purpose, messages:[{role:"user",content:"Read the fixture label"}], tools}, admitted));
  for (const purpose of ["terminal_status", "background_requests"]) {
    const result = await classify(purpose);
    assert.equal(result.calls[0]?.name, tools[0].name);
  }
  await assert.rejects(classify("terminal_status"), ModelOutputError);
  assert.deepEqual(requested, ["auto", "auto", "auto"]);
});

test("named RelayPool selection follows voice model updates and leaves independent vision routing intact", async t => {
  const write = configure(t), run = createInferenceScheduler(), signal = AbortSignal.timeout(5000);
  const routed = [];
  t.mock.method(globalThis,"fetch",async (url,init) => {
    routed.push([new URL(url).host,JSON.parse(init.body).model]);
    return completion({content:"ok"},"stop");
  });
  const decide = images => run("chat",signal,b => inferOnBackend(b,{messages:[{role:"user",content:"hello"}],tools:[]},signal),images);
  const setVoice = model => write({voice:{...fixtures.a,model},vision:{...fixtures.b,images:true}},
    ["voice"],["voice"],["vision"],{voice:"fast-chat"});
  setVoice("voice-v5");
  const first = await decide(false);
  assert.equal(first.route.model,"voice-v5");
  assert.equal(first.route.relayPool,"fast-chat");
  await decide(true);
  setVoice("voice-v6");
  assert.equal((await decide(false)).route.model,"voice-v6");
  setVoice("auto");
  await decide(false);
  assert.deepEqual(routed,[["a.invalid","pool:fast-chat:voice-v5"],["b.invalid","b"],
    ["a.invalid","pool:fast-chat:voice-v6"],["a.invalid","fast-chat"]]);
  writeFileSync(process.env.CLUNGUS_INFERENCE_CONFIG + ".relay-pools.json","{}");
  await decide(false);
  assert.deepEqual(routed.at(-1),["a.invalid","auto"]);
});

test("an explicit live model switch keeps the local maintenance and image routes", async t => {
  const write = configure(t), run = createInferenceScheduler(), signal = AbortSignal.timeout(5000);
  const path = process.env.CLUNGUS_INFERENCE_CONFIG;
  write({ relay: fixtures.a, image: { ...fixtures.b, images: true } }, ["relay"], ["relay"], ["image"], { relay: "local" });
  const selection = "deepseek/deepseek-v4-flash-0731";
  const routed = [];
  t.mock.method(globalThis, "fetch", async (_url, init) => {
    routed.push(JSON.parse(init.body).model);
    return completion({ content: "ok" }, "stop");
  });
  const decide = (kind, images = false) => run(kind, signal, (backend, admitted) =>
    inferOnBackend(backend, { messages: [{ role: "user", content: "hello" }], tools: [] }, admitted), images);
  await decide("job");
  await assert.rejects(run("chat", signal, () => { throw new InferenceCapacityError(500, "rate_limit"); }), InferenceCapacityError);
  writeFileSync(path + ".job-model", selection + "\n");
  assert.equal((await decide("job")).route.model, selection);
  await decide("chat", true);
  await sleep(550);
  await decide("maintenance");
  writeFileSync(path + ".chat-model", selection);
  await decide("chat");
  rmSync(path + ".chat-model");
  rmSync(path + ".job-model");
  await decide("chat");
  assert.deepEqual(routed, ["pool:local:a", `pool:auto:${selection}`, "b", "pool:local:a", `pool:auto:${selection}`, "pool:local:a"]);
});

test("a configured-route chat turn keeps the Clungus RelayPool voice instead of the selected model", async t => {
  configure(t)({voice:{...fixtures.a,model:"clungus-a3b-v5"}}, ["voice"], ["voice"], undefined, {voice:"clungus-chat"});
  const path = process.env.CLUNGUS_INFERENCE_CONFIG;
  writeFileSync(path + ".chat-model", "deepseek/deepseek-v4.1-flash-1214\n");
  const routed = [];
  t.mock.method(globalThis, "fetch", async (_url, init) => {
    routed.push(JSON.parse(init.body).model);
    return completion({content:"ok"}, "stop");
  });
  const turn = configuredRoute => modelStep({messages:[{role:"user",content:"hello"}], tools:[],
    ...(configuredRoute && {configuredRoute:true})});
  const configured = await turn(true);
  assert.equal(configured.route.model, "clungus-a3b-v5");
  assert.equal(configured.route.relayPool, "clungus-chat");
  const selected = await turn(false);
  assert.equal(selected.route.model, "deepseek/deepseek-v4.1-flash-1214");
  assert.deepEqual(routed, ["pool:clungus-chat:clungus-a3b-v5", "pool:auto:deepseek/deepseek-v4.1-flash-1214"]);
});

test("a [god] turn sends only the bare user message, with no system prompt, history or tools", async t => {
  configure(t)({voice:{...fixtures.a,model:"clungus-a3b-v5"}}, ["voice"], ["voice"], undefined, {voice:"clungus-chat"});
  const path = process.env.CLUNGUS_INFERENCE_CONFIG;
  writeFileSync(path + ".chat-model", "deepseek/deepseek-v4.1-flash-1214\n");
  const sent = [];
  t.mock.method(globalThis, "fetch", async (_url, init) => {
    sent.push(JSON.parse(init.body));
    return completion({content:"hello"}, "stop");
  });
  const god = await modelStep({...godPrompt("what is hentai"), configuredRoute:true});
  assert.equal(god.route.model, "clungus-a3b-v5");
  assert.deepEqual(sent[0].messages, [{role:"user", content:"what is hentai"}]);
  assert.equal(sent[0].tools === undefined || sent[0].tools.length === 0, true);
  const normal = await modelStep({messages:[
    {role:"system", content:"You are Clungus."},
    {role:"user", content:"room history"},
    {role:"user", content:"current events"},
  ], tools:[{name:"stay_silent", description:"Say nothing.", parameters:{type:"object",properties:{},required:[],additionalProperties:false}}]});
  assert.equal(normal.route.model, "deepseek/deepseek-v4.1-flash-1214");
  assert.deepEqual(sent[1].messages.map(message => message.role), ["system","user","user"]);
  assert.deepEqual(sent[1].tools.map(tool => tool.function?.name ?? tool.name), ["stay_silent"]);
});

test("the selected hosted model uses its published limits on the first request", async t => {
  configure(t)(fixtures, ["a"], ["a"], undefined, {a:"local"});
  const path = process.env.CLUNGUS_INFERENCE_CONFIG;
  const model = "deepseek/deepseek-v4.1-flash-1017";
  writeFileSync(path + ".model-limits.json", JSON.stringify({ [model]: {contextWindow:262144,maxTokens:32768} }));
  writeFileSync(path + ".job-model", model);
  const sent = [];
  t.mock.method(globalThis, "fetch", async (_url, init) => {
    sent.push(JSON.parse(init.body));
    return completion({content:"ok"}, "stop");
  });
  const run = createInferenceScheduler();
  const signal = AbortSignal.timeout(5000);
  const turn = kind => run(kind, signal, (backend, admitted) => {
    assert.equal(backend.model.contextWindow, kind === "job" ? 262144 : 32768);
    return inferOnBackend(backend, {kind,messages:[{role:"user",content:"test"}],tools:[]}, admitted);
  });
  await turn("job");
  await turn("chat");
  assert.deepEqual(sent.map(body=>[body.model,body.max_tokens]), [[`pool:auto:${model}`,32768],["pool:local:a",undefined]]);
});

test("queued chat gets each shared slot before a job, including across relay aliases", async t => {
  const write = configure(t);
  const direct = {...fixtures.a, slots:1};
  write({direct}, ["direct"]);
  const run = createInferenceScheduler();
  const signal = AbortSignal.timeout(5000);
  const gate = Promise.withResolvers();
  const held = run("job", signal, () => gate.promise);
  await tick();
  write({direct:{...direct,capacityGroup:"local"}, relay:{...fixtures.b,slots:1,capacityGroup:"local"}},
    ["relay"], ["direct"]);
  const order = [];
  const job = run("job", signal, async () => order.push("job"));
  const chats = Array.from({length:6}, (_,i) => run("chat", signal, async () => order.push(i)));
  await tick();
  assert.deepEqual(order, [], "the in-flight job still owns capacity after regrouping");
  gate.resolve();
  await Promise.all([held, job, ...chats]);
  assert.deepEqual(order, [0,1,2,3,4,5,"job"]);
});

test("chat and jobs leave generation length to the selected backend", async t => {
  const write = configure(t);
  const shared = {...fixtures.a, slots:1, images:true, maxTokens:2048};
  write({shared, remote:fixtures.b}, ["shared"], ["shared","remote"], ["shared"]);
  const run = createInferenceScheduler();
  const signal = AbortSignal.timeout(5000);
  const payloads = [];
  t.mock.method(globalThis, "fetch", async (url, options) => {
    const payload = JSON.parse(options.body);
    for (const key of ["max_tokens","max_output_tokens","max_completion_tokens"]) assert.ok(!(key in payload));
    payloads.push(new URL(url).hostname);
    return completion({content:"ok"}, "stop");
  });
  const turn = (kind, images = false) => run(kind, signal, (backend, admitted) =>
    inferOnBackend(backend, {kind, messages:[{role:"user",content:"fixture"}],tools:[]}, admitted), images);
  await turn("job");
  // Image work can use the single shared slot despite the text-only independent host.
  await turn("job", true);
  await turn("chat");
  write({shared:{...shared,maxTokens:320}}, ["shared"]);
  await turn("job");
  assert.deepEqual(payloads, ["b.invalid","a.invalid","a.invalid","a.invalid"]);
});

test("an occupied chat host leaves an independent job host runnable", async t => {
  configure(t)({shared:{...fixtures.a,slots:1}, remote:fixtures.b}, ["shared"], ["shared","remote"]);
  const run = createInferenceScheduler();
  const signal = AbortSignal.timeout(3000);
  const finish = Promise.withResolvers();
  const held = run("chat", signal, () => finish.promise);
  const next = run("chat", signal, async backend => backend.id);
  assert.equal(await run("job", signal, async backend => backend.id), "remote");
  finish.resolve();
  await held;
  assert.equal(await next, "shared");
});

test("HTTP 429 schedules retry regardless of body; other statuses cannot manufacture capacity", async t => {
  configure(t)(fixtures, ["a"]);
  const run = createInferenceScheduler();
  const endpoint = await run("chat", AbortSignal.timeout(1000), async selected => selected);
  let response;
  t.mock.method(globalThis, "fetch", async () => response);
  const infer = () => inferOnBackend(endpoint, { messages: [{role:"user",content:"fixture"}], tools: [] }, AbortSignal.timeout(3000));
  for (const [body, reason] of [
    ["", "rate_limit"],
    [JSON.stringify({error:{message:"too many requests"}}), "rate_limit"],
    [JSON.stringify({error:{code:"insufficient_quota",message:"No balance"}}), "quota"],
    [JSON.stringify({error:{message:"all available pool members are at capacity; retry shortly"}}), "capacity"],
  ]) {
    response = new Response(body, { status: 429, headers: {"Content-Type":"application/json","Retry-After":"86400"} });
    await assert.rejects(infer(), error => error instanceof InferenceCapacityError && error.reason === reason && error.retryAfterMs === 86400000);
  }
  response = Response.json({error:{message:"insufficient balance"}}, {status:402});
  await assert.rejects(infer(), InferenceQuotaError);
  response = Response.json({error:{message:"429 all available pool members are at capacity; retry shortly"}}, {status:400});
  await assert.rejects(infer(), error => !(error instanceof InferenceCapacityError));
});

test("a missing model checks the same route's model listing", async t => {
  configure(t)(fixtures, ["a"]);
  const endpoint = await createInferenceScheduler()("chat", AbortSignal.timeout(1000), async selected => selected);
  const paths = [];
  t.mock.method(globalThis,"fetch", async url => {
    const path = new URL(url).pathname;
    paths.push(path);
    return path.endsWith("/models") ? Response.json({data:[]}) :
      Response.json({error:{message:"model 'fixture' not found"}},{status:400});
  });
  await assert.rejects(inferOnBackend(endpoint,{messages:[{role:"user",content:"fixture"}],tools:[]},AbortSignal.timeout(5000)),
    /model absent from listing/);
  assert.ok(paths.at(-1).endsWith("/models"));
});

test("a quota 429 preserves a day-long cooldown and leaves running maintenance alone", async t => {
  configure(t)(fixtures, ["a"]);
  const run = createInferenceScheduler();
  const signal = AbortSignal.timeout(3000);
  const finish = Promise.withResolvers();
  let interrupted = false;
  const background = run("maintenance", signal, async (_endpoint, admitted) => {
    admitted.addEventListener("abort", () => { interrupted = true; }, {once:true});
    return finish.promise;
  });
  const daily = 24 * 60 * 60 * 1000;
  await assert.rejects(run("chat", signal, async () => { throw new InferenceCapacityError(daily, "quota"); }), InferenceCapacityError);
  await assert.rejects(run("chat", signal, () => assert.fail("tried before daily reset")), error =>
    error instanceof InferenceCapacityError && error.reason === "quota" &&
    error.retryAfterMs <= daily && error.retryAfterMs >= daily - 1000);
  assert.equal(interrupted, false);
  finish.resolve("done");
  assert.equal(await background, "done");
});

test("a real 429 releases the slot, reclaims maintenance, honors Retry-After and returns one validated tool call", async t => {
  const writes = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    writes.push({ at: Date.now(), body: JSON.parse(body) });
    if (writes.length === 1) {
      res.writeHead(429, { "X-RelayPool-Reason": "capacity", "Retry-After":"1", "Content-Type":"application/json" });
      res.end(JSON.stringify({error:{message:"all available pool members are at capacity; retry shortly"}}));
      return;
    }
    res.writeHead(200, {"Content-Type":"text/event-stream"});
    const event = {choices:[{index:0,delta:{tool_calls:[{index:0,id:"only-call",type:"function",
      function:{name:"read_label",arguments:"{}"}}]},finish_reason:"tool_calls"}]};
    res.end("data: " + JSON.stringify(event) + "\n\n");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  configure(t)({relay:{...fixtures.a, baseUrl:`http://127.0.0.1:${server.address().port}/v1`, slots:2}}, ["relay"]);
  const run = createInferenceScheduler();
  const signal = AbortSignal.timeout(6000);
  const started = Promise.withResolvers();
  const background = run("maintenance", signal, async (_endpoint, admitted) => {
    started.resolve();
    await new Promise((_,reject) => admitted.addEventListener("abort", () => reject(admitted.reason), {once:true}));
  });
  const yielded = assert.rejects(background, /Foreground inference needs capacity/);
  await started.promise;
  const input = {messages:[{role:"user",content:"Read a label"}], tools};
  const submit = () => run("chat", signal, (endpoint, admitted) => inferOnBackend(endpoint, input, admitted));
  let retryAfterMs;
  await assert.rejects(submit(), error => {
    retryAfterMs = error.retryAfterMs;
    return error instanceof InferenceCapacityError && error.reason === "capacity" && retryAfterMs === 1000;
  });
  await yielded;
  await assert.rejects(run("maintenance", signal, () => assert.fail("maintenance reclaimed slot")), /regain capacity/);
  // Another foreground caller can return to Temporal immediately while the host cools.
  await assert.rejects(submit(), InferenceCapacityError);
  assert.equal(writes.length, 1);
  let turn;
  while (!turn) {
    await sleep(retryAfterMs,undefined,{signal});
    try { turn = await submit(); }
    catch (error) {
      // Timers and the wall clock on a VM can differ by a few milliseconds.
      // The real room workflow waits again on the reported remaining cooldown.
      if (!(error instanceof InferenceCapacityError)) throw error;
      assert.equal(writes.length,1);
      retryAfterMs = error.retryAfterMs;
    }
  }
  assert.deepEqual(turn.calls, [{id:"only-call",name:"read_label",args:{}}]);
  assert.equal(writes.length, 2);
  assert.ok(writes[1].at - writes[0].at >= 1000);
  assert.deepEqual(writes[1].body, writes[0].body);
  assert.equal(await run("maintenance", signal, async () => "available"), "available");
});
function sse(events) {
  return new Response(events.map(event => "data: " + JSON.stringify(event) + "\n\n").join(""),
    { headers: { "content-type": "text/event-stream" } });
}
function completion(delta, finish) {
  return sse([{ choices: [{ index: 0, delta, finish_reason: finish }] }]);
}

test("RelayPool truncation below the reserved output retries the decision once", async t => {
  configure(t)(fixtures, ["a"], ["a"], undefined, {a:"auto"});
  const sent = [];
  t.mock.method(globalThis, "fetch", async (_url, init) => {
    sent.push(JSON.parse(init.body));
    if (sent.length === 1) return sse([{
      choices: [{ index: 0, delta: {content:"partial output"}, finish_reason:"length" }],
      usage: {prompt_tokens:10,completion_tokens:1024,total_tokens:1034},
    }]);
    return completion({tool_calls:[{index:0,id:"call_fixture",type:"function",function:{name:tools[0].name,arguments:"{}"}}]},"tool_calls");
  });
  const signal = AbortSignal.timeout(5000);
  const timings = [];
  const result = await createInferenceScheduler()("job", signal, (backend, admitted) => inferOnBackend(backend,
    {kind:"job",messages:[{role:"user",content:"Read the fixture label"}],tools}, admitted, undefined, timing => timings.push(timing)));
  assert.deepEqual(sent.map(body => body.max_tokens), [undefined, 4096]);
  assert.deepEqual(sent[0].messages, sent[1].messages);
  assert.equal(result.text, "");
  assert.deepEqual(result.calls.map(call=>call.name), [tools[0].name]);
  assert.deepEqual(timings.map(timing=>timing.stopReason), ["length","toolUse"]);
});

test("written tool calls get one fresh decision with the same available actions", async t => {
  configure(t)(fixtures, ["a"]);
  const signal = AbortSignal.timeout(5000);
  const backend = await createInferenceScheduler()("chat", signal, async selected => selected);
  const markup = "<tool_call>\n<function=start_job>\n<parameter=objective>\nredesign\n</parameter>\n</function>\n</tool_call>";
  const reply = {name:"reply_to_message",description:"Reply",parameters:{type:"object",properties:{text:{type:"string"}}}};
  const native = (name, args) => ({tool_calls:[{index:0,id:"call-1",type:"function",function:{name,arguments:JSON.stringify(args)}}]});
  let responses;
  const requests = [];
  t.mock.method(globalThis, "fetch", async (_url, options) => {
    requests.push(JSON.parse(options.body));
    assert.ok(responses.length, "unexpected retry");
    const delta = responses.shift();
    return completion(delta,delta.tool_calls ? "tool_calls" : "stop");
  });
  const infer = tools => inferOnBackend(backend,{messages:[{role:"user",content:"Try the redesign again"}],tools},signal);
  responses = [{content:markup}, {content:"The redesign hasn't started."}];
  assert.equal((await infer([])).text,"The redesign hasn't started.");
  assert.equal(requests.length,2);
  assert.deepEqual(requests[0].tools,requests[1].tools);
  assert.match(JSON.stringify(requests[1].messages),/existing tool receipts/);
  for (const bad of [native(reply.name,{text:markup}), {...native("read_label",{}),content:"One moment.\n"+markup}]) {
    responses = [bad,native("read_label",{})];
    const step = await infer([...tools,reply]);
    assert.equal(step.calls.length,1);
    assert.equal(step.calls[0].name,"read_label");
    assert.equal(step.text,"");
  }
  responses = [{content:markup},{content:markup}];
  await assert.rejects(infer([]),ModelOutputError);
  const invalid = native(reply.name,{text:{malformed:true}}).tool_calls[0];
  const sibling = {...native("read_label",{}).tool_calls[0],index:1,id:"call-2"};
  responses = [{tool_calls:[invalid,sibling]},native(reply.name,{text:"Corrected response"})];
  const repaired = await infer([...tools,reply]);
  assert.deepEqual(repaired.calls.map(c=>[c.name,c.args]),[[reply.name,{text:"Corrected response"}]]);
  const receipts = requests.at(-1).messages.filter(m=>m.role==="tool");
  assert.deepEqual(receipts.map(m=>m.tool_call_id),["call-1","call-2"]);
  assert.match(receipts[0].content,/text:.*string/);
  assert.match(receipts[1].content,/No actions in this batch ran/);
  const example = "Wire format example:\n```xml\n"+markup+"\n```";
  responses = [{content:example}];
  assert.equal((await infer([])).text,example);
});

test("image tool results follow the live vision selection without blocking normal chat", async t => {
  configure(t)({ ...fixtures, b: { ...fixtures.b, images: true, slots: 1 } }, ["a"], ["a"], ["b"], {a:"local"});
  const run = createInferenceScheduler();
  const signal = AbortSignal.timeout(5000);
  const loaded = Promise.withResolvers();
  const finish = Promise.withResolvers();
  const wire = [];
  t.mock.method(globalThis, "fetch", async (url, options) => {
    const { model, messages } = JSON.parse(options.body);
    wire.push([new URL(url).hostname, model]);
    assert.ok(messages.some(m => m.role === "tool" && m.tool_call_id === "picked"));
    assert.ok(messages.some(m => m.role === "user" && Array.isArray(m.content) &&
      m.content.some(part => part.type === "image_url" && part.image_url.url === "data:image/png;base64,cGl4ZWxz")));
    return completion({ content: "yellow" }, "stop");
  });
  const image = { roomId: "discord:123", seq: 1, attachmentId: "456" };
  const first = run("chat", signal, async () => { loaded.resolve(); return finish.promise; }, true);
  await loaded.promise;
  const inspect = () => run("job", signal, (endpoint, admitted) => inferOnBackend(endpoint, {
    tools,
    messages: [{ role: "user", content: "Inspect an attachment" },
      { role: "model", assistant: { role: "assistant", api: endpoint.model.api, model: endpoint.model.id,
        provider: endpoint.model.provider, content: [{ type: "toolCall", id: "picked", name: "read_label", arguments: {} }] } },
      { role: "tool", id: "picked", name: "read_label", content: "image opened", image }],
  }, admitted, async ref => {
    assert.deepEqual(ref, image);
    return { type: "image", mimeType: "image/png", data: "cGl4ZWxz" };
  }), true);
  const vision = inspect();
  assert.equal(await run("chat", signal, async endpoint => endpoint.id), "a");
  finish.resolve("done");
  await first;
  const inspected = await vision;
  assert.equal(inspected.route.endpoint, "b");
  assert.equal(inspected.text, "yellow");
  const path = process.env.CLUNGUS_INFERENCE_CONFIG + ".vision-model";
  const model = "deepseek/deepseek-v4.1-flash-1017";
  writeFileSync(path, model + "\n");
  assert.equal((await inspect()).route.model, model);
  assert.equal(await run("chat", signal, async endpoint => endpoint.model.id), "a");
  rmSync(path);
  assert.equal((await inspect()).route.endpoint, "b");
  assert.deepEqual(wire, [["b.invalid", "b"], ["a.invalid", `pool:auto:${model}`], ["b.invalid", "b"]]);
});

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
  assert.equal(requests.length, 4);
});
