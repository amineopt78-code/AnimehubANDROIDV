// الكاش السحابي. D1 وR2 هنا بدائل (SQLite وذاكرة): لا اتصال حقيقي بـ Cloudflare.
import nodeTest from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createStore } from '../../server/store.js';
import { createApp } from '../../server/server.js';
import { createWorkerCache, withCloud, connectCloud } from '../../server/cloud.js';
import worker from '../../server/worker/worker.js';
import { resolveStored, centralTrack } from '../src/central-subtitle.js';

const SRT = '1\n00:00:01,000 --> 00:00:02,000\nمرحبا بكم جميعا\n';
const ASS = '[Script Info]\n\n[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\nDialogue: 0,0:00:01.00,0:00:02.00,Default,,0,0,0,,أهلاً وسهلاً بكم\n';

// SQLite الحقيقي يقف مكان D1، والـ Worker نفسه يعالج الطلبات.
const sqlite = await import('node:sqlite').catch(() => null);
const test = (name, fn) => nodeTest(name, { skip: !sqlite && 'يتطلب node:sqlite (Node 22)' }, fn);
const schema = readFileSync(new URL('../../server/worker/schema.sql', import.meta.url), 'utf8');

function fakeCloudflare({ useR2 = true, ...vars } = {}) {
  const sql = new sqlite.DatabaseSync(':memory:');
  sql.exec(schema);
  const state = { down: false, uploads: 0, downloads: 0 };
  const statement = (query, args = []) => ({
    bind: (...next) => statement(query, next.map(v => (v instanceof ArrayBuffer ? new Uint8Array(v) : v))),
    exec() {
      const prepared = sql.prepare(query);
      const named = {};
      const numbered = /\?\d/.test(query);
      if (numbered) args.forEach((v, i) => { if (query.includes('?' + (i + 1))) named['?' + (i + 1)] = v; });
      return { results: numbered ? prepared.all(named) : prepared.all(...args) };
    },
    first: async function () { return this.exec().results[0] || null; },
    all: async function () { return this.exec(); },
    run: async function () { return this.exec(); }
  });
  const DB = { prepare: query => statement(query), batch: async list => list.map(item => item.exec()) };
  const files = new Map();
  const BUCKET = {
    put: async (path, data) => { state.uploads++; files.set(path, Buffer.from(data)); },
    get: async path => { state.downloads++; const data = files.get(path); return data ? { arrayBuffer: async () => data } : null; },
    delete: async path => { files.delete(path); }
  };
  const env = { DB, CACHE_API_KEY: 'worker-secret', ...(useR2 ? { BUCKET } : {}), ...vars };
  const fetcher = async (url, init) => { if (state.down) throw new Error('offline'); return worker.fetch(new Request(url, init), env); };
  const rows = () => sql.prepare('SELECT * FROM subtitles ORDER BY key').all();
  const total = () => sql.prepare('SELECT bytes FROM totals').get().bytes;
  return { env, fetcher, files, state, rows, total };
}

const value = (content, extra = {}) => ({ content, format: 'srt', origin: 'provider', provider: 'SubDL', ...extra });
const newStore = cloud => withCloud(createStore(mkdtempSync(join(tmpdir(), 'ah-cloud-'))), cloud);
const make = options => {
  const fb = fakeCloudflare(options);
  return { fb, cloud: createWorkerCache({ url: 'https://cache.test', apiKey: 'worker-secret', fetcher: fb.fetcher, missTtlMs: 0 }) };
};

async function serve(options, run) {
  const app = createApp({ queue: {}, adminToken: 'secret', ...options });
  await new Promise(r => app.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${app.address().port}`;
  try { await run(base); } finally { app.close(); }
}

// يحاكي SubDL ويترك طلبات الخادم المحلي تمر.
async function withSubDL(run) {
  const real = globalThis.fetch;
  const calls = { count: 0 };
  globalThis.fetch = async (input, init) => {
    const url = new URL(input);
    if (url.hostname === '127.0.0.1') return real(input, init);
    calls.count++;
    if (url.pathname.endsWith('/movies/search')) return Response.json({ status: true, results: [{ sd_id: 1, type: 'tv', name: 'Dragon Ball', year: 1986 }] });
    if (url.hostname === 'dl.subdl.com') return new Response(SRT);
    return Response.json({ status: true, subtitles: [{ language: 'AR', season: 1, unpack_files: [{ name: 'Dragon Ball - 101.srt', episode: 101, season: 1, format: 'srt', url: '/subtitle/1/101.srt' }] }] });
  };
  try { await run(calls); } finally { globalThis.fetch = real; }
}

const info = async () => ({ title: 'Dragon Ball', names: ['Dragon Ball'], year: 1986, episodes: 153 });
const ask = (base, body) => fetch(base + '/api/subdl', { method: 'POST', body: JSON.stringify(body) }).then(r => r.json());
const query = { anilistId: 223, title: 'Dragon Ball', year: 1986, episode: 101 };

test('غير موجودة ثم SubDL ثم الحفظ، ومستخدم خادم آخر يستلم النسخة دون SubDL', () => withSubDL(async calls => {
  const { fb, cloud } = make();
  const first = newStore(cloud);
  await serve({ store: first, subdlApiKey: 'k', animeInfo: info }, async base => {
    assert.equal((await fetch(base + '/api/translations/223/101')).status, 404);
    const [a, b] = await Promise.all([ask(base, query), ask(base, query)]);
    assert.equal(a.content, SRT);
    assert.equal(b.content, SRT);
    await first.idle();
  });
  assert.equal(calls.count, 3, 'الطلبان المتزامنان يتشاركان بحثاً واحداً');
  assert.equal(fb.state.uploads, 1);
  assert.match([...fb.files.keys()][0], /^subtitles\/223\/101\/ar\/[a-f0-9]{64}\.srt$/);
  assert.equal(JSON.parse(fb.rows()[0].meta).source, 'SubDL');

  // خادم ثانٍ بلا ملفات محلية ولا مفتاح SubDL: يقرأ من السحابة.
  const second = newStore(cloud);
  await serve({ store: second }, async base => {
    const found = await (await fetch(base + '/api/translations/223/101')).json();
    assert.equal(found.content, SRT);
    assert.equal((await ask(base, query)).content, SRT);
    const downloads = fb.state.downloads;
    await (await fetch(base + '/api/translations/223/101')).json();
    assert.equal(fb.state.downloads, downloads, 'القراءة الثانية محلية');
  });
  assert.equal(calls.count, 3);
  assert.equal(fb.state.uploads, 1);
}));

test('نسخة التطبيق المطابقة لا تنزل الملف من Storage', async () => {
  const { fb, cloud } = make();
  await cloud.put('5:1', value(SRT));
  const have = fb.rows()[0].checksum;
  await serve({ store: newStore(cloud) }, async base => {
    const body = await (await fetch(`${base}/api/translations/5/1?have=${have}`)).json();
    assert.equal(body.unchanged, true);
  });
  assert.equal(fb.state.downloads, 0);
});

test('لا تكرار، وحماية رفع المدير، وتحديث الملف القديم', async () => {
  const { fb, cloud } = make();
  const results = await Promise.all([cloud.put('5:1', value(SRT)), cloud.put('5:1', value(SRT))]);
  assert.ok(results.some(r => r.stored));
  assert.equal(fb.rows().length, 1);
  assert.equal(fb.files.size, 1);
  assert.equal(fb.total(), Buffer.byteLength(SRT));
  assert.deepEqual(await cloud.put('5:1', value(SRT)), { skipped: 'duplicate' });
  assert.deepEqual(await cloud.put('5:1', value(ASS, { origin: 'archive' })), { stored: true });
  assert.deepEqual(await cloud.put('5:1', value(SRT)), { skipped: 'protected' });
  assert.equal(fb.files.size, 1);
  assert.equal(fb.total(), [...fb.files.values()][0].length);
});

test('الملفات الفارغة والتالفة لا تُرفع، والتالف في السحابة يُحذف', async () => {
  const { fb, cloud } = make();
  for (const bad of ['', '<html>error</html>', '1\n00:00:01,000 --> 00:00:02,000\nHello\n']) await assert.rejects(cloud.put('5:1', value(bad)));
  assert.equal(fb.state.uploads, 0);
  await cloud.put('5:1', value(SRT));
  fb.files.set(fb.rows()[0].path, Buffer.from('تالف'));
  assert.equal(await cloud.get('5:1'), null);
  assert.equal(fb.rows().length, 0);
  assert.deepEqual(await cloud.put('5:1', value(SRT)), { stored: true });
});

test('تعطل الكاش: الخادم يعمل، والرفع والحذف يعادان لاحقاً', () => withSubDL(async () => {
  const { fb, cloud } = make();
  const store = newStore(cloud);
  fb.state.down = true;
  await serve({ store, subdlApiKey: 'k', animeInfo: info }, async base => {
    assert.equal((await fetch(base + '/api/translations/223/101')).status, 503);
    assert.equal((await ask(base, query)).content, SRT);
    await store.idle();
    assert.equal(store.data.cloudPending['223:101'].action, 'put');
    fb.state.down = false;
    await store.retryPending();
    assert.equal(fb.rows().length, 1);
    fb.state.down = true;
    store.deleteTranslation('223:101');
    await store.idle();
    assert.equal((await fetch(base + '/api/translations/223/101')).status, 404, 'المحذوفة لا تعود');
    fb.state.down = false;
    await store.retryPending();
    assert.equal(fb.rows().length + fb.files.size, 0);
  });
}));

test('اسم العميل لا ينشر ترجمة في الكاش المشترك دون تحقق AniList', () => withSubDL(async () => {
  const { fb, cloud } = make();
  const store = newStore(cloud);
  await serve({ store, subdlApiKey: 'k', animeInfo: async () => { throw new Error('offline'); } }, async base => {
    assert.equal((await ask(base, { ...query, anilistId: 999 })).content, SRT);
  });
  await store.idle();
  assert.equal(fb.rows().length, 0);
}));

test('لوحة الإدارة: تتطلب الرمز، وتعرض وتحذف', async () => {
  const { fb, cloud } = make();
  await cloud.put('5:1', value(SRT));
  const store = newStore(cloud);
  await serve({ store }, async base => {
    assert.equal((await fetch(base + '/api/admin/cloud')).status, 401);
    const headers = { Authorization: 'Bearer secret' };
    const one = await (await fetch(base + '/api/admin/cloud?anilistId=5&episode=1', { headers })).json();
    assert.equal(one.items[0].format, 'srt');
    const done = await (await fetch(base + '/api/admin/cloud/delete', { method: 'POST', headers, body: '{"anilistId":5,"episode":1}' })).json();
    assert.equal(done.pending, false);
  });
  assert.equal(fb.rows().length + fb.files.size, 0);
});

test('ASS وSRT يصلان إلى مسار المشغل في التطبيق', async () => {
  const { cloud } = make();
  await cloud.put('5:1', value(SRT));
  await cloud.put('5:2', value(ASS));
  await serve({ store: newStore(cloud) }, async base => {
    for (const [episode, format, content] of [[1, 'srt', SRT], [2, 'ass', ASS]]) {
      const { track } = await resolveStored({
        readCache: () => null, writeCache: () => {}, dropCache: () => {},
        lookup: async () => ({ status: 'found', track: centralTrack(await (await fetch(`${base}/api/translations/5/${episode}`)).json()) })
      });
      assert.equal(track.format, format);
      assert.equal(track.content, content);
    }
  });
});

test('دون متغيرات البيئة يبقى الكاش معطلاً، ولا يرسل السر دون تشفير', () => {
  assert.equal(connectCloud({}), null);
  assert.equal(connectCloud({ CACHE_WORKER_URL: 'https://x' }), null);
  assert.throws(() => connectCloud({ CACHE_WORKER_URL: 'http://example.com', CACHE_API_KEY: 'k' }));
});

test('رفع أحدث أثناء رفع أقدم لا يضيع، والمحذوف أثناء التنزيل لا يعود', async () => {
  const { fb, cloud } = make();
  const store = newStore(cloud);
  store.putTranslation('5:1', value(SRT, { origin: 'archive', importedAt: new Date().toISOString() }));
  await Promise.resolve();
  store.putTranslation('5:1', value(ASS, { origin: 'archive', importedAt: new Date(Date.now() + 1000).toISOString() }));
  await store.idle();
  await store.retryPending();
  assert.equal(fb.rows()[0].format, 'ass');

  let release;
  const gate = new Promise(r => { release = r; });
  const slow = newStore({ ...cloud, get: async (...args) => { const found = await cloud.get(...args); await gate; return found; } });
  const pulling = slow.pull('5:1');
  slow.deleteTranslation('5:1');
  await slow.idle();
  release();
  await pulling;
  assert.equal(slow.hasTranslation('5:1'), false);
});

test('المزامنة لا تستبدل ما في السحابة، والآلية لا تستبدل ترجمة المزود', async () => {
  const { fb, cloud } = make();
  await cloud.put('5:1', value(SRT));
  const before = fb.rows()[0].checksum;
  await cloud.put('5:1', value(ASS, { origin: 'machine' }));
  await cloud.put('5:1', value(ASS), { createOnly: true });
  assert.equal(fb.rows()[0].checksum, before);
});

test('عند حد التخزين أو الرفع: يتوقف الرفع وتستمر القراءة', async () => {
  for (const limits of [{ MAX_STORAGE_BYTES: String(Buffer.byteLength(SRT)) }, { MAX_UPLOADS_MONTH: '1' }]) {
    const { fb, cloud } = make(limits);
    await cloud.put('5:1', value(SRT));
    await assert.rejects(cloud.put('5:2', value(ASS)), { status: 507 });
    assert.equal(fb.files.size, 1);
    assert.equal((await cloud.get('5:1')).content, SRT);
    const stats = await cloud.stats();
    assert.equal(stats.full, true);

    const store = newStore(cloud);
    store.putTranslation('5:2', value(ASS));
    store.deleteTranslation('5:1');
    await store.retryPending();
    await store.idle();
    assert.equal(fb.rows().length, 0, 'الحذف يعمل رغم امتلاء الرفع');
    assert.ok(store.data.cloudPending['5:2'], 'الملف يبقى محلياً بانتظار الرفع');
  }
});

test('التخزين داخل D1 دون R2 بالواجهة نفسها', async () => {
  const { fb, cloud } = make({ useR2: false });
  await cloud.put('5:1', value(ASS));
  assert.equal((await cloud.get('5:1')).content, ASS);
  assert.equal((await cloud.stats()).provider, 'd1');
  await cloud.remove('5:1');
  assert.equal(fb.total(), 0);
});

test('الـ Worker يرفض من لا يملك السر، ولا يقبل checksum خاطئاً', async () => {
  const { fb } = make();
  for (const headers of [{}, { Authorization: 'Bearer wrong' }]) assert.equal((await fb.fetcher('https://cache.test/v1/stats', { headers })).status, 401);
  const bad = await fb.fetcher('https://cache.test/v1/subtitles/5%3A1', { method: 'PUT', headers: { Authorization: 'Bearer worker-secret' }, body: JSON.stringify({ content: SRT, format: 'srt', origin: 'provider', checksum: 'x' }) });
  assert.equal(bad.status, 400);
});

test('تبديل مزود التخزين وفيه ملفات مرفوض دون حذف الفهرس، والنقل الصريح ينجح', async () => {
  const { fb, cloud } = make();
  await cloud.put('5:1', value(SRT, { origin: 'archive' }));
  assert.deepEqual(await cloud.put('5:1', value(ASS)), { skipped: 'protected' });
  assert.deepEqual(await cloud.put('5:1', value(ASS), { force: true }), { stored: true });
  const bucket = fb.env.BUCKET;
  delete fb.env.BUCKET;
  await assert.rejects(cloud.get('5:1'), { status: 409 });
  assert.equal(fb.rows().length, 1);
  fb.env.BUCKET = bucket;
  assert.equal((await cloud.get('5:1')).content, ASS);
  assert.throws(() => connectCloud({ CACHE_WORKER_URL: 'http://localhost.example.com', CACHE_API_KEY: 'k' }));
});

test('ما يُرفع للسحابة: الآلية وSubDL والمدير، لا عربية المزود', async () => {
  const { fb, cloud } = make();
  const store = newStore(cloud);
  store.putTranslation('1:1', value(SRT, { origin: 'machine', provider: 'anizone' }));
  store.putTranslation('1:2', value(SRT, { provider: 'SubDL' }));
  store.putTranslation('1:3', value(SRT, { provider: 'animedunya' }));
  store.putTranslation('1:4', value(SRT, { origin: 'archive', provider: 'يدوي' }));
  await store.idle();
  store.syncAll(); // زر "رفع المكتبة المحلية" يحترم القاعدة أيضاً.
  await store.retryPending();
  await store.idle();
  assert.deepEqual(fb.rows().map(row => row.key), ['1:1', '1:2', '1:4']);
  assert.deepEqual(store.data.cloudPending, {});
});

test('ملف متعثر لا يوقف بقية الطابور', async () => {
  const sent = [];
  const cloud = { put: async key => { if (key === '21:492') throw Object.assign(new Error('timeout'), { status: 504 }); sent.push(key); }, get: async () => null, remove: async () => {} };
  const store = newStore(cloud);
  for (const key of ['21:492', '21:493', '21:494']) store.putTranslation(key, value(SRT));
  await store.idle();
  sent.length = 0;
  store.syncAll();
  await store.retryPending();
  assert.deepEqual(sent.sort(), ['21:493', '21:494']);
  assert.deepEqual(Object.keys(store.data.cloudPending), ['21:492']);
});
