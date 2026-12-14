import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readLivePools } from '../../../dist/packages/harness/src/backends.js';
import { inferOnBackend } from '../../../dist/packages/harness/src/index.js';
import { createProvider } from '@earendil-works/pi-ai';
import { openAICompletionsApi } from '@earendil-works/pi-ai/api/openai-completions.lazy';
import { automaticRecentRows, assembleRoomPrompt, prepareRoomPrompt, fitRoomPrompt, roomMessagesForInference, estimateTokens } from '../../../dist/packages/workflows/src/room-memory.js';

const model = {
  api: 'openai-completions', provider: 'test', id: 'fixture', name: 'fixture', baseUrl: 'https://fixture.invalid/v1',
  input: ['text'], reasoning: false, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 8192, maxTokens: 2048,
  compat: { maxTokensField: 'max_tokens' },
};
const client = createProvider({
  id: 'test', models: [model], api: openAICompletionsApi(),
  auth: { apiKey: { name: 'test', resolve: async () => ({ auth: {} }) } },
});
const tool = { name: 'read_history', description: 'Read archive', parameters: { type: 'object', properties: {} } };

test('workflow evidence reaches a native 64K route beyond the old 32K ceiling', async t => {
  const wide={...model,contextWindow:65536,maxTokens:4096};
  const provider=createProvider({id:'test',models:[wide],api:openAICompletionsApi(),
    auth:{apiKey:{name:'test',resolve:async()=>({auth:{}})}}});
  const backend={id:'fixture',model:wide,client:provider,provider:'openai-compatible',slots:1,capacityKey:wide.baseUrl};
  const memory={roomId:'job',firstSeq:1,throughSeq:100,recent:[],summaries:[],evidence:[],state:''};
  const evidence=Array.from({length:120},(_,i)=>[{role:'user',content:('Evidence '+i+' from the job workspace. ').repeat(160)}]);
  const draft=prepareRoomPrompt(memory,[],[{role:'user',content:'PINNED_RUNTIME_FAILURE'}],evidence,[tool]);
  t.mock.method(globalThis,'fetch',async (_,init)=>{
    const wire=JSON.parse(init.body);
    const sent=wire.messages.reduce((n,m)=>n+estimateTokens(m.content??''),0);
    assert.ok(sent>32768 && sent<65536,sent);
    assert.ok(wire.messages.some(m=>m.content==='PINNED_RUNTIME_FAILURE'));
    assert.ok(!('max_tokens' in wire));
    return new Response('data: '+JSON.stringify({choices:[{index:0,delta:{content:'ok'},finish_reason:'stop'}]})+'\n\n',
      {headers:{'Content-Type':'text/event-stream'}});
  });
  const traces=[];
  await inferOnBackend(backend,{...draft,kind:'job'},AbortSignal.timeout(10000),undefined,tag=>traces.push(tag));
  assert.equal(traces[0].prompt.window,65536);
});

test('chat and jobs use 75% of the selected upstream context and retain more tool results', async t => {
  const native = {...model, id:'fixture/long-context',contextWindow:32768,maxTokens:4096};
  const backend = {id:'relay',model:native,client,provider:'openai-compatible',slots:1,
    capacityKey:native.baseUrl,relayPool:'auto',contextCatalog:'openrouter'};
  const memory = {roomId:'job',firstSeq:1,throughSeq:1,recent:[],summaries:[],evidence:[],state:''};
  const evidence = Array.from({length:64},(_,i)=>[
    {role:'model',assistant:{role:'assistant',api:native.api,provider:native.provider,model:native.id,timestamp:i,
      content:[{type:'toolCall',id:'call_'+i,name:tool.name,arguments:{}}],stopReason:'toolUse'}},
    {role:'tool',id:'call_'+i,name:tool.name,content:('Evidence '+i+' from the job workspace. ').repeat(230)},
  ]);
  const request = prepareRoomPrompt(memory,[],[{role:'user',content:'Repair the job.'}],evidence,[tool]);
  let catalogRequests=0;
  t.mock.method(globalThis,'fetch',async (url,init)=>{
    const target=new URL(url);
    if (target.hostname==='openrouter.ai') {
      catalogRequests++;
      assert.equal(target.pathname,'/api/v1/models/fixture/long-context/endpoints');
      assert.equal(init.headers,undefined);
      return Response.json({data:{endpoints:[{context_length:1048576},{context_length:1048576}]}});
    }
    const wire=JSON.parse(init.body);
    assert.equal(wire.model,'pool:auto:'+native.id);
    assert.ok(wire.messages.some(message=>message.content==='Repair the job.'));
    return new Response('data: '+JSON.stringify({choices:[{index:0,delta:{content:'ok'},finish_reason:'stop'}]})+'\n\n',
      {headers:{'Content-Type':'text/event-stream'}});
  });
  const probe=async (kind,route=backend)=>{
    const timing=[];
    await inferOnBackend(route,{...request,kind},AbortSignal.timeout(10000),undefined,entry=>timing.push(entry));
    return timing[0].prompt;
  };
  const maintenance=await probe('maintenance');
  assert.equal(maintenance.window,32768);
  assert.equal(catalogRequests,0);
  const job=await probe('job');
  assert.equal(job.upstreamWindow,1048576);
  assert.equal(job.window,786432);
  assert.equal(job.sentToolResults,evidence.length);
  assert.ok(maintenance.sentToolResults<job.sentToolResults);
  const chat=await probe('chat');
  assert.equal(chat.window,786432);
  assert.equal(chat.sentToolResults,evidence.length);
  assert.equal(catalogRequests,1);
  assert.equal((await probe('chat',{...backend,contextCatalog:undefined})).window,32768);
});

test('chat and jobs send supported reasoning effort on the native RelayPool request', async t => {
  const dir=mkdtempSync(join(tmpdir(),'clungus-effort-'));
  const path=join(dir,'inference.json'), prior=process.env.CLUNGUS_INFERENCE_CONFIG;
  t.after(()=>{
    if (prior===undefined) delete process.env.CLUNGUS_INFERENCE_CONFIG;
    else process.env.CLUNGUS_INFERENCE_CONFIG=prior;
    rmSync(dir,{recursive:true,force:true});
  });
  process.env.CLUNGUS_INFERENCE_CONFIG=path;
  writeFileSync(path,JSON.stringify({endpoints:{relay:{provider:'openai-compatible',baseUrl:'https://fixture.invalid/v1',
    model:'fixture',slots:1}},pools:{chat:['relay'],job:['relay']}}));
  writeFileSync(path+'.relay-pools.json',JSON.stringify({relay:'voice'}));
  const sent=[];
  t.mock.method(globalThis,'fetch',async (_,init)=>{
    sent.push(JSON.parse(init.body));
    const data={model:'served-voice-v3',choices:[{index:0,delta:{content:'ok'},finish_reason:'stop'}]};
    return new Response('data: '+JSON.stringify(data)+'\n\n',{headers:{'Content-Type':'text/event-stream'}});
  });
  async function step(kind,model='fixture',pool='voice',reasoningEffort) {
    const b=readLivePools()[kind][0];
    const result=await inferOnBackend(b,{kind,reasoningEffort,tools:[],messages:[{role:'user',content:'hi'}]},AbortSignal.timeout(5000));
    assert.equal(sent.at(-1).model,`pool:${pool}:${model}`);
    assert.equal(result.servedModel,'served-voice-v3');
    assert.equal(sent.at(-1).reasoning_effort,result.route.reasoningEffort);
    return sent.at(-1).reasoning_effort;
  }
  assert.equal(await step('chat'),undefined);
  writeFileSync(path+'.reasoning.json',JSON.stringify({relay:{model:'fixture',chat:'low',job:'high'}}));
  assert.equal(await step('chat'),'low');
  assert.equal(await step('job'),'high');
  writeFileSync(path+'.reasoning.json',JSON.stringify({relay:{model:'another',chat:'medium'}}));
  assert.equal(await step('chat'),undefined);
  writeFileSync(path+'.job-model','another\n');
  writeFileSync(path+'.context-catalogs.json',JSON.stringify({relay:'openrouter'}));
  assert.equal(readLivePools().job[0].contextCatalog,'openrouter');
  writeFileSync(path+'.reasoning.json',JSON.stringify({relay:{model:'fixture',chat:'low',job:'high'}}));
  assert.equal(await step('job','another','auto'),undefined);
  writeFileSync(path+'.reasoning.json',JSON.stringify({relay:{model:'another',job:'high'}}));
  assert.equal(await step('job','another','auto'),'high');
  assert.equal(await step('chat'),undefined);
  assert.equal(await step('maintenance'),undefined);
  assert.equal(await step('maintenance','fixture','voice','low'),'low');
});
const rows = Array.from({length: 100}, (_, i) => ({
  seq: i + 1, roomId: 'thread-A', authorName: 'someone', content: 'hello there '.repeat(30) + i,
}));

test('automatic recall prioritizes recent and linked evidence rather than filling the native window',()=>{
  const summaries=[
    {fromSeq:1,throughSeq:10,text:'Unrelated history'},
    {fromSeq:20,throughSeq:29,text:'Linked earlier work'},
    {fromSeq:70,throughSeq:88,text:'Preceding conversation'},
  ];
  const memory={roomId:'thread-A',firstSeq:1,throughSeq:100,recent:rows,summaries,state:'{}',
    references:[rows[23]],evidence:[rows[25]]};
  const draft=prepareRoomPrompt(memory,[],[{role:'user',content:'Current request'}],[],[tool]);
  const fitted=fitRoomPrompt(draft,{contextWindow:65536,maxOutputTokens:4096});
  const recalled=JSON.parse(roomMessagesForInference(fitted)[0].content);
  assert.deepEqual([...recalled.earlierRecent,...recalled.recent],rows.slice(-automaticRecentRows));
  assert.deepEqual(recalled.summaries,summaries.slice(1));
  assert.deepEqual(recalled.references,[rows[23]]);
  assert.deepEqual(recalled.evidence,[rows[25]]);
  assert.ok(recalled.missing.length);
});
const input = assembleRoomPrompt({
  roomId: 'thread-A', state: 'Room state', firstSeq: 1, throughSeq: 100, recent: rows, summaries: [], evidence: [],
}, [{ role: 'system', content: 'Stable identity' }, { role: 'user', content: 'Short voice document' }],
[{ role: 'user', content: 'Current request' }], [], [tool]);

test('newest job steering is delivered after the receipts it redirects, including after a small-window repack', () => {
  const steering='Only verify whether the schedule exists, then stop.';
  const call={id:'check',name:'shell',type:'toolCall',arguments:{command:'temporal schedule list'}};
  const exchange=[{role:'model',assistant:{role:'assistant',content:[call]}},
    {role:'tool',id:'check',name:'shell',content:'Only clungus-dreams exists.'}];
  const prompt={...assembleRoomPrompt({roomId:'job',firstSeq:1,throughSeq:100,state:'state',recent:rows,summaries:[],evidence:[]},
    [],[{role:'user',content:'Create a schedule.'},{role:'user',content:steering}],[exchange],[tool]),latestSteeringAtEnd:true};
  const repacked=fitRoomPrompt(prompt,{contextWindow:8192,maxOutputTokens:2048,memoryLimit:1600});
  assert.ok(repacked.messages[1].content.length<prompt.messages[1].content.length);
  for(const p of [prompt,repacked]){
    const rendered=roomMessagesForInference(p);
    assert.equal(rendered.at(-1).content,steering);
    assert.deepEqual(rendered.slice(-3,-1),exchange);
    assert.equal(rendered.filter(m=>m.content===steering).length,1);
  }
});

test('a busy room retains whole job IDs, unconfirmed replies and source-linked observations when packed twice', () => {
  const jobs = Array.from({length:16}, (_,i) => ({jobId:'room/task/'+i,status:'running',
    objective:'Redesign the rabbit page. '.repeat(14),detail:'Building the site. '.repeat(10)}));
  const state = {route:{channelId:'room'},jobs,threads:[{roomId:'thread',name:'Site progress'}],
    observationsWithSourceSequences:[{anchorSeq:17,citations:[8],observation:'The rabbit stays.'}],
    unconfirmedReplies:[{id:'55',text:'Starting the redesign.'}]};
  const raw = assembleRoomPrompt({roomId:'room', firstSeq:1, throughSeq:100,recent:rows,
    summaries:[],evidence:[],state:JSON.stringify(state)},[],[],[],[]);
  const packed = fitRoomPrompt(raw,{contextWindow:16384,maxOutputTokens:4096,memoryLimit:3200});
  const visible = JSON.parse(packed.messages[packed.roomLayout.stateIndex].content);
  assert.equal(visible.jobs[0].jobId,jobs[0].jobId);
  assert.equal(visible.jobs.length + visible.omitted.jobs,jobs.length);
  assert.deepEqual(visible.observationsWithSourceSequences,state.observationsWithSourceSequences);
  assert.deepEqual(visible.unconfirmedReplies,state.unconfirmedReplies);
  assert.deepEqual(visible.threads,state.threads);
});

test('moving the tail by one row and changing state preserves the prefix through the shared history', () => {
  const render = (offset) => {
    const recent = rows.slice(2 + offset, 20 + offset);
    const packed = assembleRoomPrompt({
      roomId: 'thread-A', state: 'State ' + offset, firstSeq: 1, throughSeq: recent.at(-1).seq,
      recent, summaries: [], evidence: [],
    }, [], [{role:'user', content:'Question ' + offset}], [], []);
    const [body, state, question] = roomMessagesForInference(packed);
    const memory = JSON.parse(body.content);
    assert.deepEqual([...memory.earlierRecent, ...memory.recent], recent);
    assert.equal(state.content, 'State ' + offset);
    assert.equal(question.content, 'Question ' + offset);
    return body.content;
  };
  const old = render(0), next = render(1);
  assert.ok(next.startsWith(old.slice(0, old.indexOf(',"summaries"') - 1)));
});

for (const native of [false, true]) {
  test(native ? 'llama.cpp exact template count repacks before generation' : 'generic context rejection gets one smaller request on the admitted endpoint', async t => {
    const generations = [], templates = [], tokenized = [];
    const backend = { id: 'fixture', model, client, provider: 'openai-compatible', slots: 1, capacityKey: model.baseUrl,
      ...(native && {tokenizer: 'llama.cpp'}) };
    t.mock.method(globalThis, 'fetch', async (url, init) => {
      const target = new URL(url), body = JSON.parse(init.body);
      assert.equal(target.origin, 'https://fixture.invalid');
      assert.equal(init.redirect, 'error');
      if (target.pathname === '/apply-template') {
        templates.push(body);
        return Response.json({ prompt: 'formatted-template-' + templates.length });
      }
      if (target.pathname === '/tokenize') {
        tokenized.push(body);
        return Response.json({ tokens: Array(templates.length === 1 ? 6200 : 3200).fill(2) });
      }
      assert.equal(target.pathname, '/v1/chat/completions');
      generations.push(body);
      if (!native && generations.length === 1) {
        return Response.json({error:{message:'request (11000 tokens) exceeds the available context size (8192 tokens), try increasing it'}}, {status:400});
      }
      const event = {choices:[{index:0, delta:{content:'ok'}, finish_reason:'stop'}]};
      return new Response('data: ' + JSON.stringify(event) + '\n\n', {headers:{'Content-Type':'text/event-stream'}});
    });
    const result = await inferOnBackend(backend, input, AbortSignal.timeout(5_000));
    assert.equal(result.text, 'ok');
    assert.equal(generations.length, native ? 1 : 2);
    const attempts = native ? templates : generations;
    assert.ok(JSON.stringify(attempts[1].messages).length < JSON.stringify(attempts[0].messages).length);
    for (const payload of attempts) {
      assert.ok(!("max_tokens" in payload));
      assert.ok(payload.messages.some(m => m.content === 'Current request'));
      assert.ok(payload.messages.some(m => m.content === 'Short voice document'));
      assert.equal(payload.tools[0].function.name, 'read_history');
    }
    if (native) {
      assert.deepEqual(generations[0], templates[1]);
      assert.deepEqual(tokenized.map(b => [b.model,b.parse_special,b.content]),
        [['fixture',true,'formatted-template-1'],['fixture',true,'formatted-template-2']]);
    }
  });
}

test('a valid current message larger in bytes than the slot is preserved', async t => {
  const question = 'word '.repeat(1500);
  const large = assembleRoomPrompt({
    roomId:'A', firstSeq:null, throughSeq:0, state:'', recent:[], summaries:[], evidence:[],
  }, [], [{role:'user', content:question}], [], [tool]);
  t.mock.method(globalThis, 'fetch', async (_, init) => {
    assert.ok(JSON.parse(init.body).messages.some(m => m.content === question));
    return new Response('data: '+JSON.stringify({choices:[{index:0,delta:{content:'ok'},finish_reason:'stop'}]})+'\n\n',
      {headers:{'Content-Type':'text/event-stream'}});
  });
  const result = await inferOnBackend({id:'fixture',model,client,provider:'openai-compatible',slots:1,capacityKey:model.baseUrl},
    {...large, kind:'chat'}, AbortSignal.timeout(5000));
  assert.equal(result.text,'ok');
});
