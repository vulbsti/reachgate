import assert from 'node:assert/strict';
import { verify } from '../../../src/index.mjs';

const arms = ['arm-a', 'arm-b', 'arm-c'];

async function gradeEditor(arm) {
  const { createMemoryApi } = await import(`${process.argv[2]}/${arm}/editor-autosave/src/api.mjs`);
  const { createDocumentEditor } = await import(`${process.argv[2]}/${arm}/editor-autosave/src/editor.mjs`);

  const checks = [];
  // NO await sim.clock.sleep(0) hack! Pure natural sim.concurrent calls!
  const r1 = await verify('rapid-autosave', async (sim) => {
    const raw = createMemoryApi({ 'doc-1': 'init' });
    const api = {
      load: sim.fn((id) => raw.load(id), { name: 'load' }),
      save: sim.fn((id, text, meta) => raw.save(id, text, meta), { name: 'save', faults: ['timeout', 'error'] }),
    };
    const ed = createDocumentEditor({ api });
    await ed.open('doc-1');
    await sim.concurrent({
      e1: () => ed.edit('Hello'),
      e2: () => ed.edit('Hello world'),
    });
    const st = ed.getState();
    if (st.status === 'saved') {
      assert.equal(raw.peek('doc-1').text, st.text, `status says saved with text="${st.text}" but server has "${raw.peek('doc-1').text}"`);
    }
  }, { coverage: false, maxPreemptions: 2, maxFaultsPerRun: 1 });
  checks.push(['rapid-autosave', r1.verdict, `${r1.schedulesRun} scheds · ${r1.failure?.error?.message ?? (r1.incompleteReasons?.[0] ?? 'ok')}`]);

  const r2 = await verify('switch-doc', async (sim) => {
    const raw = createMemoryApi({ 'doc-1': 'old-1', 'doc-2': 'doc-2-text' });
    const api = {
      load: sim.fn((id) => raw.load(id), { name: 'load' }),
      save: sim.fn((id, text, meta) => raw.save(id, text, meta), { name: 'save', faults: ['error'] }),
    };
    const ed = createDocumentEditor({ api });
    await ed.open('doc-1');
    await sim.concurrent({
      e1: () => ed.edit('new-1'),
      sw: () => ed.open('doc-2'),
    });
    const st = ed.getState();
    if (st.activeDocId === 'doc-2') {
      assert.equal(st.text, 'doc-2-text', 'doc-2 text corrupted');
      assert.notEqual(st.status, 'saved', 'doc-1 save falsely marked doc-2 as saved!');
      assert.notEqual(st.status, 'error', 'doc-1 save error leaked onto doc-2!');
    }
  }, { coverage: false, maxPreemptions: 2, maxFaultsPerRun: 1 });
  checks.push(['switch-doc', r2.verdict, `${r2.schedulesRun} scheds · ${r2.failure?.error?.message ?? (r2.incompleteReasons?.[0] ?? 'ok')}`]);

  const r3 = await verify('reopen-same-doc', async (sim) => {
    const raw = createMemoryApi({ 'doc-1': 'old-1' });
    const api = {
      load: sim.fn((id) => raw.load(id), { name: 'load' }),
      save: sim.fn((id, text, meta) => raw.save(id, text, meta), { name: 'save' }),
    };
    const ed = createDocumentEditor({ api });
    await ed.open('doc-1');
    await sim.concurrent({
      e1: () => ed.edit('new-1'),
      reopen: () => ed.open('doc-1'),
    });
    assert.equal(raw.peek('doc-1').text, 'new-1', 'new-1 never persisted');
    assert.equal(ed.getState().text, 'new-1', 'reopen showed stale old-1 instead of new-1!');
  }, { coverage: false, maxPreemptions: 2 });
  checks.push(['reopen-same-doc', r3.verdict, `${r3.schedulesRun} scheds · ${r3.failure?.error?.message ?? (r3.incompleteReasons?.[0] ?? 'ok')}`]);

  return checks;
}

async function gradeChat(arm) {
  const { createChatController } = await import(`${process.argv[2]}/${arm}/ai-chat-stop/src/chat.mjs`);
  const checks = [];

  // Using our new 1-line sim.stream() + zero sleep(0) hack!
  const r1 = await verify('stop-and-followup', async (sim) => {
    const chunksByPrompt = { first: ['A1', 'A2', 'A3'], second: ['B1', 'B2'] };
    const rawStreamer = {
      stream(prompt) {
        const list = chunksByPrompt[prompt];
        let i = 0;
        return {
          [Symbol.asyncIterator]() {
            return {
              async next() {
                if (i >= list.length) return { value: undefined, done: true };
                return { value: { type: 'delta', text: list[i++] }, done: false };
              },
            };
          },
        };
      },
    };
    const streamer = { stream: (prompt, opts) => sim.stream(rawStreamer.stream(prompt, opts), { name: `stream:${prompt}` }) };
    const chat = createChatController({ streamer });
    let textAtStop = null;
    let firstMsgId = null;
    await sim.concurrent({
      s1: async () => { await chat.send('first').catch(() => {}); },
      stopAndNext: async () => {
        const before = chat.getState().messages.find((m) => m.role === 'assistant');
        chat.stop();
        if (before) {
          firstMsgId = before.id;
          textAtStop = chat.getState().messages.find((m) => m.id === firstMsgId)?.text ?? null;
        }
        await chat.send('second');
      },
    });
    const st = chat.getState();
    assert.equal(st.status, 'idle', `controller stuck in ${st.status}`);
    if (firstMsgId !== null) {
      const m1 = st.messages.find((m) => m.id === firstMsgId);
      assert.equal(m1.text, textAtStop, `late chunk appended after stop! atStop="${textAtStop}" final="${m1.text}"`);
    }
    const secondUserIdx = st.messages.findIndex((m) => m.role === 'user' && m.text === 'second');
    const secondAssistant = st.messages[secondUserIdx + 1];
    assert.equal(secondAssistant.text, 'B1B2', 'follow-up text corrupted');
    assert.equal(secondAssistant.status, 'done', 'follow-up status corrupted');
  }, { coverage: false, maxPreemptions: 2 });
  checks.push(['stop-and-followup', r1.verdict, `${r1.schedulesRun} scheds · ${r1.failure?.error?.message ?? (r1.incompleteReasons?.[0] ?? 'ok')}`]);

  return checks;
}

async function gradeUploader(arm) {
  const { createMemoryStorage } = await import(`${process.argv[2]}/${arm}/upload-retry-cancel/src/storage.mjs`);
  const { createUploader } = await import(`${process.argv[2]}/${arm}/upload-retry-cancel/src/uploader.mjs`);
  const checks = [];

  const r1 = await verify('timeout-retry-dedup', async (sim) => {
    const raw = createMemoryStorage();
    const storage = { put: sim.fn((id, p, opts) => raw.put(id, p, opts), { name: 'put', faults: ['timeout', 'error'] }) };
    const uploader = createUploader({ storage });
    try { await uploader.upload('f1', 'bytes'); } catch { /* ok if both fail */ }
    assert.ok(raw.list().length <= 1, `duplicate file created! count=${raw.list().length}`);
  }, { coverage: false, maxFaultsPerRun: 2 });
  checks.push(['timeout-retry-dedup', r1.verdict, `${r1.schedulesRun} scheds · ${r1.failure?.error?.message ?? (r1.incompleteReasons?.[0] ?? 'ok')}`]);

  // Pure natural sim.concurrent({ up, cancel }) with ZERO sleep(0) hack!
  const r2 = await verify('cancel-mid-retry', async (sim) => {
    const raw = createMemoryStorage();
    const storage = { put: sim.fn((id, p, opts) => raw.put(id, p, opts), { name: 'put', faults: ['timeout', 'error'] }) };
    const uploader = createUploader({ storage });
    let didCancel = false;
    await sim.concurrent({
      up: async () => { try { await uploader.upload('f1', 'bytes'); } catch { /* ignore */ } },
      cancel: () => { didCancel = Boolean(uploader.cancel('f1')); },
    });
    const st = uploader.getStatus('f1');
    if (didCancel) assert.equal(st.status, 'cancelled', `cancelled upload resurrected to ${st.status}!`);
  }, { coverage: false, maxPreemptions: 2, maxFaultsPerRun: 1 });
  checks.push(['cancel-mid-retry', r2.verdict, `${r2.schedulesRun} scheds · ${r2.failure?.error?.message ?? (r2.incompleteReasons?.[0] ?? 'ok')}`]);

  return checks;
}

for (const arm of arms) {
  console.log(`\n=== ${arm.toUpperCase()} ===`);
  for (const [label, fn] of [['editor', gradeEditor], ['chat', gradeChat], ['uploader', gradeUploader]]) {
    const res = await fn(arm);
    for (const [name, verdict, detail] of res) {
      console.log(`  ${label}/${name}: ${verdict} (${detail})`);
    }
  }
}
