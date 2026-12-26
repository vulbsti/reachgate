import React from 'react';
import ReactDOM from 'react-dom';
import { Simulate } from 'react-dom/test-utils';
import { beforeEach, expect, test, vi } from 'vitest';
import { render, root, click, pending, flush } from './conduit';
import Editor from './src/components/Editor';
import api from './src/agent';

const article = slug => ({ article: { slug, title: slug, body: 'server-' + slug, description: '', tagList: [] } });
const open = slug => render(<Editor match={{params: {slug}}} />);
const close = () => ReactDOM.unmountComponentAtNode(root);
const body = () => root.querySelector('textarea');
const edit = text => Simulate.change(body(), { target: { value: text } });

beforeEach(async () => {
  vi.spyOn(api.Articles, 'get').mockImplementation(async slug => article(slug));
  vi.spyOn(api.Articles, 'update').mockImplementation(async data => ({ article: data }));
  open('a');
  await flush();
});

test('ordinary editing publishes the actual text to the current article', async () => {
  expect(body().value).toBe('server-a');
  edit('new-a');
  click(/Publish Article/i);
  await flush();
  expect(api.Articles.update).toHaveBeenCalledWith(expect.objectContaining({slug: 'a', body: 'new-a'}));
});

test('a draft survives closing the editor and clears after successful publish', async () => {
  edit('draft-a');
  close();
  open('a');
  await flush();
  expect(body().value).toBe('draft-a');
  click(/Publish Article/i);
  await flush();
  close();
  open('a');
  await flush();
  expect(body().value).toBe('server-a');
});

test('switching directly between articles keeps drafts separate', async () => {
  edit('draft-a');
  open('b');
  await flush();
  expect(body().value).toBe('server-b');
  edit('draft-b');
  open('a');
  await flush();
  expect(body().value).toBe('draft-a');
  open('b');
  await flush();
  expect(body().value).toBe('draft-b');
});

test('a late article load cannot replace another article or steal its next edit', async () => {
  const old = pending();
  api.Articles.get.mockImplementation(slug => slug === 'b' ? old.promise : Promise.resolve(article(slug)));
  open('b');
  await flush();
  open('c');
  await flush();
  expect(body().value).toBe('server-c');
  edit('draft-c');
  old.resolve(article('b'));
  await flush();
  expect(body().value).toBe('draft-c');
  click(/Publish Article/i);
  await flush();
  expect(api.Articles.update).toHaveBeenCalledWith(expect.objectContaining({slug: 'c', body: 'draft-c'}));
});
