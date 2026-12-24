import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../../server/server.js';
import { createStore } from '../../server/store.js';
import { createQueue } from '../../server/queue.js';
import { redact } from '../../server/monitor.js';
import { fetchLibrary } from '../src/library.js';

test('العنوان العربي لا يتلف إذا انقسم الحرف بين حزمتين', async () => {
  const store = createStore(mkdtempSync(join(tmpdir(), 's-')));
  const app = createApp({ store, queue: createQueue(store) });
  await new Promise(r => app.listen(0, '127.0.0.1', r));
  const body = Buffer.from(JSON.stringify({ anime: { anilistId: 1, title: 'هجوم' }, episode: 1, clientId: 'a'.repeat(32) }));
  const cut = body.indexOf(Buffer.from('ه')) + 1;
  await new Promise((resolve, reject) => {
    const request = http.request({ port: app.address().port, path: '/api/requests', method: 'POST' }, res => res.resume().on('end', resolve));
    request.on('error', reject);
    request.write(body.subarray(0, cut));
    setTimeout(() => request.end(body.subarray(cut)), 50);
  });
  assert.equal(store.data.requests['1:1'].title, 'هجوم');
  app.close();
});

test('المكتبة: عند انقطاع الاتصال تُعرض آخر نسخة محفوظة', async () => {
  const saved = new Map();
  globalThis.localStorage = { getItem: k => saved.get(k) ?? null, setItem: (k, v) => saved.set(k, v) };
  const original = globalThis.fetch;
  try {
    globalThis.fetch = async () => { throw new Error('offline'); };
    await assert.rejects(fetchLibrary('https://x.test/l.json'));
    globalThis.fetch = async () => new Response('[{"id":"a"}]');
    assert.equal((await fetchLibrary('https://x.test/l.json')).offline, false);
    globalThis.fetch = async () => new Response('', { status: 500 });
    assert.deepEqual(await fetchLibrary('https://x.test/l.json'), { data: [{ id: 'a' }], offline: true });
  } finally { globalThis.fetch = original; delete globalThis.localStorage; }
});

test('مفتاح DeepL لا يظهر في السجلات', () => {
  assert.ok(!redact('key 279a2e9d-83b3-c416-7e2d-f721593e42a0:fx rejected').includes('279a2e9d'));
});
