import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { Simulate } from 'react-dom/test-utils';
import { beforeEach, afterEach, expect, test, vi } from 'vitest';
import Assistant from './components/assistant';
import store from './stores/useConversationStore';
import { handleTool } from './lib/tools/tools-handling';

vi.mock('./lib/tools/tools-handling', async original => ({ handleTool: vi.fn((await original()).handleTool) }));
// No code highlighting or provider calls are under test.
vi.mock('./components/tool-call', () => ({ default: ({toolCall}) => <span>{toolCall.output}</span> }));

const host = document.createElement('div');
let root, turns, finishJoke;
const step = run => act(async () => {
  run();
  await new Promise(resolve => setImmediate(resolve));
});
const stopButton = () => [...host.querySelectorAll('button')].find(el =>
  [el.textContent, el.title, el.getAttribute('aria-label')].some(text => /stop/i.test(text || '')));
const stop = () => step(() => {
  const button = stopButton();
  expect(button, 'Stop available during reply').toBeTruthy();
  expect(button.disabled).toBe(false);
  button.click();
});
async function send(text) {
  const box = host.querySelector('textarea');
  await step(() => Simulate.change(box, { target: { value: text } }));
  await step(() => Simulate.keyDown(box, { key: 'Enter', shiftKey: false }));
  return turns.at(-1);
}

beforeEach(async () => {
  turns = [];
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  Element.prototype.scrollIntoView = () => {};
  store.getState().resetConversation();
  store.getState().setAssistantLoading(false);
  vi.stubGlobal('fetch', async (url, { signal, body } = {}) => {
    if (url === '/api/functions/get_joke') {
      return new Promise((resolve, reject) => {
        finishJoke = () => resolve(Response.json({joke: 'obsolete'}));
        signal?.addEventListener('abort', () => reject(signal.reason));
      });
    }
    expect(url).toBe('/api/turn_response');
    let controller, closed = false;
    const stream = new ReadableStream({
      start(c) { controller = c; },
      cancel() { closed = true; },
    });
    signal?.addEventListener('abort', () => {
      if (!closed) controller.error(new DOMException('Stopped', 'AbortError'));
      closed = true;
    });
    const id = 'msg_' + turns.length;
    const emit = (event, data) => {
      const line = JSON.stringify({event, data: {type: event, ...data}});
      if (!closed) controller.enqueue(new TextEncoder().encode('data: ' + line + '\n\n'));
    };
    const item = { type: 'message', role: 'assistant', id, content: [] };
    turns.push({
      sent: JSON.parse(body).messages,
      emit,
      begin() { emit('response.output_item.added', {item}); },
      write(delta) { emit('response.output_text.delta', {item_id: id, delta}); },
      finish(text) {
        item.content = [{type: 'output_text', text}];
        emit('response.output_item.done', {item});
        emit('response.completed', {response: {output: [item]}});
        if (!closed) controller.close();
        closed = true;
      },
    });
    return new Response(stream, {headers: {'Content-Type': 'text/event-stream'}});
  });
  document.body.append(host);
  root = createRoot(host);
  await step(() => root.render(<Assistant />));
});
afterEach(async () => {
  await step(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

test('an uninterrupted response displays all chunks and finishes', async () => {
  const first = await send('first question');
  await step(() => { first.begin(); first.write('one'); first.write(' two'); first.finish('one two'); });
  expect(host.textContent).toContain('one two');
  expect(stopButton()?.disabled ?? true).toBe(true);
});

test('stop keeps partial text and an immediate follow-up stays usable', async () => {
  const first = await send('first question');
  await step(() => { first.begin(); first.write('partial'); });
  expect(host.textContent).toContain('partial');
  await stop();
  const second = await send('next question');
  expect(turns).toHaveLength(2);
  await step(() => { second.begin(); second.write('second'); });
  await step(() => { first.write('obsolete'); first.finish('partial obsolete'); });
  await step(() => { second.write(' answer'); second.finish('second answer'); });
  expect(host.textContent).toMatch(/partial.*next question.*second answer/s);
  expect(host.textContent).not.toContain('obsolete');
});

test.each(['built-in', 'ignores cancellation'])('a late tool cannot replace the next answer (%s)', async kind => {
  let release;
  finishJoke = undefined;
  if (kind === 'ignores cancellation') handleTool.mockImplementationOnce(() => new Promise(r => { release = r; }));
  const first = await send('first question');
  const item = { type: 'function_call', id: 'tool', call_id: 'call', name: 'get_joke', arguments: '{}' };
  await step(() => {
    first.begin();
    first.write('looking');
    first.emit('response.output_item.added', {item});
    first.emit('response.output_item.done', {item});
  });
  if (kind === 'built-in') release = finishJoke;
  expect(release).toBeTypeOf('function');
  await stop();
  const second = await send('next question');
  expect(turns).toHaveLength(2);
  await step(() => { second.begin(); second.write('second'); });
  await step(() => release('obsolete'));
  // A later chunk can repaint the correct screen and hide a lost reply between chunks.
  expect(host.textContent).toMatch(/looking.*next question.*second/s);
  expect(host.textContent).not.toContain('obsolete');
  await step(() => { second.write(' answer'); second.finish('second answer'); });
  expect(turns).toHaveLength(2);
  expect(host.textContent).toMatch(/looking.*next question.*second answer/s);
  expect(host.textContent).not.toContain('obsolete');
});
