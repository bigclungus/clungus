import assert from 'node:assert/strict';
import test from 'node:test';
import { inferOnBackend } from '../../../dist/packages/harness/src/index.js';
import { createProvider } from '@earendil-works/pi-ai';
import { openAICompletionsApi } from '@earendil-works/pi-ai/api/openai-completions.lazy';
import { assembleRoomPrompt } from '../../../dist/packages/workflows/src/room-memory.js';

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
        return Response.json({error:{message:'maximum context length is 8192 tokens', code:'context_length_exceeded'}}, {status:400});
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
      assert.equal(payload.max_tokens, model.maxTokens);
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
