import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveAniListId } from '../src/anilist.js';
import { watchPath, episodeList, parseWatch, isArabicTrack, discoverSources, PROVIDERS } from '../src/anivexa.js';
import { createNativeLoader } from '../src/native-hls.js';
import { translateSubtitle, parseCues, pickSourceTrack } from '../src/translate.js';
import { toVtt, detectFormat, decodeSubtitle } from '../src/subtitle-format.js';
import { fetchJson } from '../src/net.js';
import { rankCandidates, nextCandidate } from '../src/failover.js';

const store = new Map();
globalThis.localStorage = { getItem: k => store.get(k) ?? null, setItem: (k, v) => store.set(k, v) };
const reply = (body, status = 200) => Promise.resolve(new Response(JSON.stringify(body), { status }));
const media = (id, romaji, year, synonyms = []) => ({ id, seasonYear: year, synonyms, title: { romaji, english: null, native: null } });


test('الشبكة: يقرأ Retry-After من ترويسة HTTP وتفاصيل Google RetryInfo', async () => {
  const original = globalThis.fetch;
  try {
    globalThis.fetch = async () => new Response(JSON.stringify({
      error: { details: [{ '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: '2.5s' }] }
    }), { status: 429, headers: { 'Content-Type': 'application/json' } });
    await assert.rejects(fetchJson('https://example.test'), error => error.status === 429 && error.retryAfter === 2.5);
    globalThis.fetch = async () => new Response('{"error":"rate"}', {
      status: 429, headers: { 'Retry-After': '4' }
    });
    await assert.rejects(fetchJson('https://example.test'), error => error.status === 429 && error.retryAfter === 4);
  } finally {
    globalThis.fetch = original;
  }
});


test('أولوية سيرفرات Anime Witcher تحترم PD ثم MF/MF2 ثم GF ثم Anime3rb', () => {
  const candidates = [
    { key: 'other', url: 'other', provider: 'other', server: 'Other', type: 'mp4' },
    { key: 'anime3rb', url: 'anime3rb', provider: 'other', server: 'Anime3rb', type: 'mp4' },
    { key: 'gf', url: 'gf', provider: 'other', server: 'GF', type: 'mp4' },
    { key: 'mf2', url: 'mf2', provider: 'other', server: 'MF2', type: 'mediafire' },
    { key: 'mf', url: 'mf', provider: 'other', server: 'MF', type: 'mediafire' },
    { key: 'pd', url: 'pd', provider: 'other', server: 'PD', type: 'mp4' },
    { key: 'library', url: 'library', provider: 'library', type: 'mp4' }
  ];
  assert.deepEqual(rankCandidates(candidates).map(x => x.key), ['pd', 'mf2', 'mf', 'gf', 'anime3rb', 'library', 'other']);
  assert.equal(nextCandidate(candidates, new Set(['pd'])).key, 'mf2');
  assert.equal(rankCandidates(candidates, 'gf')[0].key, 'gf');
  // أسماء السيرفرات مطابقة حرفياً كما في تحليل Anime Witcher.
  assert.equal(rankCandidates([{ key: 'lower', url: 'lower', server: 'mf' }])[0].key, 'lower');
});

test('AniList: المعرف الموجود يستخدم دون أي طلب', async () => {
  globalThis.fetch = () => assert.fail('no network expected');
  assert.equal(await resolveAniListId({ id: 'anilist-21', title: 'ONE PIECE' }), 21);
  assert.equal(await resolveAniListId({ id: 'x', title: 'X', anilistId: 5 }), 5);
  assert.equal(await resolveAniListId({ id: 'dbs-beerus', title: 'Dragon Ball Super: Beerus' }), 206814);
});

test('AniList: بحث بالأسماء البديلة والسنة ثم تخزين مؤقت', async () => {
  let calls = 0;
  globalThis.fetch = (_, o) => {
    calls++;
    const q = JSON.parse(o.body).variables.search;
    return reply({ data: { Page: { media: q === 'Attack on Titan' ? [] : [media(16498, 'Shingeki no Kyojin', 2013), media(999, 'Shingeki no Kyojin', 2020)] } } });
  };
  const anime = { id: 's', title: 'Attack on Titan', keywords: 'Shingeki no Kyojin، 進撃の巨人', year: '2013' };
  assert.equal(await resolveAniListId(anime), 16498);
  assert.equal(await resolveAniListId(anime), 16498);
  assert.equal(calls, 2);
});

test('AniList: لا يقبل عنواناً غير مطابق، ويعيد المحاولة مرة عند خطأ مؤقت', async () => {
  let calls = 0;
  globalThis.fetch = () => (++calls === 1 ? reply({}, 503) : reply({ data: { Page: { media: [media(1, 'Other', 2000)] } } }));
  await assert.rejects(resolveAniListId({ id: 'n', title: 'Nothing' }), /تطابقاً/);
  assert.equal(calls, 2);
});

// نفس صيغة المعرف التي يبنيها Anivexa في providers/anizone.js، ونفس تعبير المسار في index.js
const item = { id: 'watch/anizone/21/sub/anizone-1', number: 1 };
const route = /^\/watch\/anizone\/(\d+)\/(sub|dub)\/anizone-(\d+(?:\.\d+)?)\/?$/;

test('مسار المشاهدة يطابق خادم Anivexa (الخطأ الأساسي)', () => {
  assert.match(watchPath('anizone', 21, item), route);
  assert.match(watchPath('anizone', 21, { id: 'anizone-1', number: 1 }), route);
  assert.match(watchPath('anizone', 21, { id: 1, number: 1 }), route);
  assert.deepEqual(episodeList({ meta: {}, episodes: { sub: [item], dub: [] } }), [item]);
});

test('استخراج الترجمة والبث من رد المشاهدة مع إبقاء رابط MediaFire كمرشح قابل للحل', () => {
  const r = parseWatch({ streams: [
    { url: 'https://a/x.m3u8', type: 'hls', subtitles: [{ url: 'https://a/ar.ass', label: 'Arabic', srclang: 'ar' }, { url: 'https://a/t.vtt', kind: 'thumbnails' }] },
    { url: 'https://www.mediafire.com/file/id/video', type: 'embed', server: 'MF' },
    { url: '//m.mediafire.com/file/id/second', type: 'embed', server: 'MF2' },
    { url: 'https://a/embed', type: 'embed' }] }, 'anizone');
  assert.equal(r.tracks.length, 1);
  assert.equal(r.streams.length, 3);
  assert.equal(r.streams.filter(x => x.type === 'mediafire').length, 2);
  assert.equal(r.streams.find(x => x.server === 'MF')?.type, 'mediafire');
  assert.equal(r.streams.find(x => x.server === 'MF2')?.url, 'https://m.mediafire.com/file/id/second');
  assert.ok(isArabicTrack(r.tracks[0]));
  assert.ok(!isArabicTrack({ language: 'en', label: 'English' }));
});

test('المزودات تعمل بالتوازي، والنتيجة السريعة لا تنتظر البطيئة، والفشل لا يلغي الباقي', async () => {
  let release;
  const order = [];
  globalThis.fetch = url => {
    const [, kind, p] = new URL(url).pathname.split('/');
    if (kind === 'watch') return reply({ streams: [{ url: 'https://a/v.m3u8', type: 'hls', subtitles: [] }] });
    if (p === 'anizone') return new Promise(r => { release = () => r(new Response('{}')); });
    if (p === 'kaa') return reply({ error: 'x' }, 500);
    return reply({ [p]: { episodes: { sub: [{ id: `watch/${p}/21/sub/${p}-1`, number: 1 }] } } });
  };
  const done = discoverSources({ id: 'anilist-21', title: 'ONE PIECE' }, 1, { onUpdate: r => { if (r.state !== 'loading') order.push(r.provider); } });
  await new Promise(r => setTimeout(r, 100));
  assert.equal(order.length, PROVIDERS.length - 1);
  release();
  const { results } = await done;
  assert.equal(results.find(r => r.provider === 'kaa').state, 'error');
  assert.equal(results.filter(r => r.state === 'done').length, PROVIDERS.length - 2);
});

test('SRT/VTT/ASS والترميز العربي', () => {
  const vtt = toVtt('1\r\n0:00:01,5 --> 00:00:02,000\r\n{\\an8}مرحبا!\r\n');
  assert.match(vtt, /^WEBVTT/);
  assert.match(vtt, /00:00:01\.500 --> 00:00:02\.000/);
  assert.ok(vtt.includes('\u200Fمرحبا!'));
  assert.equal(detectFormat('[Script Info]\n'), 'ass');
  assert.throws(() => detectFormat('<html>404</html>', 'vtt'));
  assert.equal(decodeSubtitle(new Uint8Array([0xe3, 0xd1, 0xcd, 0xc8, 0xc7])), 'مرحبا');
});

test('كل أنميات library.json الحقيقية: المعرف أو البحث دون انهيار', { skip: !process.env.LIBRARY_JSON }, async () => {
  const { readFileSync } = await import('node:fs');
  store.clear();
  const library = JSON.parse(readFileSync(process.env.LIBRARY_JSON, 'utf8'));
  for (const anime of library) {
    // AniList محاكى: يعيد عنوان البحث نفسه بسنة الأنمي
    globalThis.fetch = (_, o) => reply({ data: { Page: { media: [media(1000, JSON.parse(o.body).variables.search, Number(anime.year) || 2000)] } } });
    assert.ok(await resolveAniListId(anime) > 0, anime.id);
  }
});

test('محمّل HLS الأصلي: يرسل Referer ويفك البيانات ويبلغ رمز الخطأ', async () => {
  const seen = [];
  const http = { get: async o => { seen.push(o.headers); return o.url.endsWith('.ts') ? { status: 200, data: btoa('abc') } : { status: 403, data: '' }; } };
  const Loader = createNativeLoader(http, 'https://anizone.to/');
  const run = (url, responseType) => new Promise(resolve => new Loader().load({ url, responseType }, {}, {
    onSuccess: r => resolve(r.data.byteLength), onError: e => resolve(e.code)
  }));
  assert.equal(await run('https://a/s.ts', 'arraybuffer'), 3);
  assert.equal(seen[0].Referer, 'https://anizone.to/');
  assert.equal(await run('https://a/m.m3u8', ''), 403);
  assert.deepEqual(seen.at(-1), {});
});

test('الترجمة الآلية: تحافظ على التوقيت والتنسيق، وتنتقل للنموذج البديل', async () => {
  const ass = '[Script Info]\n[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\nDialogue: 0,0:00:01.00,0:00:02.00,Default,,0,0,0,,{\\pos(1,2)}Hello, world\\NBye\n';
  const urls = [];
  globalThis.fetch = (url, o) => {
    urls.push(url);
    if (urls.length === 1) return reply({}, 429);
    assert.equal(o.headers['x-goog-api-key'], 'k');
    return reply({ candidates: [{ content: { parts: [{ text: JSON.stringify(['مرحباً أيها العالم\nوداعاً']) }] } }] });
  };
  const out = await translateSubtitle(ass, { apiKey: 'k' });
  assert.match(out.content, /0:00:01\.00,0:00:02\.00,Default,,0,0,0,,\{\\pos\(1,2\)\}مرحباً أيها العالم\\Nوداعاً/);
  assert.notEqual(urls[0], urls[1]);
  globalThis.fetch = () => assert.fail('محفوظ مسبقاً');
  await translateSubtitle(ass, { apiKey: 'k', partial: { 'Hello, world\nBye': 'x' } });
  let n = 0;
  globalThis.fetch = () => (++n < 5 ? reply({}, 503) : reply({ candidates: [{ content: { parts: [{ text: '["x"]' }] } }] }));
  await translateSubtitle(ass, { apiKey: 'k', retryMs: 1 });
  assert.equal(n, 5);
  const srt = parseCues('1\n00:00:01,000 --> 00:00:02,000\n<i>Hi</i>\n');
  assert.match(srt.build(['أهلاً']), /00:00:01,000 --> 00:00:02,000\n<i>أهلاً<\/i>/);
  assert.equal(pickSourceTrack([{ label: 'Signs', language: 'en' }, { label: 'Français', language: 'fr' }, { label: 'English', language: 'en' }]).label, 'English');
});

test('مفتاح غير صالح يعطي رسالة واضحة دون إرسال طلب', async () => {
  globalThis.fetch = () => assert.fail('no request');
  await assert.rejects(translateSubtitle('WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nHi\n', { apiKey: 'مفتاحك' }), { code: 'auth' });
});

test('الدفعات تُرسل 3 بالتوازي، وتبقى الأسطر في أماكنها، ويُحفظ المكتمل عند الفشل', async () => {
  const srt = Array.from({ length: 400 }, (_, i) => `${i + 1}\n00:00:01,000 --> 00:00:02,000\nline ${i}\n`).join('\n');
  let active = 0;
  let peak = 0;
  let calls = 0;
  let failOn = 0;
  globalThis.fetch = async (_, o) => {
    const call = ++calls;
    peak = Math.max(peak, ++active);
    await new Promise(r => setTimeout(r, call === 1 ? 30 : 5));
    active--;
    if (call === failOn) return reply({}, 401);
    const text = JSON.parse(o.body).contents[0].parts[0].text;
    const lines = JSON.parse(text.slice(text.indexOf('\n') + 1));
    return reply({ candidates: [{ content: { parts: [{ text: JSON.stringify(lines.map(l => 'ع ' + l)) }] } }] });
  };
  const out = await translateSubtitle(srt, { apiKey: 'k' });
  assert.equal(calls, 5);
  assert.equal(peak, 3);
  assert.ok(out.content.indexOf('ع line 0') < out.content.indexOf('ع line 399'));
  calls = 0; failOn = 2;
  let saved = {};
  await assert.rejects(translateSubtitle(srt, { apiKey: 'k', onBatch: d => { saved = d; } }), { code: 'auth' });
  assert.equal(Object.keys(saved).length, 160);
});
