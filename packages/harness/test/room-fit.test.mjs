import assert from 'node:assert/strict';
import test from 'node:test';
import { inferOnBackend } from '../../../dist/packages/harness/src/index.js';
import { createProvider } from '@earendil-works/pi-ai';
import { openAICompletionsApi } from '@earendil-works/pi-ai/api/openai-completions.lazy';
import { assembleRoomPrompt, fitRoomPrompt, roomMessagesForInference } from '../../../dist/packages/workflows/src/room-memory.js';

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
const rows = Array.from({length: 100}, (_, i) => ({
  seq: i + 1, roomId: 'thread-A', authorName: 'someone', content: 'hello there '.repeat(30) + i,
}));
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
