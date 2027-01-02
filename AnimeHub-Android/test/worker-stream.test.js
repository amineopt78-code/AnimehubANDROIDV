// وسيط بث PD/MF/MF2: الـ Worker الحقيقي مع SQLite مكان D1، والمصدر مُحاكى بـ fetch.
// لا اتصال حقيقي بـ Pixeldrain أو MediaFire: هذه اختبارات منطق، لا تثبت أن ملفاً حقيقياً يعمل.
import nodeTest from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import worker, { dedupeWitcherServers, isAllowedFileHost, selectGoFileVideo } from '../../server/worker/worker.js';

const sqlite = await import('node:sqlite').catch(() => null);
const test = (name, fn) => nodeTest(name, { skip: !sqlite && 'يتطلب node:sqlite (Node 22)' }, fn);
const schema = readFileSync(new URL('../../server/worker/schema.sql', import.meta.url), 'utf8');

function d1() {
  const sql = new sqlite.DatabaseSync(':memory:');
  sql.exec(schema);
  const statement = (query, args = []) => ({
    bind: (...next) => statement(query, next),
    first: async () => sql.prepare(query).get(...args) || null,
    all: async () => ({ results: sql.prepare(query).all(...args) }),
    run: async () => sql.prepare(query).run(...args),
    exec: () => sql.prepare(query).run(...args)
  });
  return { sql, env: { DB: { prepare: query => statement(query), batch: async list => list.map(s => s.exec()) } } };
}

const PD_PAGE = 'https://pixeldrain.com/u/AbCd1234';
const MF_PAGE = 'https://www.mediafire.com/file/abc123/ep1.mp4/file';
function seed(sql, { type, url, quality = '1080p', resolved = null, resolvedAt = null }) {
  const now = new Date().toISOString();
  sql.prepare('INSERT INTO episode_servers (anime_id,episode_number,server_type,quality,original_url,resolved_url,resolved_at,anime_path,source_episode_id,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)')
    .run(7, 3, type, quality, url, resolved, resolvedAt, 'p', 'e', now, now);
}
const stream = (env, query = {}, init = {}) => {
  const params = new URLSearchParams({ animeId: '7', episode: '3', serverType: 'PD', quality: '1080p', ...query });
  return worker.fetch(new Request('https://w.test/v1/episode-servers/stream?' + params, init), env);
};
const BODY = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);

// يحاكي المصادر. handlers: دالة (url, init) => Response، وتُسجل كل الطلبات.
async function withUpstream(handler, run) {
  const real = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(typeof input === 'string' ? input : input.url);
    const headers = new Headers(init.headers || {});
    calls.push({ url: url.href, method: init.method || 'GET', range: headers.get('Range'), redirect: init.redirect });
    return handler(url, { method: init.method || 'GET', headers });
  };
  try { await run(calls); } finally { globalThis.fetch = real; }
}
const ranged = (headers, type = 'video/mp4') => {
  const range = headers.get('Range')?.match(/^bytes=(\d*)-(\d*)$/);
  if (!range) return new Response(BODY, { status: 200, headers: { 'Content-Type': type, 'Content-Length': '10', 'Accept-Ranges': 'bytes' } });
  const from = Number(range[1] || 0), to = Number(range[2] || 9);
  return new Response(BODY.slice(from, to + 1), { status: 206, headers: { 'Content-Type': type, 'Content-Range': `bytes ${from}-${to}/10`, 'Content-Length': String(to - from + 1), 'Accept-Ranges': 'bytes' } });
};

test('قائمة النطاقات: Pixeldrain وفروعه، وdownloadN.mediafire.com فقط', () => {
  for (const host of ['pixeldrain.com', 'www.pixeldrain.com', 'cdn.pixeldrain.net', 'pixeldrain.dev', 'pixeldra.in']) assert.equal(isAllowedFileHost('PD', host), true, host);
  for (const host of ['pixeldrain.com.evil.example', 'evilpixeldrain.com', 'example.com', '127.0.0.1', 'www.mediafire.com']) assert.equal(isAllowedFileHost('PD', host), false, host);
  for (const host of ['download1.mediafire.com', 'download2390.mediafire.com']) assert.equal(isAllowedFileHost('MF', host), true, host);
  for (const host of ['www.mediafire.com', 'mediafire.com', 'download.mediafire.com.evil.example', 'pixeldrain.com']) assert.equal(isAllowedFileHost('MF2', host), false, host);
});

test('PD: رابط صالح يُبث بـ 200 ونوع فيديو، دون Range مزيف', () => withUpstream(url => ranged(new Headers()), async calls => {
  const { sql, env } = d1(); seed(sql, { type: 'PD', url: PD_PAGE });
  const response = await stream(env);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('Content-Type'), 'video/mp4');
  assert.equal(response.headers.get('Content-Length'), '10');
  assert.equal(response.headers.get('Access-Control-Allow-Origin'), '*');
  assert.deepEqual(new Uint8Array(await response.arrayBuffer()), BODY);
  assert.equal(calls[0].url, 'https://pixeldrain.com/api/file/AbCd1234');
  assert.equal(calls[0].redirect, 'manual');
  // الرابط المحلول يُحفظ في D1 للطلبات التالية.
  assert.equal(sql.prepare('SELECT resolved_url FROM episode_servers').get().resolved_url, 'https://pixeldrain.com/api/file/AbCd1234');
}));

test('PD: طلب Range يصل إلى المصدر ويرجع 206 مع Content-Range', () => withUpstream((url, init) => ranged(init.headers), async calls => {
  const { sql, env } = d1(); seed(sql, { type: 'PD', url: PD_PAGE });
  const response = await stream(env, {}, { headers: { Range: 'bytes=2-5' } });
  assert.equal(response.status, 206);
  assert.equal(response.headers.get('Content-Range'), 'bytes 2-5/10');
  assert.equal(calls[0].range, 'bytes=2-5');
  assert.deepEqual([...new Uint8Array(await response.arrayBuffer())], [3, 4, 5, 6]);
  // Range بصيغة غير مدعومة لا يمرر للمصدر.
  const bad = await stream(env, {}, { headers: { Range: 'bytes=0-1,5-6' } });
  assert.equal(bad.status, 200);
  assert.equal(calls[1].range, null);
}));

test('PD: Redirect إلى CDN ضمن النطاقات المسموحة يعمل، وإلى نطاق خارجي يُرفض دون طلبه', async () => {
  await withUpstream((url, init) => url.hostname === 'pixeldrain.com'
    ? new Response(null, { status: 302, headers: { Location: 'https://cdn.pixeldrain.net/x/video.mkv' } })
    : ranged(init.headers, 'application/octet-stream'), async calls => {
    const { sql, env } = d1(); seed(sql, { type: 'PD', url: PD_PAGE });
    const response = await stream(env);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('Content-Type'), 'application/octet-stream', 'MKV لا يوسم بنوع قد يرفضه WebView');
    assert.deepEqual(calls.map(c => new URL(c.url).hostname), ['pixeldrain.com', 'cdn.pixeldrain.net']);
  });
  await withUpstream(() => new Response(null, { status: 302, headers: { Location: 'http://169.254.169.254/latest' } }), async calls => {
    const { sql, env } = d1(); seed(sql, { type: 'PD', url: PD_PAGE });
    const response = await stream(env);
    const body = await response.json();
    assert.equal(response.status, 502);
    assert.equal(body.stage, 'redirect');
    assert.equal(calls.length, 1, 'لم يُطلب النطاق المرفوض');
  });
});

test('MF/MF2: صفحة MediaFire ثم رابط التنزيل النهائي، ونطاق تنزيل مختلف', async () => {
  for (const [type, host] of [['MF', 'download1234.mediafire.com'], ['MF2', 'download77.mediafire.com']]) {
    await withUpstream((url, init) => url.hostname.startsWith('download') ? ranged(init.headers)
      : new Response(`<html><a id="downloadButton" href="https://${host}/abc/ep1.mp4">Download</a></html>`, { status: 200, headers: { 'Content-Type': 'text/html' } }), async calls => {
      const { sql, env } = d1(); seed(sql, { type, url: MF_PAGE });
      const response = await stream(env, { serverType: type }, { headers: { Range: 'bytes=0-3' } });
      assert.equal(response.status, 206, type);
      assert.deepEqual(calls.map(c => new URL(c.url).hostname), ['www.mediafire.com', host]);
      assert.equal(calls[1].range, 'bytes=0-3');
      assert.equal(sql.prepare('SELECT resolved_url FROM episode_servers').get().resolved_url, `https://${host}/abc/ep1.mp4`);
    });
  }
});

test('MF: تحويل MediaFire عبر Location ثم تنزيل مباشر', () => withUpstream((url, init) => {
  if (url.pathname.startsWith('/file/')) return new Response(null, { status: 302, headers: { Location: 'https://download9.mediafire.com/z/ep.mp4' } });
  return ranged(init.headers);
}, async calls => {
  const { sql, env } = d1(); seed(sql, { type: 'MF', url: MF_PAGE });
  assert.equal((await stream(env, { serverType: 'MF' })).status, 200);
}));

test('HEAD: يرجع الترويسات دون جسم، ويرجع إلى GET إن رفضه المصدر', async () => {
  await withUpstream((url, init) => ranged(init.headers), async () => {
    const { sql, env } = d1(); seed(sql, { type: 'PD', url: PD_PAGE });
    const response = await stream(env, {}, { method: 'HEAD' });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('Content-Length'), '10');
    assert.equal(await response.text(), '');
  });
  await withUpstream((url, init) => init.method === 'HEAD' ? new Response(null, { status: 405 }) : ranged(init.headers), async calls => {
    const { sql, env } = d1(); seed(sql, { type: 'PD', url: PD_PAGE });
    const response = await stream(env, {}, { method: 'HEAD' });
    assert.equal(response.status, 200);
    assert.deepEqual(calls.map(c => c.method), ['HEAD', 'GET']);
    assert.equal(await response.text(), '');
  });
});

test('رابط محلول منتهي الصلاحية: يعاد الحل مرة واحدة ويحفظ الجديد', async () => {
  const old = new Date(Date.now() - 60000).toISOString();
  await withUpstream((url, init) => {
    if (url.hostname === 'download1.mediafire.com') return new Response('expired', { status: 410 });
    if (url.hostname === 'www.mediafire.com') return new Response('<a id="downloadButton" href="https://download2.mediafire.com/n/ep.mp4">x</a>', { status: 200 });
    return ranged(init.headers);
  }, async calls => {
    const { sql, env } = d1();
    seed(sql, { type: 'MF', url: MF_PAGE, resolved: 'https://download1.mediafire.com/old/ep.mp4', resolvedAt: new Date().toISOString() });
    const response = await stream(env, { serverType: 'MF' });
    assert.equal(response.status, 200);
    assert.deepEqual(calls.map(c => new URL(c.url).hostname), ['download1.mediafire.com', 'www.mediafire.com', 'download2.mediafire.com']);
    assert.equal(sql.prepare('SELECT resolved_url FROM episode_servers').get().resolved_url, 'https://download2.mediafire.com/n/ep.mp4');
  });
  await withUpstream((url, init) => url.hostname === 'www.mediafire.com'
    ? new Response('<a id="downloadButton" href="https://download3.mediafire.com/q/ep.mp4">x</a>', { status: 200 }) : ranged(init.headers), async calls => {
    const { sql, env } = d1();
    seed(sql, { type: 'MF', url: MF_PAGE, resolved: 'https://download1.mediafire.com/old/ep.mp4', resolvedAt: old.replace(/^\d{4}/, '2000') });
    assert.equal((await stream(env, { serverType: 'MF' })).status, 200);
    assert.equal(calls[0].url, MF_PAGE, 'صلاحية الحل مضت: يبدأ بالحل لا بالرابط القديم');
  });
});

test('أخطاء واضحة بمرحلة الفشل: سجل غير موجود، فشل المصدر، لا رابط تنزيل، نطاق مرفوض', async () => {
  const { sql, env } = d1();
  let response = await stream(env);
  assert.equal(response.status, 404);
  assert.equal((await response.json()).stage, 'lookup');

  seed(sql, { type: 'PD', url: PD_PAGE });
  await withUpstream(() => new Response('nope', { status: 500 }), async () => {
    response = await stream(env);
    assert.equal(response.status, 500);
    assert.equal((await response.json()).stage, 'upstream');
  });
  await withUpstream(() => { throw new Error('boom'); }, async () => {
    response = await stream(env);
    assert.equal(response.status, 502);
    assert.equal((await response.json()).stage, 'upstream');
  });

  seed(sql, { type: 'MF', url: MF_PAGE });
  await withUpstream(() => new Response('<html>لا يوجد زر</html>', { status: 200 }), async () => {
    response = await stream(env, { serverType: 'MF' });
    assert.equal(response.status, 404);
    assert.equal((await response.json()).stage, 'resolve');
    assert.equal(sql.prepare("SELECT resolved_url FROM episode_servers WHERE server_type = 'MF'").get().resolved_url, null, 'الفاشل لا يخزن');
  });
  seed(sql, { type: 'MF2', url: 'https://evil.example/file/x' });
  await withUpstream(() => assert.fail('لا يجب طلب نطاق غير مسموح'), async () => {
    response = await stream(env, { serverType: 'MF2' });
    assert.equal(response.status, 400);
  });
  response = await stream(env, { serverType: 'GF' });
  assert.equal(response.status, 400);
  assert.equal((await stream(env, { animeId: 'x' })).status, 400);
});

test('CORS: طلب Range من التطبيق يجتاز preflight', async () => {
  const { env } = d1();
  const response = await worker.fetch(new Request('https://w.test/v1/episode-servers/stream', { method: 'OPTIONS' }), env);
  assert.equal(response.status, 204);
  assert.match(response.headers.get('Access-Control-Allow-Headers'), /Range/);
  assert.match(response.headers.get('Access-Control-Allow-Methods'), /GET/);
});

test('MF: صفحة حديثة برابط مشفر base64 في data-scrambled-url (href فارغ)', () => {
  const scrambled = Buffer.from('https://download5.mediafire.com/s/ep.mp4').toString('base64');
  return withUpstream((url, init) => url.hostname.startsWith('download') ? ranged(init.headers)
    : new Response(`<a id="downloadButton" href="#" data-scrambled-url="${scrambled}">Download</a>`, { status: 200 }), async calls => {
    const { sql, env } = d1(); seed(sql, { type: 'MF', url: MF_PAGE });
    assert.equal((await stream(env, { serverType: 'MF' })).status, 200);
    assert.equal(calls[1].url, 'https://download5.mediafire.com/s/ep.mp4');
  });
});

test('PD: رفض المصدر (حد التنزيل/كابتشا) يظهر نصه في رسالة الخطأ', () => withUpstream(() =>
  new Response('{"success":false,"value":"file_rate_limited_captcha_required"}', { status: 403 }), async () => {
  const { sql, env } = d1(); seed(sql, { type: 'PD', url: PD_PAGE });
  const response = await stream(env);
  const body = await response.json();
  assert.equal(response.status, 403);
  assert.equal(body.stage, 'upstream');
  assert.equal(body.code, 'file_rate_limited_captcha_required');
  assert.equal(body.viewerUrl, 'https://pixeldrain.com/u/AbCd1234');
}));

const page = (host, name = 'ep.mp4') => new Response(`<a id="downloadButton" href="https://${host}/a/${name}">x</a>`, { status: 200, headers: { 'Content-Type': 'text/html' } });
const at = (sql, episode, type, url) => { seed(sql, { type, url }); sql.prepare('UPDATE episode_servers SET episode_number = ? WHERE original_url = ?').run(episode, url); };

for (const type of ['MF', 'MF2', 'PD']) {
  test(type + ': أكثر من حلقة، كل حلقة بملفها وطلب Range', () => withUpstream((url, init) => {
    if (url.hostname === 'www.mediafire.com') return page('download' + url.pathname.split('/')[2].slice(-1) + '.mediafire.com');
    return ranged(init.headers);
  }, async calls => {
    const { sql, env } = d1();
    for (const n of [1, 2, 3]) at(sql, n, type, type === 'PD' ? 'https://pixeldrain.com/u/file000' + n : `https://www.mediafire.com/file/key${n}/e.mp4/file`);
    for (const n of [1, 2, 3]) {
      const response = await stream(env, { serverType: type, episode: String(n) }, { headers: { Range: 'bytes=0-3' } });
      assert.equal(response.status, 206);
      assert.match(calls.at(-1).url, type === 'PD' ? new RegExp('file000' + n) : new RegExp('download' + n));
    }
  }));
}

test('PD: hotlink_detected يرجع 403 برمز واضح وصفحة رسمية، دون إعادة محاولة', () => withUpstream(() =>
  new Response('{"success":false,"value":"hotlink_detected"}', { status: 403 }), async calls => {
  const { sql, env } = d1(); seed(sql, { type: 'PD', url: PD_PAGE, resolved: 'https://pixeldrain.com/api/file/AbCd1234', resolvedAt: new Date().toISOString() });
  const response = await stream(env);
  const body = await response.json();
  assert.equal(response.status, 403);
  assert.equal(body.code, 'hotlink_detected');
  assert.equal(body.viewerUrl, PD_PAGE);
  assert.equal(calls.length, 1);
}));

test('PD: مفتاح الحساب الرسمي يُرسل إلى Pixeldrain فقط عند ضبطه', () => withUpstream((url, init) => {
  assert.equal(init.headers.get('Authorization'), 'Basic ' + Buffer.from(':test-key').toString('base64'));
  return ranged(init.headers);
}, async () => {
  const { sql, env } = d1(); seed(sql, { type: 'PD', url: PD_PAGE });
  env.PIXELDRAIN_API_KEY = 'test-key';
  assert.equal((await stream(env)).status, 200);
}));

test('صفحة HTML من رابط التنزيل لا تصبح 200 فيديو', () => withUpstream(() =>
  new Response('<html>challenge</html>', { status: 200, headers: { 'Content-Type': 'text/html' } }), async () => {
  const { sql, env } = d1(); seed(sql, { type: 'MF', url: MF_PAGE, resolved: 'https://download1.mediafire.com/a/ep.mp4', resolvedAt: new Date().toISOString() });
  const response = await stream(env, { serverType: 'MF' });
  assert.equal(response.status, 502);
  assert.equal((await response.json()).code, 'not_video');
  assert.equal(sql.prepare('SELECT resolved_url FROM episode_servers').get().resolved_url, null);
}));

test('رابط منتهٍ يعيد التوجيه إلى صفحة MediaFire: يعاد الحل مرة واحدة', () => withUpstream((url, init) => {
  if (url.hostname === 'download1.mediafire.com') return new Response(null, { status: 302, headers: { Location: MF_PAGE } });
  if (url.hostname === 'www.mediafire.com') return page('download2.mediafire.com');
  return ranged(init.headers);
}, async () => {
  const { sql, env } = d1(); seed(sql, { type: 'MF', url: MF_PAGE, resolved: 'https://download1.mediafire.com/a/ep.mp4', resolvedAt: new Date().toISOString() });
  assert.equal((await stream(env, { serverType: 'MF' })).status, 200);
}));

test('تحدي حماية MediaFire (403 أو 503 أو صفحة 200) يرجع mediafire_blocked', async () => {
  for (const reply of [() => new Response('', { status: 403 }), () => new Response('', { status: 503 }), () => new Response('<title>Just a moment...</title>', { status: 200 })]) {
    await withUpstream(reply, async () => {
      const { sql, env } = d1(); seed(sql, { type: 'MF2', url: MF_PAGE });
      const response = await stream(env, { serverType: 'MF2' });
      assert.equal(response.status, 503);
      assert.equal((await response.json()).code, 'mediafire_blocked');
    });
  }
});

test('ملف ZIP لا يُقدَّم كفيديو', () => withUpstream((url, init) => url.hostname === 'www.mediafire.com' ? page('download4.mediafire.com', 'ep.zip') : ranged(init.headers, 'application/zip'), async () => {
  const { sql, env } = d1(); seed(sql, { type: 'MF', url: MF_PAGE });
  assert.equal((await stream(env, { serverType: 'MF' })).status, 415);
}));

test('مهلة الترويسات لا تقطع جسم الفيديو لاحقاً', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const real = globalThis.fetch;
  let signal;
  globalThis.fetch = async (input, init) => { signal = init.signal; return ranged(new Headers()); };
  try {
    const { sql, env } = d1(); seed(sql, { type: 'PD', url: PD_PAGE });
    await stream(env);
    t.mock.timers.tick(120000);
    assert.equal(signal.aborted, false);
  } finally { globalThis.fetch = real; }
});


test('GoFile: يختار ملف الفيديو الأعلى جودة من مجلد متداخل ويرفض الملفات غير المرئية', () => {
  const selected = selectGoFileVideo({
    folder: {
      name: 'Season 1',
      children: {
        low: { name: 'episode-01-720p.mp4', link: 'https://store1.gofile.io/download/web/low' },
        high: { name: 'episode-01-1080p.mp4', link: 'https://store2.gofile.io/download/web/high' },
        archive: { name: 'episode-01-1080p.zip', link: 'https://store2.gofile.io/download/web/archive' },
        outside: { name: 'episode-01-2160p.mp4', link: 'https://files.example.net/video' }
      }
    }
  });
  assert.deepEqual(selected, {
    name: 'episode-01-1080p.mp4',
    url: 'https://store2.gofile.io/download/web/high'
  });
});

test('GoFile: امتداد اسم الملف يُقرأ كنقطة فعلية وليس كشرطة مائلة عكسية', () => {
  assert.deepEqual(selectGoFileVideo({
    file: { name: 'episode.mkv', link: 'https://store.gofile.io/download/web/file' }
  }), {
    name: 'episode.mkv',
    url: 'https://store.gofile.io/download/web/file'
  });
  assert.equal(selectGoFileVideo({
    file: { name: 'episode.mp4.zip', link: 'https://store.gofile.io/download/web/file' }
  }), null);
});


test('GoFile: direct root video and extensionless MIME video are recognized', () => {
  assert.deepEqual(selectGoFileVideo({
    type: 'file',
    name: 'episode-direct.mp4',
    link: 'https://store.gofile.io/download/web/direct'
  }), {
    name: 'episode-direct.mp4',
    url: 'https://store.gofile.io/download/web/direct'
  });
  assert.deepEqual(selectGoFileVideo({
    type: 'file',
    name: 'episode-final',
    mimetype: 'video/mp4',
    link: 'https://store.gofile.io/download/web/final'
  }), {
    name: 'episode-final',
    url: 'https://store.gofile.io/download/web/final'
  });
});

test('Firestore providers duplicated between modern and legacy collections are stored once', () => {
  const { sql, env } = d1();
  const stamp = new Date().toISOString();
  const item = { serverType: 'VIDHIDE', quality: '1080p', originalUrl: 'https://vidhide.example/e/episode', resolvedUrl: '' };
  // Mirrors the exact D1 uniqueness key used by cacheWitcherEpisode.
  sql.prepare('INSERT INTO episode_servers (anime_id,episode_number,server_type,quality,original_url,anime_path,source_episode_id,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?)')
    .run(7, 3, item.serverType, item.quality, item.originalUrl, 'p', 'e', stamp, stamp);
  assert.throws(() => sql.prepare('INSERT INTO episode_servers (anime_id,episode_number,server_type,quality,original_url,anime_path,source_episode_id,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?)')
    .run(7, 3, item.serverType, item.quality, item.originalUrl, 'p', 'e', stamp, stamp), /UNIQUE constraint failed/);
  const merged = dedupeWitcherServers([item, { ...item }, { ...item, quality: '720p' }]);
  assert.equal(merged.length, 2);
  assert.deepEqual(merged.map(x => x.quality), ['1080p', '720p']);
  sql.close();
});
