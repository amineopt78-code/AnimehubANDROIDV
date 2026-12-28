import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createStore } from '../../server/store.js';
import { createQueue } from '../../server/queue.js';
import { createApp } from '../../server/server.js';
import { readZip, LIMITS } from '../../server/zip.js';
import { parseFileName } from '../../server/filename.js';
import conan from '../../server/sources/conan-arabic.js';
import { centralTranslation, setServerUrl } from '../src/central.js';
import { resolveStored, centralTrack, isEmbeddedArabic } from '../src/central-subtitle.js';
import { makeZip } from './helpers/zip.js';

const srt = text => `1\n00:00:01,000 --> 00:00:04,000\n${text}\n`;
const ass = text => `[Script Info]\nScriptType: v4.00+\n\n[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\nDialogue: 0,0:00:01.00,0:00:04.00,Default,,0,0,0,,${text}\n`;
const episodes = { 100: { title: 'Show', names: ['Show'], episodes: 12 }, 200: { title: 'Show Season 2', names: ['Show Season 2'], episodes: 12 } };

async function setup(run) {
  const store = createStore(mkdtempSync(join(tmpdir(), 'ah-lib-')));
  const queue = createQueue(store, { delayMs: 60000 });
  const app = createApp({ store, queue, adminToken: 'secret', animeInfo: async id => episodes[id] });
  await new Promise(resolve => app.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${app.address().port}`;
  const call = async (path, body, token = 'secret') => {
    const raw = Buffer.isBuffer(body);
    const response = await fetch(base + path, { method: body ? 'POST' : 'GET', headers: { Authorization: 'Bearer ' + token }, body: raw ? body : body && JSON.stringify(body) });
    return { status: response.status, body: await response.json() };
  };
  const stage = (id, name, bytes) => call(`/api/admin/library/stage?anilistId=${id}&name=${encodeURIComponent(name)}`, Buffer.from(bytes));
  const commitAll = (preview, extra = {}) => call('/api/admin/library/commit', { token: preview.token, provider: 'اختبار', items: preview.items.filter(i => i.status === 'ready').map(i => ({ id: i.id, episode: i.episode })), ...extra });
  globalThis.localStorage = { getItem: () => null, setItem() {}, removeItem() {} };
  const values = new Map();
  globalThis.localStorage = { getItem: k => values.get(k) ?? null, setItem: (k, v) => values.set(k, v), removeItem: k => values.delete(k) };
  setServerUrl(base);
  try { await run({ store, queue, base, call, stage, commitAll }); }
  finally { queue.stop(); app.close(); delete globalThis.localStorage; }
}

test('رفع SRT وASS عربيين ثم جلبهما بدالة التطبيق', () => setup(async ({ stage, commitAll }) => {
  for (const [name, content] of [['Show - 01.srt', srt('مرحباً بالجميع')], ['Show - 02.ass', ass('إلى اللقاء غداً')]]) {
    const preview = (await stage(100, name, content)).body;
    assert.equal(preview.items[0].status, 'ready');
    assert.equal((await commitAll(preview)).body.added, 1);
  }
  const one = await centralTranslation(100, 1), two = await centralTranslation(100, 2);
  assert.equal(one.status, 'found');
  assert.match(two.data.content, /اللقاء/);
  assert.equal(two.data.format, 'ass');
  assert.equal((await centralTranslation(100, 1, undefined, one.data.version)).status, 'unchanged');
  assert.equal((await centralTranslation(100, 9)).status, 'missing');
}));

test('ZIP لموسم كامل، وموسمان بنفس رقم الحلقة', () => setup(async ({ stage, commitAll, store, call }) => {
  const season = n => makeZip([...Array.from({ length: 12 }, (_, i) => ({ name: `S${n}/Show - ${String(i + 1).padStart(2, '0')}.ass`, data: ass(`الموسم ${n} الحلقة ${i + 1} هنا`) })), { name: 'fonts/a.ttf', data: 'x' }, { name: 'cover.jpg', data: 'x' }]);
  for (const [id, n] of [[100, 1], [200, 2]]) {
    const preview = (await stage(id, 'season.zip', season(n))).body;
    assert.equal(preview.ignored, 2);
    assert.equal(preview.items.filter(i => i.status === 'ready').length, 12);
    assert.equal((await commitAll(preview)).body.added, 12);
  }
  assert.match(store.getTranslation('100:3').content, /الموسم 1 الحلقة 3/);
  assert.match(store.getTranslation('200:3').content, /الموسم 2 الحلقة 3/);
  const overview = (await call('/api/admin/library')).body;
  assert.equal(overview.stats.translations, 24);
  assert.deepEqual(overview.anime.map(a => a.count), [12, 12]);
}));

test('أسماء مختلفة، وما لا نثق به يذهب للمراجعة', () => {
  for (const name of ['Anime - 01.ass', 'Anime Episode 01.srt', 'Anime.EP01.ass', '01.ass', 'Anime [01].ass']) assert.deepEqual([parseFileName(name).episode, parseFileName(name).confidence], [1, 'sure'], name);
  assert.equal(parseFileName('Mob Psycho 100.ass').confidence, 'guess');
  assert.equal(parseFileName('Show - 0011+0012.ass').episode, null);
  assert.equal(parseFileName('Show S02E05 1080p.ass').season, 2);
  assert.equal(parseFileName('Show OVA - 01.ass').special, true);
});

test('ملف من موسم آخر أو برقم مشكوك لا يُربط دون تأكيد', () => setup(async ({ stage, call, store }) => {
  const zip = makeZip([{ name: 'Show S02E01.srt', data: srt('موسم ثانٍ للعرض') }, { name: 'Show finale.srt', data: srt('الخاتمة هنا أخيراً') }, { name: 'Show - 25.srt', data: srt('ترقيم مطلق للحلقة') }]);
  const preview = (await stage(100, 'x.zip', zip)).body;
  assert.deepEqual(preview.items.map(i => i.status), ['review', 'review', 'review']);
  const refused = await call('/api/admin/library/commit', { token: preview.token, items: [{ id: 0, episode: 1 }] });
  assert.equal(refused.status, 400);
  assert.equal(store.listTranslations().length, 0);
  const accepted = await call('/api/admin/library/commit', { token: preview.token, items: [{ id: 1, episode: 12, confirmed: true }] });
  assert.equal(accepted.body.added, 1);
  assert.equal(store.getTranslation('100:12').sourceFile, 'Show finale.srt');
}));

test('رفض غير العربي والتالف، ومنع التكرار، والاستبدال', () => setup(async ({ stage, commitAll, store }) => {
  const zip = makeZip([
    { name: 'Show - 01.srt', data: srt('النسخة الأولى هنا') }, { name: 'Show - 02.srt', data: srt('Hello there') },
    { name: 'Show - 03.ass', data: '\0\0\u0001 مرحبا' }, { name: 'Show - 04.srt', data: 'نص عربي بلا أي توقيت' }, { name: 'copy - 05.srt', data: srt('النسخة الأولى هنا') }
  ]);
  const preview = (await stage(100, 'x.zip', zip)).body;
  assert.deepEqual(preview.items.map(i => i.status), ['ready', 'rejected', 'rejected', 'rejected', 'duplicate']);
  await commitAll(preview);
  const again = (await stage(100, 'Show - 01.srt', srt('النسخة الأولى هنا'))).body;
  assert.equal(again.items[0].status, 'duplicate');
  const next = (await stage(100, 'Show - 01.srt', srt('النسخة المصححة هنا'))).body;
  assert.equal(next.items[0].exists, true);
  assert.equal((await commitAll(next)).body.added, 0);
  const forced = (await stage(100, 'Show - 01.srt', srt('النسخة المصححة هنا'))).body;
  assert.equal((await commitAll(forced, { replace: true })).body.added, 1);
  assert.match(store.getTranslation('100:1').content, /المصححة/);
}));

test('حذف وإعادة ربط', () => setup(async ({ call, store }) => {
  await call('/api/admin/import', { anilistId: 100, episode: 1, fileName: 'a.srt', contentBase64: Buffer.from(srt('سطر عربي للتجربة')).toString('base64') });
  assert.equal((await call('/api/admin/library/move', { from: { anilistId: 100, episode: 1 }, to: { anilistId: 200, episode: 4 } })).status, 200);
  assert.equal(store.hasTranslation('100:1'), false);
  assert.match((await call('/api/admin/library/200/4')).body.preview, /للتجربة/);
  assert.equal((await call('/api/admin/library/delete', { anilistId: 200, episode: 4 })).status, 200);
  assert.equal((await centralTranslation(200, 4)).status, 'missing');
}));

test('الأمان: دون رمز، وملفات ضخمة، وPath Traversal، وحجم مزور', () => setup(async ({ call, stage, base }) => {
  for (const path of ['/api/admin/library', '/api/admin/library/100', '/api/admin/sources']) assert.equal((await call(path, null, 'wrong')).status, 401);
  assert.equal((await call('/api/admin/library/stage?anilistId=100&name=a.zip', Buffer.from('x'), 'wrong')).status, 401);
  const big = await fetch(base + '/api/admin/library/stage?anilistId=100&name=a.zip', { method: 'POST', headers: { Authorization: 'Bearer secret' }, body: Buffer.alloc(LIMITS.zipBytes + 1) }).then(r => r.status, () => 413);
  assert.equal(big, 413);
  assert.equal((await stage(100, 'a.zip', 'ليس أرشيفاً')).status, 400);
  const evil = readZip(makeZip([{ name: '../../etc/x.srt', data: srt('مسار خبيث') }, { name: '/abs.srt', data: 'x' }]));
  assert.equal(evil.files.length, 0);
  assert.equal(evil.rejected.length, 2);
  const liar = readZip(makeZip([{ name: '01.srt', data: 'x'.repeat(100000), lie: 10 }]));
  assert.throws(() => liar.files[0].read());
  assert.throws(() => readZip(makeZip([{ name: '01.srt', data: 'a' }, { name: '02.srt', data: 'b' }]), { ...LIMITS, entries: 1 }), /عدد/);
}));

test('أولوية التطبيق: الكاش، المكتبة، الحذف، وانقطاع الخادم', async () => {
  let cache = null, lookups = [];
  const run = result => resolveStored({ readCache: () => cache, writeCache: t => { cache = t; }, dropCache: () => { cache = null; }, lookup: async have => { lookups.push(have); if (result instanceof Error) throw result; return result; } });
  const track = centralTrack({ content: srt('مرحبا'), format: 'srt', origin: 'archive', version: 'v1' });
  assert.equal((await run({ status: 'found', track })).from, 'library');
  assert.equal((await run({ status: 'unchanged' })).from, 'cache');
  assert.equal(lookups.at(-1), 'v1');
  assert.equal((await run(new Error('offline'))).from, 'cache');
  assert.equal((await run({ status: 'missing' })).track, null);
  cache = { label: 'آلية', machine: true };
  assert.equal((await run({ status: 'missing' })).from, 'cache');
  assert.equal((await run({ status: 'found', track })).from, 'library');
  assert.equal(isEmbeddedArabic({ name: 'Arabic', lang: 'ar' }), true);
  assert.equal(isEmbeddedArabic({ name: 'English', lang: 'en' }), false);
});

test('Conan: يشترط المدى ويأخذ ملفاً واحداً لكل حلقة', async () => {
  const fetcher = async url => url.includes('api.github.com')
    ? new Response(JSON.stringify({ tree: [1, 2, 3].map(n => ({ type: 'blob', path: `1.Original/Detective Conan - 000${n} [A] .ass` })).concat({ type: 'blob', path: '1.Original/Detective Conan - 0002 [B] .ass' }) }))
    : new Response(ass('مرحبا من كونان'));
  const files = await conan.fetchRange({ folder: '1.Original', from: 1, to: 2 }, { fetcher });
  assert.equal(files.length, 2);
  await assert.rejects(conan.fetchRange({ folder: '1.Original', from: 1, to: 500 }, { fetcher }));
});
