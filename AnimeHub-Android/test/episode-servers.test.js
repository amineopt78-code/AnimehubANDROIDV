import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createStore } from '../../server/store.js';
import { createQueue } from '../../server/queue.js';
import { createApp } from '../../server/server.js';

test('episode source results are shared through the cloud cache and not refetched while fresh', async () => {
  const store = createStore(mkdtempSync(join(tmpdir(), 'ah-episode-cache-')));
  let cached = null, sourceCalls = 0, writes = 0;
  store.cloud = {
    getEpisodeServers: async () => cached,
    putEpisodeServers: async (animeId, episode, payload) => {
      writes++;
      cached = { ...payload, items: payload.items, checkedAt: new Date().toISOString() };
    }
  };
  const queue = createQueue(store, { delayMs: 1, discover: async () => ({ results: [] }) });
  const app = createApp({
    store, queue, animeInfo: async id => ({ anilistId: id, title: 'Sample', names: ['Sample'] }),
    episodeServerSource: { fetchEpisodeServers: async ({ anime, episode }) => {
      sourceCalls++;
      assert.equal(anime.anilistId, 77);
      assert.equal(episode, 4);
      return { animePath: 'source-slug', sourceEpisodeId: 'episode-doc-4', items: [
        { serverType: 'PD', quality: '1080p', originalUrl: 'https://pixeldrain.com/u/a', resolvedUrl: 'https://pixeldrain.com/api/file/a' },
        { serverType: 'MF', quality: '720p', originalUrl: 'https://www.mediafire.com/file/a/b', resolvedUrl: '' }
      ] };
    } }
  });
  await new Promise(resolve => app.listen(0, '127.0.0.1', resolve));
  const base = 'http://127.0.0.1:' + app.address().port;
  try {
    const first = await (await fetch(base + '/api/episode-servers/77/4')).json();
    const second = await (await fetch(base + '/api/episode-servers/77/4')).json();
    assert.equal(first.items.length, 2);
    assert.equal(second.cached, true);
    assert.equal(sourceCalls, 1);
    assert.equal(writes, 1);
  } finally { queue.stop(); app.close(); }
});

test('temporary source failure does not erase previously cached server records', async () => {
  const store = createStore(mkdtempSync(join(tmpdir(), 'ah-episode-stale-')));
  const old = { serverType: 'MF2', quality: '1080p', originalUrl: 'https://www.mediafire.com/file/old/video', resolvedUrl: '' };
  store.cloud = { getEpisodeServers: async () => ({ items: [old], checkedAt: '2000-01-01T00:00:00.000Z' }) };
  const queue = createQueue(store, { delayMs: 1, discover: async () => ({ results: [] }) });
  const app = createApp({
    store, queue, animeInfo: async () => ({ title: 'Sample' }),
    episodeServerSource: { fetchEpisodeServers: async () => { throw new Error('temporary outage'); } }
  });
  await new Promise(resolve => app.listen(0, '127.0.0.1', resolve));
  try {
    const result = await (await fetch('http://127.0.0.1:' + app.address().port + '/api/episode-servers/77/4')).json();
    assert.equal(result.sourceUnavailable, true);
    assert.deepEqual(result.items, [old]);
  } finally { queue.stop(); app.close(); }
});
