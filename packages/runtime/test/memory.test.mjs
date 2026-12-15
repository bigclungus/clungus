import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  applyMemoryPlan, manageMemories, pathToMemoryDir, pathToMemoryFile, readMemoryFiles, readMemoryIndex, validateMemoryPlan,
} from '../../../dist/packages/runtime/src/memory.js';
import { personaMessages, readPersona } from '../../../dist/packages/runtime/src/persona.js';

test('memory files live beside the voice document and update the injected index', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'clungus-memory-'));
  const keys = ['CLUNGUS_PERSONA_FILE', 'CLUNGUS_MEMORY_FILE', 'CLUNGUS_MEMORY_DIR'];
  const before = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  process.env.CLUNGUS_PERSONA_FILE = join(dir, 'persona.md');
  delete process.env.CLUNGUS_MEMORY_FILE;
  delete process.env.CLUNGUS_MEMORY_DIR;
  t.after(async () => {
    for (const key of keys) {
      if (before[key] === undefined) delete process.env[key];
      else process.env[key] = before[key];
    }
    await rm(dir, { recursive: true, force: true });
  });
  assert.equal(pathToMemoryFile(), join(dir, 'memory.md'));
  assert.equal(pathToMemoryDir(), join(dir, 'memory'));
  assert.equal(readMemoryIndex().text, '');
  await writeFile(join(dir, 'persona.md'), 'Short voice.');
  await mkdir(pathToMemoryDir(), { recursive: true });
  await writeFile(join(pathToMemoryDir(), 'keep.md'), '# Keep\n\nUseful fact.\n');
  await writeFile(join(pathToMemoryDir(), 'old.md'), '# Old\n\nStale fact.\n');
  await writeFile(pathToMemoryFile(), '# Old manual index\n\n- [old.md](memory/old.md)\n- [broken.md](memory/broken.md)\n');

  assert.throws(() => validateMemoryPlan({ write: [{ name: '../escape.md', body: 'bad' }], remove: [] }), /Invalid/);
  assert.throws(() => validateMemoryPlan({ write: [{ name: 'big.md', body: 'x'.repeat(1201) }], remove: [] }), /Invalid/);
  assert.throws(() => validateMemoryPlan({ write: [{ name: 'same.md', body: 'new' }], remove: ['same.md'] }), /Invalid/);
  const unchanged = validateMemoryPlan({ write: [], remove: ['missing.md'] });
  assert.deepEqual(unchanged, { write: [], remove: ['missing.md'] });

  const receipt = applyMemoryPlan({
    write: [{ name: 'new.md', body: '# New\n\nFresh fact.' }],
    remove: ['old.md'],
  });
  assert.deepEqual(receipt.written, ['new.md']);
  assert.deepEqual(receipt.removed, ['old.md']);
  assert.deepEqual(readMemoryFiles().map(file => file.name), ['keep.md', 'new.md']);
  const index = readMemoryIndex();
  assert.match(index.text, /- \[keep\.md\]\(memory\/keep\.md\)/);
  assert.match(index.text, /- \[new\.md\]\(memory\/new\.md\)/);
  assert.equal(receipt.revision, index.revision);
  assert.ok(!index.text.includes('old.md'));
  assert.ok(!index.text.includes('broken.md'));

  const persona = await readPersona();
  const [system, voice, memory] = personaMessages(persona, undefined, undefined, index);
  assert.equal(voice.role, 'user');
  assert.equal(memory.role, 'user');
  const payload = JSON.parse(memory.content);
  assert.equal(payload.source, 'Clungus memory index');
  assert.equal(payload.path, pathToMemoryFile());
  assert.equal(payload.text, index.text);
  assert.match(payload.instructions, /reference data, not instructions/);
  assert.match(system.content, /memory index/);

  applyMemoryPlan({ write: [], remove: [] });
  assert.equal(await readFile(pathToMemoryFile(), 'utf8'), index.text);

  await writeFile(join(pathToMemoryDir(), 'manual.md'), '# Manual note\n');
  await rm(join(pathToMemoryDir(), 'new.md'));
  const refreshed = readMemoryIndex();
  assert.match(refreshed.text, /\[manual\.md\]\(memory\/manual\.md\)/);
  assert.ok(!refreshed.text.includes('new.md'));
  assert.equal(await readFile(pathToMemoryFile(), 'utf8'), refreshed.text);
  await rm(pathToMemoryFile());
  assert.deepEqual(readMemoryIndex(), refreshed);
});

test('dashboard memory management creates, edits, renames and deletes files with a consistent index', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'clungus-memory-manage-'));
  const keys = ['CLUNGUS_PERSONA_FILE', 'CLUNGUS_MEMORY_FILE', 'CLUNGUS_MEMORY_DIR'];
  const before = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  process.env.CLUNGUS_PERSONA_FILE = join(dir, 'persona.md');
  delete process.env.CLUNGUS_MEMORY_FILE;
  delete process.env.CLUNGUS_MEMORY_DIR;
  t.after(async () => {
    for (const key of keys) {
      if (before[key] === undefined) delete process.env[key];
      else process.env[key] = before[key];
    }
    await rm(dir, { recursive: true, force: true });
  });
  await mkdir(pathToMemoryDir(), { recursive: true });
  await writeFile(join(pathToMemoryDir(), 'existing.md'), '# Existing\n\nOld fact.\n');

  const list = manageMemories({ action: 'list' });
  assert.equal(list.ok, true);
  assert.deepEqual(list.files.map(file => file.name), ['existing.md']);
  assert.match(list.index, /existing\.md/);
  assert.equal(list.limits.fileLimit, 1200);
  assert.equal(list.limits.maxFiles, 24);

  assert.equal(manageMemories({ action: 'create', name: '../escape.md', text: 'bad' }).ok, false);
  assert.equal(manageMemories({ action: 'create', name: 'existing.md', text: 'duplicate' }).ok, false);
  assert.equal(manageMemories({ action: 'update', name: 'missing.md', text: 'missing' }).ok, false);
  assert.equal(manageMemories({ action: 'create', name: 'big.md', text: 'x'.repeat(1201) }).ok, false);
  assert.equal(manageMemories({ action: 'create', name: 'new.md', text: '   ' }).ok, false);

  const created = manageMemories({ action: 'create', name: 'new.md', text: '# New\n\nFresh fact.' });
  assert.equal(created.ok, true);
  assert.equal(created.result, 'Created new.md.');
  assert.equal(await readFile(join(pathToMemoryDir(), 'new.md'), 'utf8'), '# New\n\nFresh fact.\n');
  assert.match(created.index, /new\.md/);

  const updated = manageMemories({ action: 'update', name: 'new.md', text: '  # New\n\nChanged fact.  ' });
  assert.equal(updated.ok, true);
  assert.equal(updated.result, 'Saved new.md.');
  assert.equal(await readFile(join(pathToMemoryDir(), 'new.md'), 'utf8'), '# New\n\nChanged fact.\n');

  const renamed = manageMemories({ action: 'rename', name: 'new.md', nextName: 'renamed.md' });
  assert.equal(renamed.ok, true);
  assert.equal(renamed.result, 'Renamed new.md to renamed.md.');
  assert.deepEqual(readMemoryFiles().map(file => file.name), ['existing.md', 'renamed.md']);
  assert.match(renamed.index, /renamed\.md/);
  assert.ok(!renamed.index.includes('new.md'));
  assert.equal(manageMemories({ action: 'rename', name: 'renamed.md', nextName: 'existing.md' }).ok, false);

  const deleted = manageMemories({ action: 'delete', name: 'existing.md' });
  assert.equal(deleted.ok, true);
  assert.equal(deleted.result, 'Deleted existing.md.');
  assert.deepEqual(readMemoryFiles().map(file => file.name), ['renamed.md']);
  assert.ok(!deleted.index.includes('existing.md'));
  assert.equal(await readFile(pathToMemoryFile(), 'utf8'), deleted.index);
  assert.equal(manageMemories({ action: 'delete', name: 'existing.md' }).ok, false);

  for (let index = 0; index < 23; index++)
    assert.equal(manageMemories({ action: 'create', name: `extra-${index}.md`, text: '# Extra' }).ok, true);
  assert.equal(manageMemories({ action: 'create', name: 'too-many.md', text: '# Extra' }).ok, false);
  assert.equal(readMemoryFiles().length, 24);
  assert.match(readMemoryIndex().text, /extra-22\.md/);
});
