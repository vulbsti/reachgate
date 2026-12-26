import React from 'react';
import ReactDOM from 'react-dom';
import { Provider } from 'react-redux';
import { MemoryRouter } from 'react-router-dom';
import { createStore, applyMiddleware } from 'redux';
import { afterEach, beforeEach, vi, expect } from 'vitest';
import reducer from './src/reducer';
import { promiseMiddleware, localStorageMiddleware } from './src/middleware';
import { APP_LOAD } from './src/constants/actionTypes';

export const flush = () => new Promise(resolve => setImmediate(resolve));
export const root = document.createElement('div');
let store;
beforeEach(() => {
  localStorage.clear();
  store = createStore(reducer, applyMiddleware(promiseMiddleware, localStorageMiddleware));
  store.dispatch({type: APP_LOAD, token: 'token', payload: { user: { username: 'author' } }});
  document.body.append(root);
});
afterEach(() => {
  ReactDOM.unmountComponentAtNode(root);
  root.remove();
  vi.restoreAllMocks();
});
export function render(component) {
  ReactDOM.render(<Provider store={store}><MemoryRouter>{component}</MemoryRouter></Provider>, root);
}
export function click(label) {
  const el = [...root.querySelectorAll('a,button,[role=button]')].find(e =>
    [e.textContent, e.title, e.getAttribute('aria-label')].some(text => text && label.test(text.trim())));
  expect(el, 'control missing: ' + label).toBeTruthy();
  expect(el.disabled, 'control unavailable: ' + label).not.toBe(true);
  el.click();
}
export function pending() {
  let resolve;
  const promise = new Promise(r => { resolve = r; });
  return { promise, resolve };
}
