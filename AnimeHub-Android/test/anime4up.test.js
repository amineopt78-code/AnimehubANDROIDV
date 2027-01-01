import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { createAnime4up, episodeNumber, seasonOf } from '../src/sources/anime4up.js';
import { createPlayerResolver, md5, PLAYER_UA } from '../src/sources/anime4up-extractors.js';
import { createHttp } from '../src/sources/http.js';
import { normalizePlayLink, chooseRoute } from '../src/playback.js';

// IMPORTANT: these tests run against scripted pages built from the structure the reference provider
// (re-3arabi) reads. They prove the parsing/decoding logic, NOT that the live sites still serve this
// structure. No live site was contacted.

function site(routes) {
  const calls = [];
  const request = async ({ method, url, headers, body }) => {
    calls.push({ method, url, headers, body });
    for (const [pattern, handler] of routes) {
      if (pattern.test(url)) return typeof handler === 'function' ? handler({ method, url, headers, body }) : handler;
    }
    return { status: 404, headers: {}, data: '' };
  };
  return { request, calls };
}
const ok = (data, url) => ({ status: 200, headers: {}, data, ...(url ? { url } : {}) });
const H = 'https://animee4up.com';

const card = (href, title) => `<div class="anime-card-themex"><div class="anime-card-title"><h3><a href="${href}">${title}</a></h3></div></div>`;
const searchPage = cards => `<html><body><div class="anime-grid">${cards.join('')}</div><a href="${H}/anime-genre/action/">Action</a></body></html>`;
const animePage = (first, eps = '') => `<h1 class="anime-details-title">x</h1><a class="anime-first-ep" href="${first}">first</a><div id="episodesList">${eps}</div>`;
const sidebar = items => `<ul class="all-episodes-list">${items.map(([href, name]) => `<li><a href="${href}">${name}</a></li>`).join('')}</ul>`;

test('episodeNumber وseasonOf: تسميات وأرقام مختلفة', () => {
  assert.equal(episodeNumber('الحلقة 5', 'https://x/episode/a-b-5/'), 5);
  assert.equal(episodeNumber('Attack 2 الحلقة 12', 'https://x/episode/attack-2-episode-12/'), 12);
  assert.equal(episodeNumber('', 'https://x/episode/one-piece-episode-1100/'), 1100);
  assert.equal(episodeNumber('', 'https://x/episode/%D8%A7%D9%84%D8%AD%D9%84%D9%82%D8%A9-7/'), 7);
  assert.equal(episodeNumber('حلقة 3', 'https://x/episode/some-show-season-2/'), 3, 'رقم الموسم في الرابط لا يُعدّ رقم حلقة');
  assert.equal(episodeNumber('12', 'https://x/episode/whatever/'), 12);
  assert.equal(seasonOf('Jujutsu Kaisen 2nd Season'), 2);
  assert.equal(seasonOf('جوجوتسو كايسن الموسم الثاني'), 2);
  assert.equal(seasonOf('Overlord IV'), 4);
  assert.equal(seasonOf('Mob Psycho 100'), 1);
  assert.equal(seasonOf('One Piece'), 1);
});

test('البحث: عدة أنميات مختلفة تُطابق كلٌّ على صفحتها وحلقتها', async () => {
  const shows = [
    ['Jujutsu Kaisen', 'jujutsu-kaisen', 3],
    ['Bleach', 'bleach', 10],
    ['Kaguya-sama: Love is War', 'kaguya-sama-love-is-war', 1]
  ];
  const routes = [];
  for (const [title, slug] of shows) {
    const query = new URLSearchParams({ s: title }).toString().slice(2).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    routes.push([new RegExp('[?&]s=' + query + '$'), () => ok(searchPage([card(`${H}/anime/other-thing/`, 'Other Thing'), card(`${H}/anime/${slug}/`, title)]))]);
    routes.push([new RegExp(`/anime/${slug}/$`), ok(animePage(`${H}/episode/${slug}-episode-1/`))]);
    routes.push([new RegExp(`/episode/${slug}-episode-1/$`), ok(sidebar([1, 2, 3, 10].map(n => [`${H}/episode/${slug}-episode-${n}/`, `الحلقة ${n}`])))]);
  }
  const s = site(routes);
  const a4 = createAnime4up({ request: s.request });
  for (const [title, slug, ep] of shows) {
    assert.equal(await a4.findEpisodeUrl([title], ep), `${H}/episode/${slug}-episode-${ep}/`, title);
  }
});

test('البحث: الموسم لا يُخلط مع الموسم الأول، ويُجرَّب المرشّح التالي عند غياب الحلقة', async () => {
  const s = site([
    [/\?s=/, ok(searchPage([card(`${H}/anime/x/`, 'Show X'), card(`${H}/anime/x-2/`, 'Show X الموسم الثاني')]))],
    [/\/anime\/x-2\/$/, ok(animePage(`${H}/episode/x-2-1/`))],
    [/\/episode\/x-2-1\/$/, ok(sidebar([[`${H}/episode/x-2-1/`, 'الحلقة 1'], [`${H}/episode/x-2-2/`, 'الحلقة 2']]))],
    [/\/anime\/x\/$/, ok(animePage(`${H}/episode/x-1/`))],
    [/\/episode\/x-1\/$/, ok(sidebar([[`${H}/episode/x-1/`, 'الحلقة 1'], [`${H}/episode/x-2-ep/`, 'الحلقة 2']]))]
  ]);
  const a4 = createAnime4up({ request: s.request });
  assert.equal(await a4.findEpisodeUrl(['Show X 2nd Season', 'Show X Season 2'], 2), `${H}/episode/x-2-2/`);
  assert.ok(!s.calls.some(c => /\/anime\/x\/$/.test(c.url)), 'صفحة الموسم الأول لم تُفتح أصلًا');
  // موسم أول: لا يُختار الموسم الثاني.
  assert.equal(await a4.findEpisodeUrl(['Show X'], 2), `${H}/episode/x-2-ep/`);
});

test('البحث: تخطّي المرشّح الذي لا يحوي الحلقة واستخدام التالي', async () => {
  const s = site([
    [/\?s=/, ok(searchPage([card(`${H}/anime/y-a/`, 'Show Y'), card(`${H}/anime/y-b/`, 'Show Y')]))],
    [/\/anime\/y-a\/$/, ok(animePage(`${H}/episode/ya-1/`))],
    [/\/episode\/ya-1\/$/, ok(sidebar([[`${H}/episode/ya-1/`, 'الحلقة 1']]))],
    [/\/anime\/y-b\/$/, ok(animePage(`${H}/episode/yb-1/`))],
    [/\/episode\/yb-1\/$/, ok(sidebar([[`${H}/episode/yb-1/`, 'الحلقة 1'], [`${H}/episode/yb-13/`, 'الحلقة 13']]))]
  ]);
  assert.equal(await createAnime4up({ request: s.request }).findEpisodeUrl(['Show Y'], 13), `${H}/episode/yb-13/`);
});

test('البحث: HTTP 404 يظهر كخطأ واضح، وعدم وجود نتيجة يعطي نتيجة فارغة لا وهمية', async () => {
  const dead = site([[/./, { status: 404, headers: {}, data: '' }]]);
  await assert.rejects(createAnime4up({ request: dead.request }).findEpisodeUrl(['Anything'], 1), /HTTP 404/);
  const empty = site([[/\?s=/, ok(searchPage([card(`${H}/anime/unrelated/`, 'Totally Unrelated')]))]]);
  assert.equal(await createAnime4up({ request: empty.request }).findEpisodeUrl(['Bleach'], 1), '');
});

test('تغيّر الدومين: يُتبع تحويل الموقع نفسه، والطلبات اللاحقة وendpoint الحلقة تذهب للمضيف الحيّ', async () => {
  const N = 'https://moved.example.test';
  const s = site([
    [/animee4up\.com\/\?s=/, ok(searchPage([card(`${N}/anime/z/`, 'Show Z')]), `${N}/?s=Show%20Z`)],
    [/moved\.example\.test\/anime\/z\/$/, ok(animePage(`${N}/episode/z-1/`))],
    [/moved\.example\.test\/episode\/z-1\/$/, ok(sidebar([[`${N}/episode/z-1/`, 'الحلقة 1']]))]
  ]);
  const a4 = createAnime4up({ request: s.request });
  assert.equal(await a4.findEpisodeUrl(['Show Z'], 1), `${N}/episode/z-1/`);
  assert.ok(s.calls.slice(1).every(c => c.url.startsWith(N)), 'لا طلبات إضافية للدومين القديم');
});

test('تحويل إلى موقع لا يشبه Anime4up لا يُعتمد كموقع', async () => {
  const s = site([[/animee4up\.com\/\?s=/, ok('<html>parked domain</html>', 'https://ads.example.test/parked')]]);
  const a4 = createAnime4up({ request: s.request });
  assert.equal(await a4.findEpisodeUrl(['Bleach'], 1), '');
  assert.ok(s.calls.every(c => c.url.startsWith(H)));
});

// ---------------- players ----------------
const rot13 = s => s.replace(/[a-zA-Z]/g, c => { const b = c <= 'Z' ? 65 : 97; return String.fromCharCode((c.charCodeAt(0) - b + 13) % 26 + b); });
function encodeVoe(obj) {
  const a = Buffer.from(JSON.stringify(obj), 'utf8').toString('base64');
  const rev = [...a].reverse().join('');
  const shifted = [...rev].map(c => String.fromCharCode(c.charCodeAt(0) + 3)).join('');
  const b = Buffer.from(shifted, 'latin1').toString('base64');
  return rot13(b.slice(0, 7) + '@$^^' + b.slice(7));
}
const voePage = obj => `<html><script type="application/json">["${encodeVoe(obj)}"]</script></html>`;
function cryptoJsEncrypt(text, pass) {
  const salt = crypto.randomBytes(8), iv = crypto.randomBytes(16);
  let d = Buffer.alloc(0), block = Buffer.alloc(0);
  while (d.length < 48) { block = crypto.createHash('md5').update(Buffer.concat([block, Buffer.from(pass), salt])).digest(); d = Buffer.concat([d, block]); }
  const c = crypto.createCipheriv('aes-256-cbc', d.subarray(0, 32), iv);
  return JSON.stringify({ ct: Buffer.concat([c.update(text, 'utf8'), c.final()]).toString('base64'), iv: iv.toString('hex'), s: salt.toString('hex') });
}
const vidstackHex = obj => { const c = crypto.createCipheriv('aes-128-cbc', Buffer.from('kiemtienmua911ca'), Buffer.from('1234567890oiuytr')); return Buffer.concat([c.update(JSON.stringify(obj)), c.final()]).toString('hex'); };
const inertiaShell = version => `<html><div id="app" data-page="${JSON.stringify({ component: 'x', version }).replace(/"/g, '&quot;')}"></div></html>`;

function resolverFor(routes) {
  const s = site(routes);
  const http = createHttp(s.request, { userAgent: 'test-ua', finalUrlFromTransport: true });
  return { ...s, players: createPlayerResolver({ http }) };
}

test('md5 المحلي يطابق crypto لقيم متعددة الأطوال', () => {
  for (const n of [0, 1, 55, 56, 63, 64, 65, 200]) {
    const buf = crypto.randomBytes(n);
    assert.equal(Buffer.from(md5(buf)).toString('hex'), crypto.createHash('md5').update(buf).digest('hex'), 'len ' + n);
  }
});

test('VOE: يفك الحمولة ويُنتج HLS فعليًا بترويسات Referer وOrigin، ولا يُرجع صفحة المشغّل', async () => {
  const r = resolverFor([[/voe\.sx\/e\/abc123/, ok(voePage({ source: 'https://cdn.voe.test/master.m3u8?t=1' }))]]);
  const out = await r.players.resolve('https://voe.sx/abc123', { label: 'VOE', referer: `${H}/episode/e/` });
  assert.equal(out.links.length, 1);
  const link = out.links[0];
  assert.equal(link.url, 'https://cdn.voe.test/master.m3u8?t=1');
  assert.equal(link.kind, 'hls');
  assert.equal(link.headers.Referer, 'https://voe.sx/');
  assert.equal(link.headers.Origin, 'https://voe.sx');
  assert.ok(!out.links.some(l => l.url.includes('/e/abc123')));
  assert.equal(r.calls[0].headers['User-Agent'], PLAYER_UA);
  // MP4 مباشر عندما لا يوجد source
  const r2 = resolverFor([[/voe\.sx\/e\/q/, ok(voePage({ direct_access_url: 'https://cdn.voe.test/v.mp4' }))]]);
  const o2 = await r2.players.resolve('https://voe.sx/e/q', { label: 'VOE' });
  assert.deepEqual(o2.links.map(l => [l.url, l.kind]), [['https://cdn.voe.test/v.mp4', 'direct']]);
  // صفحة بلا حمولة: خطأ واضح بدل رابط زائف
  const r3 = resolverFor([[/voe\.sx/, ok('<html>deleted</html>')]]);
  const o3 = await r3.players.resolve('https://voe.sx/e/q', { label: 'VOE' });
  assert.deepEqual(o3.links, []);
  assert.match(o3.notes.join(' '), /VOE/);
});

test('OK.ru: يقرأ data-options ويُنتج HLS وملفات بجودها', async () => {
  const meta = { hlsManifestUrl: 'https://vd1.okcdn.test/video.m3u8', videos: [{ name: 'hd', url: 'https://vd1.okcdn.test/hd?type=3' }, { name: 'sd', url: 'https://vd1.okcdn.test/sd?type=2' }] };
  const opts = JSON.stringify({ flashvars: { metadata: JSON.stringify(meta) } }).replace(/"/g, '&quot;');
  const r = resolverFor([[/ok\.ru\/videoembed\/123/, ok(`<div data-options="${opts}"></div>`)]]);
  const out = await r.players.resolve('https://ok.ru/video/123', { label: 'OK.ru', referer: `${H}/e/` });
  assert.deepEqual(out.links.map(l => [l.kind, l.quality]), [['hls', null], ['direct', 720], ['direct', 480]]);
  assert.ok(out.links.every(l => l.headers.Referer === 'https://ok.ru/'));
  assert.equal(r.calls[0].headers.Referer, 'https://ok.ru/');
  // روابط OK.ru بلا امتداد ملف تبقى صالحة لأن النوع يُحدَّد صراحة، وتمرّ من مُعرِّف التشغيل
  const playable = normalizePlayLink(out.links[1]);
  assert.equal(playable.kind, 'direct');
  assert.equal(chooseRoute(playable, { headerProxy: true }).route, 'proxy');
});

test('MegaMax / MegaMax 2: قائمة المرايا ثم Vidstack (مشفّر) وقناة leech (CryptoJS) — روابط وسائط فعلية', async () => {
  const mirrors = { props: { streams: { data: [
    { label: '1080p', resolution: '1920x1080', mirrors: [{ link: 'https://megamax.rpmplay.me/#vid1', driver: 'RPMShare' }] },
    { label: '720p', resolution: '1280x720', mirrors: [{ link: '//megamax.me/e/leech1', driver: 'MegaMax 2' }] }
  ] } } };
  const leechSources = cryptoJsEncrypt(JSON.stringify([{ file: 'https://cdn.mm.test/leech/index.m3u8', label: '720p', type: 'application/x-mpegURL' }]), 'k7v2m4x9bqwpnj6t');
  const r = resolverFor([
    [/share4max\.com\/files\/abc/, ({ headers }) => headers['X-Inertia'] ? ok(JSON.stringify(mirrors)) : ok(inertiaShell('v-mirror'))],
    [/megamax\.rpmplay\.me\/api\/v1\/video\?id=vid1/, ok(vidstackHex({ source: ['https://edge.rpm.test/vid1/master.m3u8'] }))],
    [/megamax\.me\/e\/leech1/, ({ headers }) => headers['X-Inertia'] ? ok(JSON.stringify({ props: { streams: { data: leechSources } } })) : ok(inertiaShell('v-leech'))],
    [/megamax\.me\/d\/leech1/, ok('<html>no attachments</html>')]
  ]);
  const out = await r.players.resolve('https://share4max.com/files/abc', { label: 'MegaMax', referer: `${H}/episode/e/` });
  assert.deepEqual(out.links.map(l => [l.url, l.kind, l.quality]), [
    ['https://edge.rpm.test/vid1/master.m3u8', 'hls', 1080],
    ['https://cdn.mm.test/leech/index.m3u8', 'hls', 720]
  ], out.notes.join(' | '));
  assert.equal(out.links[0].headers.Referer, 'https://megamax.rpmplay.me/');
  assert.equal(out.links[0].headers.Origin, 'https://megamax.rpmplay.me');
  assert.equal(out.links[1].headers.Referer, 'https://megamax.me/');
  // طلب الجزء الجزئي يحمل إصدار Inertia والمكوّن الصحيح
  const partial = r.calls.find(c => c.url.includes('share4max.com') && c.headers['X-Inertia']);
  assert.equal(partial.headers['X-Inertia-Version'], 'v-mirror');
  assert.equal(partial.headers['X-Inertia-Partial-Component'], 'files/mirror/video');
  assert.equal(partial.headers.Referer, `${H}/episode/e/`);
});

test('Ouqload: غير مدعوم في المرجع، يُعرض خطأ صريح بلا أي طلب شبكة ولا رابط مخترع', async () => {
  const r = resolverFor([[/./, ok('should not be requested')]]);
  const out = await r.players.resolve('https://ouqload.com/embed-abc.html', { label: 'Ouqload', referer: H });
  assert.deepEqual(out.links, []);
  assert.match(out.notes[0], /Ouqload غير مدعوم/);
  assert.equal(r.calls.length, 0);
});

test('مشغّل غير معروف بلا رابط وسائط: لا روابط، وملاحظة واضحة (صفحة المشغّل ليست فيديو)', async () => {
  const r = resolverFor([[/unknown-host\.test/, ok('<html><iframe src="/x"></iframe></html>')]]);
  const out = await r.players.resolve('https://unknown-host.test/embed/1', { label: 'Mystery', referer: H });
  assert.deepEqual(out.links, []);
  assert.match(out.notes[0], /غير مدعوم/);
});

test('مشغّل Anime4up الداخلي (streamUrl) ما زال يعمل كما كان', async () => {
  const r = resolverFor([[/vnx\.test\/player\/1/, ok(`<script>let streamUrl = "https://cdn.vnx.test/a/index.m3u8";</script>`)]]);
  const out = await r.players.resolve('https://vnx.test/player/1', { label: 'VnxPlayer', referer: H });
  assert.deepEqual(out.links.map(l => [l.url, l.kind, l.headers.Referer, l.headers.Origin]), [['https://cdn.vnx.test/a/index.m3u8', 'hls', 'https://vnx.test/', 'https://vnx.test']]);
});

// ---------------- full flow: episode page -> servers ----------------
test('links(): كل السيرفرات تمرّ عبر endpoint الحلقة على المضيف الحيّ، وفشل سيرفر لا يُسقط البقية', async () => {
  const EP = `${H}/episode/show-1/`;
  const li = (id, name) => `<li data-watch="${id}"><span class="watch-server-name">${name}</span></li>`;
  const plays = { t1: 'https://voe.sx/e/abc', t2: 'https://ok.ru/video/9', t3: 'https://ouqload.com/embed-x.html', t4: 'https://mega.nz/embed/AAA#key', t5: 'https://voe.sx/e/broken' };
  const s = site([
    [/\/episode\/show-1\/$/, ok(`<div id="ep-comments" data-ep="777"></div><ul id="episode-servers">${li('t1', 'VOE')}${li('t2', 'OK.ru')}${li('t3', 'Ouqload')}${li('t4', 'Mega')}${li('t5', 'VOE 2')}${li('t6', 'Dead')}</ul>`)],
    [/a4sl_media=1/, ({ body }) => {
      const id = new URLSearchParams(body).get('id');
      if (id === 't6') return { status: 404, headers: {}, data: '' };
      return ok(JSON.stringify({ play: plays[id] }));
    }],
    [/voe\.sx\/e\/abc/, ok(voePage({ source: 'https://cdn.voe.test/m.m3u8' }))],
    [/voe\.sx\/e\/broken/, ok('<html>gone</html>')],
    [/ok\.ru\/videoembed\/9/, ok(`<div data-options="${JSON.stringify({ flashvars: { metadata: { videos: [{ name: 'full', url: 'https://vd.okcdn.test/f' }] } } }).replace(/"/g, '&quot;')}"></div>`)]
  ]);
  const a4 = createAnime4up({ request: s.request });
  const { links, notes } = await a4.links(EP);
  assert.deepEqual(links.map(l => [l.label, l.url, l.kind, l.serverCode]).sort(), [
    ['OK.ru [full]', 'https://vd.okcdn.test/f', 'direct', 'ANIME4UP'],
    ['VOE', 'https://cdn.voe.test/m.m3u8', 'hls', 'ANIME4UP'],
    ['Mega', 'https://mega.nz/embed/AAA#key', 'embed', 'MEGA']
  ].sort());
  const text = notes.join(' | ');
  assert.match(text, /Ouqload غير مدعوم/);
  assert.match(text, /VOE 2/);
  assert.match(text, /Dead: تعذر حل السيرفر \(HTTP 404\)/);
  const post = s.calls.find(c => c.method === 'POST');
  assert.equal(post.url, `${EP}?a4sl_media=1`);
  assert.equal(post.headers.Origin, H);
  assert.equal(post.headers.Referer, EP);
  assert.equal(post.headers['X-Requested-With'], 'XMLHttpRequest');
  assert.equal(new URLSearchParams(post.body).get('ep'), '777');
});

test('links(): HTTP 429 من endpoint يوقف بقية الطلبات برسالة واضحة', async () => {
  const EP = `${H}/episode/show-2/`;
  const s = site([
    [/\/episode\/show-2\/$/, ok(`<div id="ep-comments" data-ep="5"></div><li data-watch="a"><span class="watch-server-name">A</span></li>`)],
    [/a4sl_media=1/, { status: 429, headers: {}, data: '' }]
  ]);
  const { links, notes } = await createAnime4up({ request: s.request }).links(EP);
  assert.deepEqual(links, []);
  assert.match(notes.join(' '), /429/);
});
test('مستخرجات Anime4up الإضافية: استخراج مصادر HTML5 المباشرة فقط مع Referer، دون إرجاع صفحة المشغّل', async () => {
  const hosts = ['krakenfiles.com', 'www.mp4upload.com', 'lulustream.com', 'streamhg.com', 'streamwish.to', 'mixdrop.ag', 'earnvids.com', 'morencius.com'];
  for (const [index, host] of hosts.entries()) {
    const media = `https://cdn.test/${index}.m3u8?token=ok`;
    const r = resolverFor([[new RegExp(host.replace(/[.*+?^${}()|[\]\\\\]/g, '\\\\$&')), ok(`<html><video controls><source src="${media}" type="application/x-mpegURL"></video></html>`)]]);
    const out = await r.players.resolve(`https://${host}/embed/${index}`, { label: host, referer: `${H}/episode/e/` });
    assert.deepEqual(out.links.map(link => [link.url, link.kind]), [[media, 'hls']], host);
    assert.equal(out.links[0].headers.Referer, `https://${host}/`, host);
    assert.ok(!out.links[0].url.includes('/embed/'), host);
  }
});

test('مستخرج HTML5 يرفض HTTP وروابط صفحات المشغّل وiframe', async () => {
  const r = resolverFor([[/krakenfiles\.com/, ok('<iframe src="https://other.test/player"></iframe><video src="http://cdn.test/file.mp4"></video>')]]);
  const out = await r.players.resolve('https://krakenfiles.com/embed/blocked', { label: 'KrakenFiles', referer: H });
  assert.deepEqual(out.links, []);
  assert.match(out.notes.join(' '), /لم يظهر رابط وسائط مباشر/);
});
