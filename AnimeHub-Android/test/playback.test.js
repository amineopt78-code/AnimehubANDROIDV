import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizePlayLink, chooseRoute, deliverToPlayer, sanitizeHeaders, needsHeaders } from '../src/playback.js';
import { createNativeLoader, headersFor } from '../src/native-hls.js';
import { createSources, resolvePlayLinks } from '../src/sources/index.js';

const ok = data => ({ status: 200, headers: {}, data });
const mp4 = (extra = {}) => normalizePlayLink({ url: 'https://cdn.vid3rb.com/v/720.mp4', kind: 'direct', headers: { Referer: 'https://video.vid3rb.com/', 'User-Agent': 'UA/1' }, ...extra });

test('normalizePlayLink: يرفض غير HTTPS وبيانات الدخول، ويحذف ترويسات لا يملكها التطبيق', () => {
  assert.throws(() => normalizePlayLink({ url: 'http://a.example/v.mp4' }));
  assert.throws(() => normalizePlayLink({ url: 'https://u:p@a.example/v.mp4' }));
  assert.throws(() => normalizePlayLink({ url: 'javascript:alert(1)' }));
  assert.deepEqual(sanitizeHeaders({ Referer: 'https://x/', Host: 'evil', Range: 'bytes=0-1', 'X-A': 'a\r\nInjected: 1', Good: 'v' }), { Referer: 'https://x/', Good: 'v' });
  assert.deepEqual(normalizePlayLink({ url: 'https://a.example/v.mp4', referer: 'https://r/' }).headers, { Referer: 'https://r/' });
  assert.equal(normalizePlayLink({ url: 'https://a.example/x.m3u8' }).kind, 'hls');
});

test('chooseRoute: لا يُسلَّم رابط يحتاج ترويسات إلى <video> بلا طبقة تمررها', () => {
  assert.equal(chooseRoute(mp4(), { headerProxy: true }).route, 'proxy');
  const refused = chooseRoute(mp4(), { headerProxy: false });
  assert.equal(refused.route, 'unsupported');
  assert.match(refused.reason, /ترويسات/);
  assert.equal(chooseRoute(mp4({ headers: {} }), {}).route, 'plain', 'PD وMF بلا ترويسات تبقى مباشرة');
  assert.equal(chooseRoute(mp4(), { headerProxy: false, strict: false }).route, 'plain', 'الروابط القديمة بـ Referer فقط تبقى كما كانت');
  assert.equal(chooseRoute(normalizePlayLink({ url: 'https://a.example/x.m3u8', headers: { Referer: 'https://r/' } })).route, 'hls');
  assert.equal(chooseRoute(normalizePlayLink({ url: 'https://embed.example/e/1' })).route, 'embed');
  assert.equal(needsHeaders({ headers: { 'X-Other': '1' } }), false);
});

test('محمّل HLS الأصلي يرسل خريطة الترويسات كاملة، وعند 403 يحذف Referer وOrigin فقط', async () => {
  const seen = [];
  const http = { get: async o => { seen.push(o.headers); return seen.length === 1 ? { status: 403, data: '' } : { status: 200, data: '#EXTM3U' }; } };
  const Loader = createNativeLoader(http, { Referer: 'https://video.vid3rb.com/', 'User-Agent': 'UA/1' });
  const code = await new Promise(resolve => new Loader().load({ url: 'https://c.example/m.m3u8', responseType: '' }, {}, { onSuccess: r => resolve(r.code), onError: e => resolve(e.code) }));
  assert.equal(code, 200);
  assert.deepEqual(seen[0], { Referer: 'https://video.vid3rb.com/', 'User-Agent': 'UA/1', Origin: 'https://video.vid3rb.com' });
  assert.deepEqual(seen[1], { 'User-Agent': 'UA/1' });
  assert.deepEqual(headersFor('https://anizone.to/'), { Referer: 'https://anizone.to/', Origin: 'https://anizone.to' });
});

test('deliverToPlayer: الرابط والترويسات يصلان إلى الوسيط المحلي ثم إلى <video>', async () => {
  const video = { src: '' };
  const opened = [];
  const proxy = { open: async o => { opened.push(o); return { id: 'sess1', playUrl: 'http://127.0.0.1:41000/p/' + 'a'.repeat(32) }; }, close: async () => { opened.push('closed'); } };
  const link = mp4();
  const result = await deliverToPlayer(link, { video, proxy });
  assert.equal(result.route, 'proxy');
  assert.deepEqual(opened[0], { url: 'https://cdn.vid3rb.com/v/720.mp4', headers: { Referer: 'https://video.vid3rb.com/', 'User-Agent': 'UA/1' } });
  assert.match(video.src, /^http:\/\/127\.0\.0\.1:41000\/p\//);
  result.close();
  assert.equal(opened.at(-1), 'closed');
  await assert.rejects(deliverToPlayer(link, { video: { src: '' }, proxy: { open: async () => ({ playUrl: 'http://evil.example/p/x' }) } }), /الوسيط/);
  await assert.rejects(deliverToPlayer(link, { video: { src: '' } }), /ترويسات/);
});

test('السلسلة كاملة: Resolver ← الرابط النهائي ← مرحلة التسليم (Anime3rb إلى الوسيط، PD مباشرة، HLS إلى المحمّل)', async () => {
  const request = async ({ url }) => {
    if (/anime3rb\.com\/ep/.test(url)) return ok('"https:\\/\\/video.vid3rb.com\\/player\\/z"');
    if (/vid3rb\.com\/player\/z/.test(url)) return ok('var video_sources = [{"src":"https://cdn.vid3rb.com/a.mp4","label":"720p"},{"src":"https://cdn.vid3rb.com/b.m3u8","label":"480p"}];');
    return { status: 404, headers: {}, data: '' };
  };
  const sources = createSources({ request });
  const { links } = await resolvePlayLinks(sources, 'anime3rb', 'https://anime3rb.com/ep');
  const video = { src: '' }, hlsStarts = [], proxied = [];
  const proxy = { open: async o => { proxied.push(o); return { id: 'i', playUrl: 'http://127.0.0.1:5000/p/' + 'b'.repeat(32) }; }, close: async () => {} };

  const direct = links.find(l => l.kind === 'direct');
  assert.equal((await deliverToPlayer(direct, { video, proxy })).route, 'proxy');
  assert.equal(proxied[0].url, 'https://cdn.vid3rb.com/a.mp4');
  assert.equal(proxied[0].headers.Referer, 'https://video.vid3rb.com/');

  const hls = links.find(l => l.kind === 'hls');
  await deliverToPlayer(hls, { video, proxy, startHls: l => hlsStarts.push(l) });
  assert.equal(hlsStarts[0].url, 'https://cdn.vid3rb.com/b.m3u8');
  assert.equal(hlsStarts[0].headers.Referer, 'https://video.vid3rb.com/');

  const pd = (await resolvePlayLinks(sources, 'animewitcher', { serverType: 'PD', originalUrl: 'https://pixeldrain.com/u/Q1', quality: '720p' })).links[0];
  const plain = { src: '' };
  assert.equal((await deliverToPlayer(pd, { video: plain })).route, 'plain');
  assert.equal(plain.src, 'https://pixeldrain.com/api/file/Q1');
});

import { readFileSync } from 'node:fs';
test('حارس الانحدار في main.js: الترويسات تنتقل مع المرشح، ولا يُسند الرابط إلى <video> مباشرة خارج deliverToPlayer', () => {
  const main = readFileSync(new URL('../src/main.js', import.meta.url), 'utf8');
  assert.match(main, /type: x\.type, headers: x\.headers/, 'candidates() يجب أن تحمل headers');
  assert.match(main, /deliverToPlayer\(link, \{ video, proxy: headerProxy/);
  assert.doesNotMatch(main, /video\.src = source/, 'الإسناد المباشر يُسقط الترويسات');
  assert.match(main, /attribute !== deliveredSrc/, 'خطأ <video> يجب أن يعرف عنوان الوسيط المحلي');
});
