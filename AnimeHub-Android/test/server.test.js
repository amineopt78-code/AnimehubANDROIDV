import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createStore } from '../../server/store.js';
import { createQueue } from '../../server/queue.js';
import { createApp } from '../../server/server.js';
import { findUsable, rankSources } from '../src/source-subtitle.js';
import { createCatalog } from '../../server/catalog.js';
import { toAnime, preferLocal } from '../src/anilist.js';
import { translateSubtitle } from '../src/translate.js';
import { nextCandidate } from '../src/failover.js';
import { discoverSubDLTrack } from '../../server/subdl.js';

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

test('السجل المركزي: لا يتكرر، ويستخدم المحفوظ، ولا يقبل بيانات من العميل', async () => {
  const store = createStore(dir());
  let meta = 0;
  let scans = 0;
  const catalog = createCatalog(store, {
    anime: async id => { meta++; return { id: 'anilist-' + id, title: 'Real' }; },
    episodes: async (_, { onProvider }) => { scans++; onProvider('anizone', { list: [{ number: 1, id: 'watch/anizone/9/sub/anizone-1' }] }); }
  });
  await Promise.all([catalog.ensure(9), catalog.ensure(9)]);
  const second = await catalog.ensure(9);
  assert.equal(meta, 1);
  assert.equal(scans, 1);
  assert.equal(store.countAnime(), 1);
  assert.deepEqual(second.episodes, [1]);
  assert.equal(createStore(store.dir).getAnime(9).anime.title, 'Real');
});

test('نتيجة AniList المطابقة للمكتبة تُستبدل بالمحلية دون تكرار', () => {
  const local = { id: 'death-note', title: 'Death Note', year: '2006', links: {} };
  const remote = toAnime({ id: 1535, seasonYear: 2006, title: { romaji: 'DEATH NOTE', native: 'デスノート' } });
  const other = toAnime({ id: 2, seasonYear: 2020, title: { romaji: 'Other' } });
  assert.deepEqual(preferLocal([remote, other], [local]).map(a => a.id), ['death-note', 'anilist-2']);
  assert.equal(remote.titleJa, 'デスノート');
});

test('الوضع السريع يبدأ بنموذج flash-lite', async () => {
  const original = globalThis.fetch;
  const used = [];
  globalThis.fetch = async url => { used.push(String(url)); return new Response('{}', { status: 401 }); };
  try {
    for (const fast of [false, true]) {
      await translateSubtitle('1\n00:00:01,000 --> 00:00:02,000\nHello\n', { apiKey: 'AIzaTestKey123', title: 'x', fast }).catch(() => {});
    }
  } finally { globalThis.fetch = original; }
  assert.match(used[0], /gemini-3\.8-flash/);
  assert.match(used.at(-1), /flash-lite/);
});


test('SubDL يختار ملفاً عربياً للحلقة المطلوبة فقط', async () => {
  const original = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async url => {
    calls.push(String(url));
    if (calls.length === 1) return new Response(JSON.stringify({
      results: [{ type: 'tv', name: 'Dragon Ball', original_name: 'Dragon Ball', sd_id: 'sd1300029' }]
    }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    return new Response(JSON.stringify({
      status: true,
      subtitles: [{ unpack_files: [
        { language: 'AR', episode: 23, format: 'ass', url: '/subtitle/a/old', name: 'old.ass' },
        { language: 'Arabic', episode: 24, format: 'ass', url: '/subtitle/b/right', name: 'Dragon.Ball.E24.ass' },
        { language: 'EN', episode: 24, format: 'srt', url: '/subtitle/c/english', name: 'english.srt' }
      ] }]
    }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };
  try {
    const found = await discoverSubDLTrack('Dragon Ball', 24, { apiKey: 'test-key' });
    assert.equal(found.provider, 'SubDL');
    assert.equal(found.language, 'ar');
    assert.equal(found.format, 'ass');
    assert.equal(found.url, 'https://dl.subdl.com/subtitle/b/right');
    assert.match(calls[1], /episode=24/);
    assert.match(calls[1], /languages=ar/);
  } finally { globalThis.fetch = original; }
});

test('SubDL لا يخمّن عند وجود أكثر من عنوان مطابق', async () => {
  const original = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    return new Response(JSON.stringify({
      results: [
        { type: 'tv', name: 'Dragon Ball', sd_id: 'sd1' },
        { type: 'tv', name: 'Dragon Ball', sd_id: 'sd2' }
      ]
    }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };
  try {
    assert.equal(await discoverSubDLTrack('Dragon Ball', 24, { apiKey: 'test-key' }), null);
    assert.equal(calls, 1);
  } finally { globalThis.fetch = original; }
});

test('الترجمة العربية من SubDL تسبق Gemini بعد فشل ترجمة Anivexa العربية', async () => {
  const store = createStore(dir());
  let translated = false;
  const queue = createQueue(store, {
    subdlApiKey: 'test-key', delayMs: 1,
    discover: async () => ({ results: [{ provider: 'Anivexa', state: 'done', tracks: [track('Anivexa', 'en')] }] }),
    findSubDL: async () => ({ ...track('SubDL', 'ar'), format: 'srt' }),
    download: async () => SRT.replace('Hi', 'أهلاً'),
    translate: async () => { translated = true; throw new Error('يجب ألا نصل إلى Gemini'); }
  });
  try {
    queue.add(11, 'Example Anime', [24]);
    await until(() => store.data.jobs['11:24']?.status === 'completed');
    assert.equal(store.getTranslation('11:24').provider, 'SubDL');
    assert.equal(store.getTranslation('11:24').origin, 'provider');
    assert.equal(translated, false);
  } finally { queue.stop(); }
});
