// الكاش السحابي. Firestore وStorage هنا بدائل في الذاكرة: لا اتصال حقيقي بـ Firebase.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createStore } from '../../server/store.js';
import { createApp } from '../../server/server.js';
import { createCloudCache, withCloud, connectFirebase } from '../../server/cloud.js';
import { resolveStored, centralTrack } from '../src/central-subtitle.js';

const SRT = '1\n00:00:01,000 --> 00:00:02,000\nمرحبا بكم جميعا\n';
const ASS = '[Script Info]\n\n[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\nDialogue: 0,0:00:01.00,0:00:02.00,Default,,0,0,0,,أهلاً وسهلاً بكم\n';

function fakeFirebase() {
  const docs = new Map();
  const files = new Map();
  const state = { down: false, uploads: 0, downloads: 0, reads: 0 };
  const up = () => { if (state.down) throw new Error('UNAVAILABLE'); };
  const ref = id => ({
    id,
    get: async () => { up(); state.reads++; const value = docs.get(id); return { exists: Boolean(value), data: () => value && { ...value } }; },
    delete: async () => { up(); docs.delete(id); }
  });
  let lock = Promise.resolve();
  const db = {
    collection: () => ({ doc: ref }),
    runTransaction: fn => (lock = lock.catch(() => {}).then(() => fn({ get: r => r.get(), set: (r, v) => docs.set(r.id, v) })))
  };
  const bucket = {
    file: path => ({
      save: async bytes => { up(); if (files.has(path)) throw Object.assign(new Error('exists'), { code: 412 }); state.uploads++; files.set(path, Buffer.from(bytes)); },
      download: async () => { up(); state.downloads++; if (!files.has(path)) throw new Error('404'); return [files.get(path)]; },
      delete: async () => { up(); files.delete(path); }
    })
  };
  return { db, bucket, docs, files, state };
}

const value = (content, extra = {}) => ({ content, format: 'srt', origin: 'provider', provider: 'SubDL', ...extra });
const newStore = cloud => withCloud(createStore(mkdtempSync(join(tmpdir(), 'ah-cloud-'))), cloud);
const make = () => { const fb = fakeFirebase(); return { fb, cloud: createCloudCache({ db: fb.db, bucket: fb.bucket, missTtlMs: 0 }) }; };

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
  assert.equal(fb.docs.get('223_101_ar').source, 'SubDL');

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
  const have = fb.docs.get('5_1_ar').checksum;
  await serve({ store: newStore(cloud) }, async base => {
    const body = await (await fetch(`${base}/api/translations/5/1?have=${have}`)).json();
    assert.equal(body.unchanged, true);
  });
  assert.equal(fb.state.downloads, 0);
});

test('لا تكرار، وحماية رفع المدير، وتحديث الملف القديم', async () => {
  const { fb, cloud } = make();
  const results = await Promise.all([cloud.put('5:1', value(SRT)), cloud.put('5:1', value(SRT))]);
  assert.equal(results.filter(r => r.stored).length, 1);
  assert.equal(fb.state.uploads, 1);
  assert.deepEqual(await cloud.put('5:1', value(SRT)), { skipped: 'duplicate' });
  assert.deepEqual(await cloud.put('5:1', value(ASS, { origin: 'archive' })), { stored: true });
  assert.deepEqual(await cloud.put('5:1', value(SRT)), { skipped: 'protected' });
  assert.equal(fb.files.size, 1);
});

test('الملفات الفارغة والتالفة لا تُرفع، والتالف في السحابة يُحذف', async () => {
  const { fb, cloud } = make();
  for (const bad of ['', '<html>error</html>', '1\n00:00:01,000 --> 00:00:02,000\nHello\n']) await assert.rejects(cloud.put('5:1', value(bad)));
  assert.equal(fb.state.uploads, 0);
  await cloud.put('5:1', value(SRT));
  fb.files.set(fb.docs.get('5_1_ar').storagePath, Buffer.from('تالف'));
  assert.equal(await cloud.get('5:1'), null);
  assert.equal(fb.docs.size, 0);
  assert.deepEqual(await cloud.put('5:1', value(SRT)), { stored: true });
});

test('تعطل Firebase: الخادم يعمل، والرفع والحذف يعادان لاحقاً', () => withSubDL(async () => {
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
    assert.equal(fb.docs.size, 1);
    fb.state.down = true;
    store.deleteTranslation('223:101');
    await store.idle();
    assert.equal((await fetch(base + '/api/translations/223/101')).status, 404, 'المحذوفة لا تعود');
    fb.state.down = false;
    await store.retryPending();
    assert.equal(fb.docs.size + fb.files.size, 0);
  });
}));

test('اسم العميل لا ينشر ترجمة في الكاش المشترك دون تحقق AniList', () => withSubDL(async () => {
  const { fb, cloud } = make();
  const store = newStore(cloud);
  await serve({ store, subdlApiKey: 'k', animeInfo: async () => { throw new Error('offline'); } }, async base => {
    assert.equal((await ask(base, { ...query, anilistId: 999 })).content, SRT);
  });
  await store.idle();
  assert.equal(fb.docs.size, 0);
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
  assert.equal(fb.docs.size + fb.files.size, 0);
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

test('دون متغيرات البيئة يبقى Firebase معطلاً', async () => {
  assert.equal(await connectFirebase({}), null);
  assert.equal(await connectFirebase({ FIREBASE_STORAGE_BUCKET: 'x' }), null);
});

test('رفع أحدث أثناء رفع أقدم لا يضيع، والمحذوف أثناء التنزيل لا يعود', async () => {
  const { fb, cloud } = make();
  const store = newStore(cloud);
  store.putTranslation('5:1', value(SRT, { origin: 'archive', importedAt: new Date().toISOString() }));
  await Promise.resolve();
  store.putTranslation('5:1', value(ASS, { origin: 'archive', importedAt: new Date(Date.now() + 1000).toISOString() }));
  await store.idle();
  await store.retryPending();
  assert.equal(fb.docs.get('5_1_ar').format, 'ass');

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
  const before = fb.docs.get('5_1_ar').checksum;
  await cloud.put('5:1', value(ASS, { origin: 'machine' }));
  await cloud.put('5:1', value(ASS), { createOnly: true });
  assert.equal(fb.docs.get('5_1_ar').checksum, before);
});
