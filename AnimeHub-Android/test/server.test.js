import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createStore } from '../../server/store.js';
import { createQueue } from '../../server/queue.js';
import { createApp } from '../../server/server.js';
import { findUsable, rankSources } from '../src/source-subtitle.js';
import { nextCandidate } from '../src/failover.js';

const SRT = '1\n00:00:01,000 --> 00:00:02,000\nHi\n';
const track = (provider, language = 'en') => ({ provider, language, label: language, url: 'https://x/' + provider });
const sleep = ms => new Promise(r => setTimeout(r, ms));
const dir = () => mkdtempSync(join(tmpdir(), 'ah-'));
const until = async check => { for (let i = 0; i < 200; i++) { if (check()) return; await sleep(5); } assert.fail('timeout'); };

test('الملفات الفارغة و404 تُتخطى إلى مزود آخر', async () => {
  const files = { a: '', b: 'WEBVTT\n\n' };
  const result = await findUsable([track('dead'), track('a'), track('b'), track('c')], async t => {
    if (t.provider === 'dead') throw new Error('HTTP 404');
    return files[t.provider] ?? SRT;
  });
  assert.equal(result.track.provider, 'c');
  assert.equal(result.failures.length, 3);
  assert.equal(rankSources([track('fr', 'fr'), track('ar', 'ar'), track('en')]).map(t => t.provider).join(), 'en,fr');
});

test('التبديل التلقائي يحترم الاختيار اليدوي ولا يكرر الفاشل', () => {
  const list = [{ key: 'kaa', url: '2', type: 'hls' }, { key: 'library', url: '1' }, { key: 'anizone', provider: 'anizone', url: '3' }];
  assert.equal(nextCandidate(list, new Set(), 'kaa').url, '2');
  assert.equal(nextCandidate(list, new Set(['2']), 'kaa').url, '1');
  assert.equal(nextCandidate(list, new Set(['1', '2', '3']), ''), null);
});

test('من الطلب إلى الموافقة فالترجمة المركزية، دون تكرار', async () => {
  const store = createStore(dir());
  let translations = 0;
  const queue = createQueue(store, {
    apiKey: 'k', delayMs: 1,
    discover: async () => ({ results: [{ provider: 'p', state: 'done', tracks: [track('p')] }] }),
    download: async () => SRT,
    translate: async () => { translations++; return { format: 'srt', content: SRT.replace('Hi', 'أهلاً') }; }
  });
  const app = createApp({ store, queue, adminToken: 'secret', episodesOf: async () => [1, 2] });
  await new Promise(r => app.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${app.address().port}`;
  const call = async (path, body, token) => {
    const res = await fetch(base + path, { method: body ? 'POST' : 'GET', body: body && JSON.stringify(body), headers: token ? { Authorization: 'Bearer ' + token } : {} });
    return { status: res.status, body: await res.json() };
  };
  try {
    const request = clientId => call('/api/requests', { clientId, episode: 1, anime: { anilistId: 7, title: 'T', poster: 'javascript:1' } });
    await request('a'.repeat(32));
    await request('a'.repeat(32));
    assert.equal((await request('b'.repeat(32))).body.count, 2);
    assert.equal((await call('/api/admin/state')).status, 401);
    const state = (await call('/api/admin/state', null, 'secret')).body;
    assert.equal(state.requests.length, 1);
    assert.equal(state.requests[0].poster, '');
    assert.equal((await call('/api/translations/7/1')).status, 404);
    assert.deepEqual((await call('/api/admin/decide', { action: 'approve', keys: ['7:1'] }, 'secret')).body, { added: 1, skipped: 0 });
    await until(() => store.hasTranslation('7:1'));
    assert.match((await call('/api/translations/7/1')).body.content, /أهلاً/);
    assert.equal((await call('/api/requests/7/1')).body.status, 'completed');
    assert.deepEqual((await call('/api/admin/enqueue', { anilistId: 7, title: 'T', episodes: 'all' }, 'secret')).body, { added: 1, skipped: 1 });
    await until(() => store.hasTranslation('7:2'));
    assert.equal(translations, 2);
    assert.equal((await call('/api/admin/enqueue', { anilistId: 7, episodes: '1-2' }, 'secret')).body.added, 0);
    assert.equal((await call('/api/translations/7/..%2F..')).status, 400);
  } finally { queue.stop(); app.close(); }
});

test('حد الاستخدام يوقف القائمة ثم تُستكمل، وبلا ترجمة = no_subtitle، والحالة تنجو من إعادة التشغيل', async () => {
  const path = dir();
  const store = createStore(path);
  let quota = true;
  const options = {
    apiKey: 'k', delayMs: 1, download: async () => SRT,
    discover: async (_, episode) => ({ results: [{ provider: 'p', state: 'done', tracks: episode === 2 ? [] : [track('p')] }] }),
    translate: async (c, { onBatch }) => { if (quota) { onBatch({ Hi: 'x' }); throw Object.assign(new Error('حد'), { code: 'quota' }); } return { format: 'srt', content: c }; }
  };
  const queue = createQueue(store, options);
  queue.add(1, 'T', [1, 2]);
  await until(() => store.data.paused);
  queue.stop();
  const reloaded = createStore(path);
  assert.equal(reloaded.data.jobs['1:1'].status, 'pending');
  assert.deepEqual(reloaded.data.jobs['1:1'].partial, { Hi: 'x' });
  quota = false;
  const second = createQueue(reloaded, options);
  second.resume();
  await until(() => reloaded.data.jobs['1:2'].status === 'no_subtitle' && reloaded.data.jobs['1:1'].status === 'completed');
  second.stop();
});
