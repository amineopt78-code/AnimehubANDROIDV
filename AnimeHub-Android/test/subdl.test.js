// كل ردود SubDL هنا محاكاة: لا يوجد اتصال حقيقي بالخدمة.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { findSubDL, fetchSubDLSubtitle, readSubtitleBytes, splitSeason, episodeFromName } from '../../server/subdl.js';
import { createApp } from '../../server/server.js';
import { createStore } from '../../server/store.js';
import { applySubDL, subdlQuery } from '../src/subdl-player.js';
import { shiftVtt } from '../src/subtitle-format.js';

const SRT = '1\n00:00:01,000 --> 00:00:02,000\nمرحباً\n';
const ASS = '[Script Info]\nTitle: x\n\n[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\nDialogue: 0,0:00:01.00,0:00:02.00,Default,,0,0,0,,مرحباً\n';
const TITLE = { type: 'tv', name: 'Dragon Ball', sd_id: 'sd1', year: 1986 };
const file = (extra = {}) => ({ language: 'AR', episode: 101, season: 1, format: 'srt', name: 'db.101.srt', url: '/subtitle/1/2', ...extra });
const bytes = text => new TextEncoder().encode(text);
const json = (body, status = 200) => new Response(JSON.stringify(body), { status });

async function withSubDL({ results = [TITLE], files = [file()], download = () => new Response(SRT), search }, run) {
  const original = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (input, options) => {
    const url = new URL(input);
    if (url.hostname === '127.0.0.1') return original(input, options);
    calls.push(url);
    if (url.hostname === 'dl.subdl.com') return download(url);
    if (search) return search(url);
    if (url.pathname.endsWith('/movies/search')) return json({ results });
    return json({ status: true, subtitles: [{ unpack_files: files }] });
  };
  try { return await run(calls); } finally { globalThis.fetch = original; }
}
const get = () => fetchSubDLSubtitle('Dragon Ball', 101, { apiKey: 'secret-key' });

test('SubDL: ملف SRT عربي صالح', () => withSubDL({}, async () => {
  assert.deepEqual(await get(), { content: SRT, format: 'srt' });
}));

test('SubDL: ملف ASS صالح', () => withSubDL({ files: [file({ format: 'ass' })], download: () => new Response(ASS) }, async () => {
  assert.equal((await get()).format, 'ass');
}));

test('SubDL: عدم وجود ترجمة يعطي سبباً واضحاً', () => withSubDL({ files: [] }, async () => {
  await assert.rejects(get(), error => error.status === 404 && /101/.test(error.message));
}));

test('SubDL: استجابات API غير صالحة', async () => {
  for (const search of [
    () => new Response('<html>blocked</html>'),
    () => json({ unexpected: true }),
    () => json({ error: { code: 'x', message: 'bad' } }),
    () => json({ status: false, error: 'nope' }),
    () => json({}, 401)
  ]) await withSubDL({ search }, () => assert.rejects(get(), error => error.status === 502 && !/secret-key|object Object/.test(error.message)));
});

test('SubDL: فشل التنزيل', () => withSubDL({ download: () => new Response('', { status: 404 }) }, async () => {
  await assert.rejects(get(), /HTTP 404/);
}));

test('SubDL: يجرب الملف التالي عند فشل الأول', () => withSubDL({
  files: [file(), file({ url: '/subtitle/3/4' })],
  download: url => url.pathname.endsWith('/4') ? new Response(SRT) : new Response('', { status: 500 })
}, async () => assert.equal((await get()).content, SRT)));

test('SubDL: لا تُقبل صفحة HTML أو JSON أو ZIP أو ملف غير عربي على أنه ترجمة', () => {
  for (const fake of ['<!DOCTYPE html><!-- x --> a', '{"error":"--> limit"}', 'PK\u0003\u0004', '', 'oops -->', SRT.replace('مرحباً', 'Hello'), '[Script Info]\nTitle: x']) {
    assert.throws(() => readSubtitleBytes(bytes(fake)), undefined, fake);
  }
});

test('SubDL: المطابقة حسب الأسماء والسنة والموسم ورقم الحلقة', async () => {
  assert.deepEqual(splitSeason('My Show 2nd Season'), { name: 'My Show', season: 2 });
  assert.equal(episodeFromName('[Grp] Dragon Ball - 101 [1080p].ass'), 101);
  assert.equal(episodeFromName('Dragon.Ball.S01E101.srt'), 101);
  assert.equal(episodeFromName('Dragon Ball 1986 1080p.srt'), null);
  const results = [TITLE, { ...TITLE, sd_id: 'sd2', year: 2009 }];
  const files = [file({ episode: undefined, name: 'Dragon Ball - 101.srt' }), file({ episode: 100, url: '/subtitle/9/9' })];
  await withSubDL({ results, files }, async calls => {
    const found = await findSubDL('دراغون بول', 101, { apiKey: 'k', titles: ['Dragon Ball'], year: 1986 });
    assert.equal(found.candidates.length, 1);
    assert.equal(calls[1].searchParams.get('sd_id'), 'sd1');
  });
  await withSubDL({ files: [file({ season: 3, episode: 5 })] }, async () => {
    assert.equal((await findSubDL('Dragon Ball', 5, { apiKey: 'k' })).candidates.length, 0);
  });
});

test('مسار الخادم /api/subdl: يعيد الملف، ويحفظه، ويشرح الخطأ، ولا يكشف المفتاح', () => withSubDL({}, async calls => {
  const store = createStore(mkdtempSync(join(tmpdir(), 'ah-')));
  const server = createApp({ store, queue: {}, subdlApiKey: 'secret-key' });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const post = body => fetch(`http://127.0.0.1:${server.address().port}/api/subdl`, { method: 'POST', body: JSON.stringify(body) });
  try {
    const first = await (await post({ title: 'Dragon Ball', episode: 101 })).text();
    assert.equal(JSON.parse(first).provider, 'SubDL');
    assert.doesNotMatch(first, /secret-key/);
    const count = calls.length;
    await post({ title: 'Dragon Ball', episode: 101 });
    assert.equal(calls.length, count);
    const missing = await post({ title: 'Dragon Ball', episode: 102 });
    assert.equal(missing.status, 404);
    assert.match((await missing.json()).error, /102/);
  } finally { server.close(); }
}));

function player(search, canSelect = true) {
  const seen = { options: [], selected: null, used: [], saved: [] };
  const run = applySubDL({
    query: subdlQuery({ title: 'Dragon Ball', year: 1986 }, '101'), search,
    cancelled: () => false, canSelect: () => canSelect,
    add: (track, selected) => { seen.options.push(track); if (selected) seen.selected = track; },
    use: async track => seen.used.push(track), save: async track => seen.saved.push(track)
  });
  return { seen, run };
}

test('المشغل: يضيف ترجمة SubDL ويختارها ويحفظها', async () => {
  const { seen, run } = player(async query => { assert.equal(query.episode, 101); return { content: SRT, format: 'srt' }; });
  assert.equal((await run).added, true);
  assert.equal(seen.selected.provider, 'SubDL');
  assert.equal(seen.used.length, 1);
  assert.equal(seen.saved.length, 1);
});

test('المشغل: لا يغير اختيار المستخدم', async () => {
  const { seen, run } = player(async () => ({ content: SRT, format: 'srt' }), false);
  await run;
  assert.equal(seen.selected, null);
  assert.equal(seen.options.length, 1);
});

test('المشغل: لا نتيجة وهمية عند الفشل', async () => {
  for (const search of [async () => ({}), async () => { throw new Error('السبب'); }]) {
    const { seen, run } = player(search);
    assert.ok((await run).message);
    assert.equal(seen.options.length, 0);
  }
});

test('ضبط التوقيت: يزيح VTT في الاتجاهين دون أوقات سالبة', () => {
  const vtt = 'WEBVTT\n\n00:00:01.000 --> 00:01:00.200\nمرحباً';
  assert.match(shiftVtt(vtt, -2.5), /00:00:00\.000 --> 00:00:57\.700/);
  assert.match(shiftVtt(vtt, 0.5), /00:00:01\.500 --> 00:01:00\.700/);
  assert.equal(shiftVtt(vtt, 0), vtt);
});
