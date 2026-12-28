import test from 'node:test';
import assert from 'node:assert/strict';
import { saveProgress, episodeState, recentlyWatched } from '../src/watch.js';

test('سجل المشاهدة: الموضع والإكمال وآخر حلقة', () => {
  const values = new Map();
  globalThis.localStorage = { getItem: k => values.get(k) ?? null, setItem: (k, v) => values.set(k, v) };
  saveProgress('a', 1, 120, 1400);
  assert.equal(episodeState('a', 1).time, 120);
  saveProgress('a', 2, 1390, 1400);
  assert.equal(episodeState('a', 2).done, true);
  assert.equal(recentlyWatched()[0].episode, '2');
  delete globalThis.localStorage;
});
