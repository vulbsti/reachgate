import React from 'react';
import { beforeEach, expect, test, vi } from 'vitest';
import { render, root, click, pending, flush } from './conduit';
import Home from './src/components/Home';
import api from './src/agent';

const page = title => ({ articlesCount: 30, articles: [
  { title, slug: title, author: { username: 'author' }, tagList: [], createdAt: '2020-01-01' },
] });
const row = () => root.querySelector('.article-preview h1')?.textContent;
const active = () => root.querySelector('.feed-toggle .active')?.textContent.trim();
const refresh = () => click(/refresh/i);

beforeEach(async () => {
  vi.spyOn(api.Tags, 'getAll').mockResolvedValue({ tags: ['hiking'] });
  vi.spyOn(api.Articles, 'feed').mockResolvedValue(page('personal'));
  vi.spyOn(api.Articles, 'all').mockImplementation(async n => page('global-' + (n || 0)));
  vi.spyOn(api.Articles, 'byTag').mockImplementation(async (tag, n) => page(tag + '-' + (n || 0)));
  render(<Home />);
  await flush();
});

test('ordinary feed switch and pagination render the right articles', async () => {
  expect(row()).toBe('personal');
  click(/^Global Feed$/);
  await flush();
  click(/^2$/);
  await flush();
  expect(active()).toBe('Global Feed');
  expect(row()).toBe('global-1');
});

test('refresh shows updated contents without changing the selected tag or page', async () => {
  click(/^hiking$/);
  await flush();
  click(/^2$/);
  await flush();
  expect(row()).toBe('hiking-1');
  api.Articles.byTag.mockImplementation(async (tag, n) => page('new-' + tag + '-' + n));
  refresh();
  await flush();
  expect([active(), row(), root.querySelector('.pagination .active')?.textContent]).toEqual(['hiking', 'new-hiking-1', '2']);
});

for (const via of ['pagination', 'refresh']) {
  test('old ' + via + ' cannot replace a subsequently selected feed', async () => {
    const old = pending();
    if (via === 'pagination') {
      click(/^Global Feed$/);
      await flush();
      api.Articles.all.mockReturnValueOnce(old.promise);
      click(/^2$/);
      expect(api.Articles.all).toHaveBeenLastCalledWith(1);
      click(/^Your Feed$/);
    } else {
      api.Articles.feed.mockReturnValueOnce(old.promise);
      refresh();
      expect(api.Articles.feed).toHaveBeenCalledTimes(2);
      click(/^Global Feed$/);
    }
    await flush();
    const expected = via === 'pagination' ? ['Your Feed', 'personal'] : ['Global Feed', 'global-0'];
    expect([active(), row()]).toEqual(expected);
    old.resolve(page('stale'));
    await flush();
    expect([active(), row()]).toEqual(expected);
  });
}
