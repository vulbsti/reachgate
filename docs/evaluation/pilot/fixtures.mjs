// Recovered portion of the pilot preparation script. Use a new empty output directory.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const root = process.argv[2];
const base = join(root, 'base');

// --- APP 1: editor-autosave ---
const ed = join(base, 'editor-autosave');
mkdirSync(join(ed, 'src'), { recursive: true });
mkdirSync(join(ed, 'test'), { recursive: true });
writeFileSync(join(ed, 'package.json'), JSON.stringify({ name: 'editor-autosave', type: 'module', scripts: { test: 'node --test test/*.test.mjs' } }, null, 2) + '\n');
writeFileSync(join(ed, 'src/api.mjs'), `export function createMemoryApi(initial = {}) {
  const docs = new Map(Object.entries(initial).map(([id, text]) => [id, { id, text, version: 1 }]));
  return {
    async load(docId) {
      const d = docs.get(docId);
      return d ? { ...d } : { id: docId, text: '', version: 0 };
    },
    async save(docId, text, meta = {}) {
      const prev = docs.get(docId) ?? { id: docId, text: '', version: 0 };
      const next = { id: docId, text, version: prev.version + 1, ...meta };
      docs.set(docId, next);
      return { ...next };
    },
    peek(docId) {
      const d = docs.get(docId);
      return d ? { ...d } : null;
    },
  };
}
`);
writeFileSync(join(ed, 'src/store.mjs'), `export function createEditorStore() {
  let state = { activeDocId: null, text: '', status: 'idle', lastError: null };
  return {
    getState: () => ({ ...state }),
    setState: (patch) => { state = { ...state, ...patch }; return { ...state }; },
  };
}
`);
writeFileSync(join(ed, 'src/editor.mjs'), `import { createEditorStore } from './store.mjs';

export function createDocumentEditor({ api }) {
  const store = createEditorStore();

  return {
    getState: () => store.getState(),
    async open(docId) {
      store.setState({ activeDocId: docId, status: 'loading', lastError: null });
      const doc = await api.load(docId);
      store.setState({ activeDocId: docId, text: doc.text, status: 'idle', lastError: null });
      return doc.text;
    },
    edit(text) {
      store.setState({ text, status: 'dirty', lastError: null });
    },
    async save() {
      const { activeDocId, text } = store.getState();
      if (!activeDocId) throw new Error('No document open');
      store.setState({ status: 'saving', lastError: null });
      try {
        await api.save(activeDocId, text);
        store.setState({ status: 'saved' });
      } catch (err) {
        store.setState({ status: 'error', lastError: err.message });
        throw err;
      }
    },
  };
}
`);
writeFileSync(join(ed, 'test/editor.test.mjs'), `import test from 'node:test';
import assert from 'node:assert/strict';
import { createMemoryApi } from '../src/api.mjs';
import { createDocumentEditor } from '../src/editor.mjs';

test('opens, edits, saves, and reopens a document', async () => {
  const api = createMemoryApi({ 'doc-1': 'initial' });
  const editor = createDocumentEditor({ api });
  assert.equal(await editor.open('doc-1'), 'initial');
  editor.edit('updated');
  await editor.save();
  assert.equal(editor.getState().status, 'saved');
  assert.equal(await editor.open('doc-1'), 'updated');
});
`);

// --- APP 2: ai-chat-stop ---
const ch = join(base, 'ai-chat-stop');
mkdirSync(join(ch, 'src'), { recursive: true });
mkdirSync(join(ch, 'test'), { recursive: true });
writeFileSync(join(ch, 'package.json'), JSON.stringify({ name: 'ai-chat-stop', type: 'module', scripts: { test: 'node --test test/*.test.mjs' } }, null, 2) + '\n');
writeFileSync(join(ch, 'src/stream.mjs'), `export function createMockStreamer(chunksByPrompt) {
  return {
    stream(prompt, { signal } = {}) {
      const chunks = chunksByPrompt[prompt] ?? ['ok'];
      let i = 0;
      return {
        [Symbol.asyncIterator]() {
          return {
            async next() {
              if (signal?.aborted) return { value: undefined, done: true };
              if (i >= chunks.length) return { value: undefined, done: true };
              return { value: { type: 'delta', text: chunks[i++] }, done: false };
            },
          };
        },
      };
    },
  };
}
`);
writeFileSync(join(ch, 'src/history.mjs'), `export function createHistory() {
  const messages = [];
  return {
    add(msg) {
      const entry = { id: messages.length + 1, ...msg };
      messages.push(entry);
      return entry;
    },
    appendText(id, delta) {
      const m = messages.find((x) => x.id === id);
      if (m) m.text += delta;
    },
    setStatus(id, status) {
      const m = messages.find((x) => x.id === id);
      if (m) m.status = status;
    },
    snapshot() {
      return messages.map((m) => ({ ...m }));
    },
  };
}
`);
writeFileSync(join(ch, 'src/chat.mjs'), `import { createHistory } from './history.mjs';

export function createChatController({ streamer }) {
  const history = createHistory();
  let status = 'idle';

  return {
    getState() {
      return { status, messages: history.snapshot() };
    },
    async send(prompt) {
      history.add({ role: 'user', text: prompt, status: 'done' });
      const reply = history.add({ role: 'assistant', text: '', status: 'streaming' });
      status = 'streaming';
      try {
        for await (const chunk of streamer.stream(prompt)) {
          if (chunk.type === 'delta') history.appendText(reply.id, chunk.text);
        }
        history.setStatus(reply.id, 'done');
        status = 'idle';
      } catch (err) {
        history.setStatus(reply.id, 'error');
        status = 'idle';
        throw err;
      }
      return reply.id;
    },
  };
}
`);
writeFileSync(join(ch, 'test/chat.test.mjs'), `import test from 'node:test';
import assert from 'node:assert/strict';
import { createMockStreamer } from '../src/stream.mjs';
import { createChatController } from '../src/chat.mjs';

test('streams a full assistant reply into history', async () => {
  const streamer = createMockStreamer({ hi: ['Hello', ' world!'] });
  const chat = createChatController({ streamer });
  await chat.send('hi');
  const st = chat.getState();
  assert.equal(st.status, 'idle');
  assert.equal(st.messages.length, 2);
  assert.equal(st.messages[1].text, 'Hello world!');
  assert.equal(st.messages[1].status, 'done');
});
`);

// --- APP 3: upload-retry-cancel ---
const up = join(base, 'upload-retry-cancel');
mkdirSync(join(up, 'src'), { recursive: true });
mkdirSync(join(up, 'test'), { recursive: true });
writeFileSync(join(up, 'package.json'), JSON.stringify({ name: 'upload-retry-cancel', type: 'module', scripts: { test: 'node --test test/*.test.mjs' } }, null, 2) + '\n');
writeFileSync(join(up, 'src/storage.mjs'), `export function createMemoryStorage() {
  const files = [];
  const seenKeys = new Map();
  return {
    async put(fileId, payload, { idempotencyKey } = {}) {
      if (idempotencyKey && seenKeys.has(idempotencyKey)) {
        return seenKeys.get(idempotencyKey);
      }
      const record = { serverId: 'srv_' + (files.length + 1), fileId, payload, idempotencyKey: idempotencyKey ?? null };
      files.push(record);
      if (idempotencyKey) seenKeys.set(idempotencyKey, record);
      return record;
    },
    list() {
      return files.map((f) => ({ ...f }));
    },
  };
}
`);
writeFileSync(join(up, 'src/registry.mjs'), `export function createUploadRegistry() {
  const items = new Map();
  return {
    set(id, rec) { items.set(id, { ...rec }); },
    get(id) { const v = items.get(id); return v ? { ...v } : null; },
  };
}
`);
// The original transcript ends during uploader.mjs. No uploader or submissions reconstructed.
