import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { runFileTool } from '../../../dist/packages/platform/src/files.js';

test('workspace tools preserve bytes, serialize edits and replay mutation receipts', async t => {
  const parent = await mkdtemp(join(tmpdir(), 'clungus-file-tools-'));
  const root = join(parent, 'work');
  await mkdir(root);
  const keys = ['CLUNGUS_WORKSPACE', 'CLUNGUS_STATE_DIR', 'CLUNGUS_ENABLE_SHELL'];
  const prior = keys.map(key => process.env[key]);
  Object.assign(process.env, { CLUNGUS_WORKSPACE: root, CLUNGUS_STATE_DIR: join(parent, 'state'), CLUNGUS_ENABLE_SHELL: 'true' });
  t.after(async () => {
    keys.forEach((key, index) => prior[index] === undefined ? delete process.env[key] : process.env[key] = prior[index]);
    await rm(parent, { recursive: true, force: true });
  });
  const path = 'docs/guide.md';
  const original = '\uFEFFLook at “First”.\r\nSecond.\r\nSecond.\r\nThird.\r\n';
  await runFileTool('write_file', { path, content: original }, 'create');
  const edit = (id, edits) => runFileTool('edit_file', { path, edits }, id);
  assert.equal((await edit('ambiguous', [{ oldText: 'Third.', newText: 'X' }, { oldText: 'Second.', newText: 'Y' }])).status, 'failed');
  assert.equal(await readFile(join(root, path), 'utf8'), original);
  const miss = await edit('missing', [{ oldText: 'xxxThird.', newText: 'X' }, { oldText: 'Second.', newText: 'Y' }]);
  assert.equal(miss.status, 'failed');
  const nearby = await edit('missing-boundary', [{ oldText: '}Third.', newText: 'X' }]);
  assert.match(nearby.output, /Original text near the unique fragment/);
  assert.ok(nearby.output.includes('Second.\r\nThird.'));
  const replaceFirst = [{ oldText: 'Look at "First".', newText: 'First!' }];
  const [a, b] = await Promise.all([edit('first', replaceFirst), edit('third', [{ oldText: 'Third.', newText: 'Done.' }])]);
  assert.equal(a.status, 'completed');
  assert.match(a.output, /CRLF line endings were retained/);
  assert.match(a.output, /Line 1 replacement:/);
  assert.equal(b.status, 'completed');
  assert.deepEqual(await edit('first', replaceFirst), a);
  assert.equal((await edit('first', [{ oldText: 'Done.', newText: 'Wrong.' }])).status, 'failed');
  assert.equal(await readFile(join(root, path), 'utf8'), '\uFEFFFirst!\r\nSecond.\r\nSecond.\r\nDone.\r\n');
  const text = 'A'.repeat(2399) + '🌕★';
  await writeFile(join(root, 'long.txt'), text);
  const first = await runFileTool('read_file', { path: 'long.txt' }, 'read');
  const offset = Number(first.output.match(/next offset (\d+)/)[1]);
  const second = await runFileTool('read_file', { path: 'long.txt', offset }, 'read-next');
  assert.equal(first.output.slice(first.output.indexOf('\n') + 1) + second.output.slice(second.output.indexOf('\n') + 1), text);
  assert.equal((await runFileTool('write_file', { path: '../escape', content: 'invalid' }, 'escape')).status, 'failed');
  if (process.platform !== 'win32') {
    await symlink(parent, join(root, 'outside'));
    assert.equal((await runFileTool('write_file', { path: 'outside/subdir/escaped', content: 'no' }, 'symlink')).status, 'failed');
  }
  process.env.CLUNGUS_ENABLE_SHELL = 'false';
  assert.equal((await runFileTool('read_file', { path }, 'denied')).status, 'failed');
});
