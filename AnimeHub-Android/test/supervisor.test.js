import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { createSupervisor } from '../../server/supervisor.js';

const dir = fileURLToPath(new URL('../../server/test', import.meta.url));
let port = 4600;
const make = (extra = {}) => createSupervisor({
  dir, command: 'node fake-anivexa.mjs', port: ++port, pidFile: join(mkdtempSync(join(tmpdir(), 'sup-')), 'pid'),
  intervalMs: 100, timeoutMs: 300, deepTimeoutMs: 500, deepEvery: 2, failLimit: 2, backoffMs: 50, graceMs: 600, bootMs: 4000, ...extra
});
const until = async (fn, ms = 8000) => { const end = Date.now() + ms; while (!fn()) { if (Date.now() > end) throw new Error('timeout'); await new Promise(r => setTimeout(r, 50)); } };
const get = (p, path) => fetch(`http://127.0.0.1:${p}${path}`, { signal: AbortSignal.timeout(500) }).then(r => r.text()).catch(() => null);

test('supervisor: تشغيل وإيقاف وإعادة تشغيل دون تمرير المفاتيح', async () => {
  process.env.GEMINI_API_KEY = 'AIzaSecret';
  const s = make();
  const first = await s.start();
  assert.equal(first.state, 'running');
  assert.equal(await get(port, '/secrets'), '{"gemini":null}');
  const second = await s.restart();
  assert.notEqual(second.pid, first.pid);
  assert.equal(second.restartCount, 1);
  assert.equal((await s.stop()).state, 'stopped');
  assert.equal(await get(port, '/'), null);
  delete process.env.GEMINI_API_KEY;
});

test('supervisor: يعيد التشغيل بعد التوقف والتعليق، ولا يعيده بسبب خطأ مزود', async () => {
  const s = make({ maxRestarts: 5 });
  await s.boot(true);
  await new Promise(r => setTimeout(r, 700)); // فحوص عميقة ترد 500
  assert.equal(s.status().restartCount, 0);
  await get(port, '/crash');
  await until(() => s.status().restartCount === 1 && s.status().state === 'running');
  await get(port, '/hang');
  await until(() => s.status().restartCount === 2 && s.status().state === 'running');
  await s.shutdown();
});

test('supervisor: يمنع حلقة إعادة التشغيل ويبقى التشغيل اليدوي', async () => {
  const s = make({ maxRestarts: 2 });
  await s.boot(true);
  for (const n of [1, 2]) { await get(port, '/crash'); await until(() => s.status().restartCount === n && s.status().state === 'running'); }
  await get(port, '/crash');
  await until(() => s.status().state === 'failed');
  assert.equal((await s.start()).state, 'running');
  await s.shutdown();
});

test('supervisor: إنهاء بالقوة عند تجاهل SIGTERM', async () => {
  process.env.FAKE_IGNORE_TERM = '1';
  const s = make();
  const { pid } = await s.start();
  await s.stop();
  delete process.env.FAKE_IGNORE_TERM;
  await assert.rejects(async () => { process.kill(pid, 0); });
});

test('supervisor: لا يقتل عملية لم يشغلها', async () => {
  const s = make();
  const other = http.createServer((_, res) => res.end('ok')).listen(port);
  assert.equal((await s.start()).state, 'external');
  await assert.rejects(s.stop());
  await assert.rejects(s.restart());
  assert.equal(await get(port, '/'), 'ok');
  other.close();
  await s.shutdown();
});
