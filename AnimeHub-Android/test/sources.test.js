import test from 'node:test';
import assert from 'node:assert/strict';
import { createSources, resolvePlayLinks } from '../src/sources/index.js';
import { SourceBlockedError } from '../src/sources/http.js';

// A scripted site: route(url, method) -> { status, headers, data }. Every request is recorded.
function site(routes) {
  const calls = [];
  const request = async ({ method, url, headers, body }) => {
    calls.push({ method, url, headers, body });
    for (const [pattern, handler] of routes) {
      if (pattern.test(url)) return typeof handler === 'function' ? handler({ method, url, headers }) : handler;
    }
    return { status: 404, headers: {}, data: '' };
  };
  return { request, calls };
}
const ok = data => ({ status: 200, headers: {}, data });
const noSleep = { sleep: async () => {}, gateDelayMs: 0 };

const PLAYER = 'https://video.vid3rb.com/player/abc?token=1&amp;x=2';
const EPISODE_HTML = `<script>var u = "https:\\/\\/video.vid3rb.com\\/player\\/abc?token=1\\u0026x=2";</script>`;
const PLAYER_HTML = `<script>var video_sources = [
  {"src":"https:\\/\\/cdn.vid3rb.com\\/v\\/720.mp4?sig=a&amp;b=1","label":"720p","premium":false},
  {"src":"https://cdn.vid3rb.com/v/480.mp4","label":"480p","premium":false},
  {"src":"https://cdn.vid3rb.com/v/1080.mp4","label":"1080p","premium":true}
];</script>`;

test('Anime3rb: الرابط النهائي صحيح ونوعه DIRECT ومعه Referer وUser-Agent، وPremium لا يُفتح', async () => {
  const s = site([[/anime3rb\.com\/episode\/1/, ok(EPISODE_HTML)], [/video\.vid3rb\.com\/player\/abc/, ok(PLAYER_HTML)]]);
  const sources = createSources({ request: s.request });
  const { links, notes } = await resolvePlayLinks(sources, 'anime3rb', 'https://anime3rb.com/episode/1');
  assert.deepEqual(links.map(l => [l.url, l.kind, l.quality]), [
    ['https://cdn.vid3rb.com/v/720.mp4?sig=a&b=1', 'direct', 720],
    ['https://cdn.vid3rb.com/v/480.mp4', 'direct', 480]
  ]);
  for (const link of links) {
    assert.equal(link.headers.Referer, 'https://video.vid3rb.com/');
    assert.match(link.headers['User-Agent'], /Mozilla/);
  }
  assert.match(notes.join(' '), /premium/);
  assert.ok(!links.some(l => l.url.includes('1080')), 'جودة المشتركين لا تظهر');
  // صفحة المشغّل طُلبت بـ Referer الموقع وبالرابط المفكوك من الهروب.
  const playerCall = s.calls.find(c => c.url.includes('/player/abc'));
  assert.equal(playerCall.headers.Referer, 'https://anime3rb.com/');
  assert.equal(playerCall.url, 'https://video.vid3rb.com/player/abc?token=1&x=2');
});

test('Anime3rb: تحدّي Cloudflare يوقف المصدر دون محاولة تجاوزه، ولا يمسّ بقية المصادر', async () => {
  const blocked = site([[/./, { status: 403, headers: { 'cf-mitigated': 'challenge' }, data: 'Just a moment...' }]]);
  const sources = createSources({ request: blocked.request });
  const result = await resolvePlayLinks(sources, 'anime3rb', 'https://anime3rb.com/episode/1');
  assert.deepEqual(result.links, []);
  assert.match(result.notes[0], /لا يتجاوز/);
  assert.equal(blocked.calls.length, 1, 'طلب واحد فقط، بلا إعادة محاولة أو حل للتحدي');
  await assert.rejects(sources.anime3rb.links('https://anime3rb.com/episode/1'), SourceBlockedError);
  // مصدر آخر بعميله الخاص يعمل رغم حظر الأول.
  const pd = await createSources({ request: blocked.request }).animewitcher.resolve({ serverType: 'PD', originalUrl: 'https://pixeldrain.com/u/Abc_123', quality: '720p' });
  assert.equal(pd.url, 'https://pixeldrain.com/api/file/Abc_123');
});

test('Anime3rb: يرفض رابط حلقة من نطاق آخر', async () => {
  const s = site([]);
  const result = await resolvePlayLinks(createSources({ request: s.request }), 'anime3rb', 'https://evil.example/episode/1');
  assert.deepEqual(result.links, []);
  assert.equal(s.calls.length, 0);
});

const WIT = 'https://witanime.site';
function witanimeSite({ rateLimitAt = 0 } = {}) {
  let gates = 0;
  return site([
    [/\/watch\/anime\/1$/, ok('<meta name="csrf-token" content="CSRF1">')],
    [/\/watch\/anime\/1\/sources$/, ({ headers }) => headers['X-CSRF-TOKEN'] === 'CSRF1'
      ? ok(JSON.stringify({ players: { '720p': [{ token: 't1', label: 'Mega' }, { token: 't2', label: 'Other' }] }, downloads: { '480p': [{ token: 'd1', name: 'DL' }] } }))
      : { status: 419, headers: {}, data: '' }],
    [/stream-source\//, ok(JSON.stringify({}))],
    [/stream-gate\/(t\d)/, ({ url }) => {
      gates += 1;
      if (rateLimitAt && gates === rateLimitAt) return { status: 429, headers: {}, data: '' };
      return { status: 302, headers: { location: `https://embed.example/e/${url.split('/').pop()}` }, data: '' };
    }],
    [/download-source\//, ok('{}')],
    [/download-gate\/d1/, { status: 302, headers: { location: 'https://cdn.example/files/ep1.mp4' }, data: '' }]
  ]);
}

test('Witanime: يمر بالسلسلة كاملة (CSRF ← sources ← token ← gate) وينتهي برابط https مع Referer، والتضمين يبقى embed', async () => {
  const s = witanimeSite();
  const { links, notes } = await resolvePlayLinks(createSources({ request: s.request, ...noSleep }), 'witanime', WIT + '/watch/anime/1');
  assert.deepEqual(notes, []);
  assert.deepEqual(links.map(l => [l.url, l.kind]), [
    ['https://embed.example/e/t1', 'embed'],
    ['https://embed.example/e/t2', 'embed'],
    ['https://cdn.example/files/ep1.mp4', 'direct']
  ]);
  assert.equal(links[2].headers.Referer, WIT + '/');
  assert.ok(s.calls.filter(c => c.method === 'POST').every(c => c.headers['X-CSRF-TOKEN'] === 'CSRF1'));
  assert.ok(s.calls.filter(c => c.method === 'POST').every(c => c.body === ''), 'Witanime AJAX POST requests must send an explicit empty body');
});


test('Witanime: يفتح stream-source وgate داخل جلسة WebView نفسها بعد جلب بيانات Alpine', async () => {
  const s = site([
    [new RegExp('watch/anime/1, ok('<meta name="csrf-token" content="CSRF1">')],
    [new RegExp('/sources, { status: 404, headers: {}, data: 'Not Found' }]
  ]);
  let opened = '';
  const resolved = [];
  const w = createSources({
    request: s.request,
    ...noSleep,
    webViewSources: async url => {
      opened = url;
      return { csrfToken: 'WEB-CSRF', players: { '720p': [{ token: 'a'.repeat(64), label: 'Mega' }] }, downloads: { '480p': [{ token: 'b'.repeat(64), label: 'MediaFire' }] } };
    },
    webViewResolve: async args => {
      resolved.push(args);
      return { url: args.kind === 'stream' ? 'https://mega.nz/file/abc#key' : 'https://download123.mediafire.com/file.mp4' };
    }
  }).witanime;
  const result = await w.links(WIT + '/watch/anime/1');
  assert.equal(opened, WIT + '/watch/anime/1');
  assert.deepEqual(result.links.map(link => link.url), [
    'https://mega.nz/file/abc#key',
    'https://download123.mediafire.com/file.mp4'
  ]);
  assert.deepEqual(resolved.map(item => item.kind), ['stream', 'download']);
  assert.ok(resolved.every(item => item.csrfToken === 'WEB-CSRF'));
  assert.equal(s.calls.some(call => new RegExp('/(stream|download)-source/')/.test(call.url)), false,
    'لا يُعاد إرسال source من HTTP منفصل عن جلسة WebView');
});), ok('<meta name="csrf-token" content="CSRF1">')],
    [/\\/sources$/, { status: 404, headers: {}, data: 'Not Found' }]
  ]);
  let opened = '';
  const resolved = [];
  const w = createSources({
    request: s.request,
    ...noSleep,
    webViewSources: async url => {
      opened = url;
      return { csrfToken: 'WEB-CSRF', players: { '720p': [{ token: 'a'.repeat(64), label: 'Mega' }] }, downloads: { '480p': [{ token: 'b'.repeat(64), label: 'MediaFire' }] } };
    },
    webViewResolve: async args => {
      resolved.push(args);
      return { url: args.kind === 'stream' ? 'https://mega.nz/file/abc#key' : 'https://download123.mediafire.com/file.mp4' };
    }
  }).witanime;
  const result = await w.links(WIT + '/watch/anime/1');
  assert.equal(opened, WIT + '/watch/anime/1');
  assert.deepEqual(result.links.map(link => link.url), [
    'https://mega.nz/file/abc#key',
    'https://download123.mediafire.com/file.mp4'
  ]);
  assert.deepEqual(resolved.map(item => item.kind), ['stream', 'download']);
  assert.ok(resolved.every(item => item.csrfToken === 'WEB-CSRF'));
  assert.equal(s.calls.some(call => new RegExp('/(stream|download)-source/')/.test(call.url)), false,
    'لا يُعاد إرسال source من HTTP منفصل عن جلسة WebView');
});), { status: 404, headers: {}, data: 'Not Found' }]
  ]);
  let opened = '';
  const resolved = [];
  const w = createSources({
    request: s.request,
    ...noSleep,
    webViewSources: async url => {
      opened = url;
      return { csrfToken: 'WEB-CSRF', players: { '720p': [{ token: 'a'.repeat(64), label: 'Mega' }] }, downloads: { '480p': [{ token: 'b'.repeat(64), label: 'MediaFire' }] } };
    },
    webViewResolve: async args => {
      resolved.push(args);
      return { url: args.kind === 'stream' ? 'https://mega.nz/file/abc#key' : 'https://download123.mediafire.com/file.mp4' };
    }
  }).witanime;
  const result = await w.links(WIT + '/watch/anime/1');
  assert.equal(opened, WIT + '/watch/anime/1');
  assert.deepEqual(result.links.map(link => link.url), [
    'https://mega.nz/file/abc#key',
    'https://download123.mediafire.com/file.mp4'
  ]);
  assert.deepEqual(resolved.map(item => item.kind), ['stream', 'download']);
  assert.ok(resolved.every(item => item.csrfToken === 'WEB-CSRF'));
  assert.equal(s.calls.some(call => new RegExp('/(stream|download)-source/')/.test(call.url)), false,
    'لا يُعاد إرسال source من HTTP منفصل عن جلسة WebView');
});), ok('<meta name="csrf-token" content="CSRF1">')],
    [new RegExp('/sources, { status: 404, headers: {}, data: 'Not Found' }]
  ]);
  let opened = '';
  const resolved = [];
  const w = createSources({
    request: s.request,
    ...noSleep,
    webViewSources: async url => {
      opened = url;
      return { csrfToken: 'WEB-CSRF', players: { '720p': [{ token: 'a'.repeat(64), label: 'Mega' }] }, downloads: { '480p': [{ token: 'b'.repeat(64), label: 'MediaFire' }] } };
    },
    webViewResolve: async args => {
      resolved.push(args);
      return { url: args.kind === 'stream' ? 'https://mega.nz/file/abc#key' : 'https://download123.mediafire.com/file.mp4' };
    }
  }).witanime;
  const result = await w.links(WIT + '/watch/anime/1');
  assert.equal(opened, WIT + '/watch/anime/1');
  assert.deepEqual(result.links.map(link => link.url), [
    'https://mega.nz/file/abc#key',
    'https://download123.mediafire.com/file.mp4'
  ]);
  assert.deepEqual(resolved.map(item => item.kind), ['stream', 'download']);
  assert.ok(resolved.every(item => item.csrfToken === 'WEB-CSRF'));
  assert.equal(s.calls.some(call => new RegExp('/(stream|download)-source/')/.test(call.url)), false,
    'لا يُعاد إرسال source من HTTP منفصل عن جلسة WebView');
});), { status: 404, headers: {}, data: 'Not Found' }]
  ]);
  let opened = '';
  const resolved = [];
  const w = createSources({
    request: s.request,
    ...noSleep,
    webViewSources: async url => {
      opened = url;
      return { csrfToken: 'WEB-CSRF', players: { '720p': [{ token: 'a'.repeat(64), label: 'Mega' }] }, downloads: { '480p': [{ token: 'b'.repeat(64), label: 'MediaFire' }] } };
    },
    webViewResolve: async args => {
      resolved.push(args);
      return { url: args.kind === 'stream' ? 'https://mega.nz/file/abc#key' : 'https://download123.mediafire.com/file.mp4' };
    }
  }).witanime;
  const result = await w.links(WIT + '/watch/anime/1');
  assert.equal(opened, WIT + '/watch/anime/1');
  assert.deepEqual(result.links.map(link => link.url), [
    'https://mega.nz/file/abc#key',
    'https://download123.mediafire.com/file.mp4'
  ]);
  assert.deepEqual(resolved.map(item => item.kind), ['stream', 'download']);
  assert.ok(resolved.every(item => item.csrfToken === 'WEB-CSRF'));
  assert.equal(s.calls.some(call => new RegExp('/(stream|download)-source/')/.test(call.url)), false,
    'لا يُعاد إرسال source من HTTP منفصل عن جلسة WebView');
});
test('Witanime: يتوقف عند أول HTTP 429 ويعيد ما نجح قبله فقط', async () => {
  const s = witanimeSite({ rateLimitAt: 2 });
  const { links, notes } = await resolvePlayLinks(createSources({ request: s.request, ...noSleep }), 'witanime', WIT + '/watch/anime/1');
  assert.deepEqual(links.map(l => l.url), ['https://embed.example/e/t1']);
  assert.match(notes.join(' '), /429/);
  assert.equal(s.calls.filter(c => /stream-gate|download-gate/.test(c.url)).length, 2, 'لا طلبات بعد 429');
});

test('AnimeWitcher: PD وMF وMF2 مستقلة ورابطها النهائي مباشر، والأرشيف مرفوض', async () => {
  const mf = 'https://www.mediafire.com/file/xyz/ep.mp4/file';
  const s = site([[/mediafire\.com\/file\/xyz/, ok('<a id="downloadButton" href="https://download1234.mediafire.com/a/b/ep.mp4?k=1&amp;j=2">dl</a>')],
    [/mediafire\.com\/file\/zip/, ok('<a id="downloadButton" href="https://download1.mediafire.com/a/b/ep.zip">dl</a>')]]);
  const { animewitcher } = createSources({ request: s.request });
  const pd = await animewitcher.resolve({ serverType: 'pd', originalUrl: 'https://pixeldrain.com/u/Zed9', quality: '1080p' });
  const mf1 = await animewitcher.resolve({ serverType: 'MF', originalUrl: mf, quality: '720p' });
  const mf2 = await animewitcher.resolve({ serverType: 'MF2', originalUrl: mf, quality: '720p' });
  assert.equal(pd.url, 'https://pixeldrain.com/api/file/Zed9');
  assert.equal(mf1.url, 'https://download1234.mediafire.com/a/b/ep.mp4?k=1&j=2');
  assert.deepEqual([pd.serverCode, mf1.serverCode, mf2.serverCode], ['PD', 'MF', 'MF2']);
  assert.ok([pd, mf1, mf2].every(l => l.kind === 'direct'));
  await assert.rejects(animewitcher.resolve({ serverType: 'MF', originalUrl: 'https://www.mediafire.com/file/zip/x/file' }), /أرشيف/);
  await assert.rejects(animewitcher.resolve({ serverType: 'GF', originalUrl: 'https://gofile.io/d/x' }), /غير مدعوم/);
});


test('Witanime: finds the matching episode and returns only a Mega link with its fragment key intact', async () => {
  const mega = 'https://mega.nz/file/FileId_123#DecryptionKey_456';
  const s = site([
    [/\/search\?q=/, ok('<a href="/anime/sample-anime"><h3>Sample Anime</h3></a>')],
    [/\/anime\/sample-anime$/, ok('<div data-episode-list><a href="/watch/anime/1">الحلقة 1</a><a href="/watch/anime/2">الحلقة 2</a></div>')],
    [/\/watch\/anime\/1$/, ok('<meta name="csrf-token" content="CSRF1">')],
    [/\/watch\/anime\/1\/sources$/, ok(JSON.stringify({ players: { '720p': [{ token: 'mega-token', label: 'Mega' }] } }))],
    [/stream-source\//, ok('{}')],
    [/stream-gate\//, { status: 302, headers: { location: mega }, data: '' }]
  ]);
  const witanime = createSources({ request: s.request, ...noSleep }).witanime;
  const watchUrl = await witanime.findEpisodeUrl(['Sample Anime'], 1);
  assert.equal(watchUrl, WIT + '/watch/anime/1');
  const result = await witanime.links(watchUrl, { onlyMega: true });
  assert.equal(result.links.length, 1);
  assert.equal(result.links[0].url, mega);
  assert.equal(result.links[0].serverCode, 'WITANIME_MEGA');
  assert.equal(result.links[0].quality, 720);
  assert.ok(s.calls.some(call => call.url === mega || call.url.includes('/stream-gate/')));
});

test('Witanime: the /sources fallback is built from the final episode URL after a redirect (no 404 on a stale slug)', async () => {
  const mega = 'https://mega.nz/embed/FileId_123#DecryptionKey_456';
  const s = site([
    [/\/watch\/old-slug\/25$/, { status: 301, headers: { location: '/watch/new-slug/25/?utm=1' }, data: '' }],
    [/\/watch\/new-slug\/25\/\?utm=1$/, ok('<meta name="csrf-token" content="CSRF1">')],
    // Only the canonical route exists; the stale-slug route answers 404 like the real site did.
    [/\/watch\/new-slug\/25\/sources$/, ok(JSON.stringify({ players: { '720p': [{ token: 'mega-token', label: 'Mega' }] } }))],
    [/\/watch\/old-slug\/25\/sources$/, { status: 404, headers: {}, data: 'Not Found' }],
    [/stream-source\//, ok('{}')],
    [/stream-gate\//, { status: 302, headers: { location: mega }, data: '' }]
  ]);
  const { links } = await createSources({ request: s.request, ...noSleep }).witanime.links(WIT + '/watch/old-slug/25', { onlyMega: true });
  assert.equal(links.length, 1);
  assert.equal(links[0].url, mega);
  assert.equal(links[0].serverCode, 'WITANIME_MEGA');
  const post = s.calls.find(c => c.method === 'POST' && /\/sources$/.test(c.url));
  assert.equal(post.url, WIT + '/watch/new-slug/25/sources');
  assert.equal(post.headers.Referer, WIT + '/watch/new-slug/25/?utm=1');
});

test('Witanime: retries the canonical /sources route when the advertised endpoint returns 404', async () => {
  const s = site([
    [/\/watch\/anime\/1$/, ok('<meta name="csrf-token" content="CSRF1"><script>const cfg={sourcesUrl:"/api/old-episode/sources"}</script>')],
    [/\/api\/old-episode\/sources$/, { status: 404, headers: {}, data: 'Not Found' }],
    [/\/watch\/anime\/1\/sources$/, ok(JSON.stringify({ players: {} }))]
  ]);
  const result = await createSources({ request: s.request, ...noSleep }).witanime.links(WIT + '/watch/anime/1');
  assert.deepEqual(result.links, []);
  const posts = s.calls.filter(call => call.method === 'POST');
  assert.deepEqual(posts.map(call => call.url), [
    WIT + '/api/old-episode/sources',
    WIT + '/watch/anime/1/sources'
  ]);
  assert.ok(posts.every(call => call.headers['X-CSRF-TOKEN'] === 'CSRF1'));
  assert.ok(posts.every(call => call.body === ''));
});

test('Witanime: keeps POST when the sources endpoint redirects to its canonical URL', async () => {
  const s = site([
    [/\/watch\/anime\/1$/, ok('<meta name="csrf-token" content="CSRF1">')],
    [/\/watch\/anime\/1\/sources$/, { status: 302, headers: { location: '/watch/anime/1/sources/' }, data: '' }],
    [/\/watch\/anime\/1\/sources\/$/, ok(JSON.stringify({ players: {} }))]
  ]);
  const result = await createSources({ request: s.request, ...noSleep }).witanime.links(WIT + '/watch/anime/1');
  assert.deepEqual(result.links, []);
  const posts = s.calls.filter(call => call.method === 'POST');
  assert.deepEqual(posts.map(call => call.url), [
    WIT + '/watch/anime/1/sources',
    WIT + '/watch/anime/1/sources/'
  ]);
  assert.ok(posts.every(call => call.headers['X-CSRF-TOKEN'] === 'CSRF1'));
});

test('Witanime: an explicit sourcesUrl declared by the page is still preferred over the fallback', async () => {
  const s = site([
    [/\/watch\/anime\/1$/, ok('<meta name="csrf-token" content="CSRF1"><script>x={sourcesUrl:"\\/api\\/ep\\/9\\/sources"}</script>')],
    [/\/api\/ep\/9\/sources$/, ok(JSON.stringify({ players: {} }))]
  ]);
  const result = await createSources({ request: s.request, ...noSleep }).witanime.links(WIT + '/watch/anime/1');
  assert.deepEqual(result.links, []);
  assert.equal(s.calls.find(c => c.method === 'POST').url, WIT + '/api/ep/9/sources');
});
