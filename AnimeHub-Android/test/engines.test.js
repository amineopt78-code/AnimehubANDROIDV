import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createOrchestrator } from '../../server/orchestrator.js';
import { geminiEngine, deeplEngine, qwenEngine, classify } from '../../server/engines.js';
import { createQueue } from '../../server/queue.js';
import { createStore } from '../../server/store.js';
import { createMonitor, redact } from '../../server/monitor.js';
import { createApp } from '../../server/server.js';
import { parseCues } from '../src/translate.js';

const ASS = `[Script Info]
Title: t

[V4+ Styles]
Format: Name, Fontname
Style: Default,Arial

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
Dialogue: 0,0:00:01.00,0:00:02.00,Default,Goku,0,0,0,,{\\an8\\c&H00FF00&}I am {\\i1}really{\\i0} here\\NNow
Dialogue: 0,0:00:03.00,0:00:04.00,OP,,0,0,0,,{\\k20}ka{\\k30}ra
Dialogue: 0,0:00:05.00,0:00:06.00,Default,,0,0,0,,{\\p1}m 0 0 l 10 10{\\p0}
Dialogue: 0,0:00:07.00,0:00:08.00,Default,,0,0,0,,Second, with comma
`;
const srt = n => Array.from({ length: n }, (_, i) => `${i + 1}\n00:00:01,000 --> 00:00:02,000\nline ${i}\n`).join('\n');
const engine = (name, translate, extra = {}) => ({ name, label: name, configured: true, batchSize: 10, maxChars: 9999, parallel: 2, timeoutMs: 1000, translate, ...extra });
const arabic = lines => lines.map(l => 'ع ' + l);
const http = (status, body = '') => Object.assign(new Error('HTTP ' + status), { status, body });

test('ASS: الوسوم والكاريوكي والرسومات والتوقيت محفوظة', async () => {
  const o = createOrchestrator([engine('gemini', async lines => arabic(lines))]);
  const { content } = await o.translate(ASS);
  assert.ok(content.includes('Goku,0,0,0,,{\\an8\\c&H00FF00&}ع I am {\\i1}really{\\i0} here\\NNow'));
  assert.ok(content.includes('{\\k20}ka{\\k30}ra'));
  assert.ok(content.includes('{\\p1}m 0 0 l 10 10{\\p0}'));
  assert.ok(content.includes('[V4+ Styles]'));
  // محرك أضاع العلامات: يبقى النص ولا تظهر العلامات.
  const lost = parseCues(ASS).build(['نص ⟦0⟧', 'ثان']);
  assert.ok(lost.includes('{\\an8\\c&H00FF00&}نص \n') || lost.includes('{\\an8\\c&H00FF00&}نص '));
  assert.ok(!lost.includes('⟦'));
});

test('SRT: ملف حقيقي البنية لا ينكسر حتى لو أعاد المحرك أسطراً فارغة', async () => {
  const o = createOrchestrator([engine('gemini', async lines => lines.map(() => 'أ\n\n--> ب'))]);
  const { content } = await o.translate(srt(30));
  assert.equal(parseCues(content).cues.length, 30);
});

test('التبديل: المحرك الأساسي يفشل (503) فيكمل الاحتياطي الأسطر الفاشلة فقط', async () => {
  let gemini = 0;
  const seen = [];
  const o = createOrchestrator([
    engine('gemini', async lines => { if (++gemini === 1) return arabic(lines); throw http(503); }, { parallel: 1 }),
    engine('deepl', async lines => { seen.push(...lines); return arabic(lines); })
  ], { retryMs: 1 });
  const result = await o.translate(srt(30));
  assert.equal(seen.length, 20);
  assert.deepEqual(result.engines.sort(), ['deepl', 'gemini']);
});

test('الأخطاء الدائمة توقف المحرك فوراً، وفشل الكل يحفظ المكتمل', async () => {
  let calls = 0;
  let saved = {};
  const o = createOrchestrator([engine('deepl', async lines => { if (++calls === 1) return arabic(lines); throw http(456); }, { parallel: 1 })], { retryMs: 1 });
  await assert.rejects(o.translate(srt(30), { onBatch: done => { saved = done; } }), { code: 'quota' });
  assert.equal(calls, 2);
  assert.equal(Object.keys(saved).length, 10);
  assert.equal(o.status()[0].available, false);
  assert.equal(classify(http(429)), 'rate');
  assert.equal(classify(http(400, 'API key not valid')), 'auth');
  assert.equal(classify(http(403, 'AllocationQuota.FreeTierOnly')), 'quota');
  assert.equal(classify(http(429, 'You exceeded your current quota')), 'rate');
});

test('التوزيع: التوازي محدود وكل سطر يترجم مرة واحدة', async () => {
  let active = 0;
  let peak = 0;
  const sent = [];
  const slow = name => engine(name, async lines => { active++; peak = Math.max(peak, active); await new Promise(r => setTimeout(r, 5)); active--; sent.push(...lines); return arabic(lines); });
  const o = createOrchestrator([slow('gemini'), slow('deepl')]);
  o.update({ mode: 'balance' });
  const result = await o.translate(srt(200));
  assert.equal(sent.length, 200);
  assert.equal(new Set(sent).size, 200);
  assert.ok(peak <= 4);
  assert.equal(result.engines.length, 2);
});

test('صيغ طلبات المحركات الثلاثة', async () => {
  const original = globalThis.fetch;
  const calls = [];
  const reply = data => new Response(JSON.stringify(data), { status: 200 });
  globalThis.fetch = async (url, o) => {
    const body = JSON.parse(o.body);
    calls.push({ url: String(url), headers: o.headers, body });
    if (String(url).includes('deepl')) return reply({ translations: body.text.map(() => ({ text: 'د' })) });
    if (String(url).includes('dashscope')) return reply({ choices: [{ message: { content: '[1] أ ⏎ ب\n[2] ج' } }] });
    return reply({ candidates: [{ content: { parts: [{ text: '["ج","د"]' }] } }] });
  };
  try {
    assert.deepEqual(await geminiEngine({ apiKey: 'k1', fast: true }).translate(['a', 'b'], {}), ['ج', 'د']);
    assert.deepEqual(await deeplEngine({ apiKey: 'k2:fx' }).translate(['a'], { title: 'x' }), ['د']);
    assert.deepEqual(await qwenEngine({ apiKey: 'k3' }).translate(['a\nb', 'c'], { terms: [{ source: 'a', target: 'أ' }] }), ['أ\nب', 'ج']);
    await assert.rejects(qwenEngine({ apiKey: 'k3' }).translate(['a', 'b', 'c'], {}), { kind: 'format' });
  } finally { globalThis.fetch = original; }
  assert.match(calls[0].url, /flash-lite/);
  assert.match(calls[1].url, /^https:\/\/api-free\.deepl\.com\/v2\/translate$/);
  assert.equal(calls[1].body.target_lang, 'AR');
  assert.equal(calls[2].body.model, 'qwen-mt-flash');
  assert.equal(calls[2].body.messages.length, 1);
  assert.equal(calls[2].body.translation_options.terms[0].target, 'أ');
});

test('Gemini: يعيد محاولة 429 المؤقت مع احترام Retry-After ويميز حصة اليوم', async () => {
  let calls = 0;
  const waits = [];
  const gemini = geminiEngine({
    apiKey: 'test-key',
    call: async lines => {
      calls += 1;
      if (calls < 3) throw Object.assign(http(429), { retryAfter: 0.4 });
      return arabic(lines);
    },
    sleep: async ms => { waits.push(ms); }
  });
  assert.deepEqual(await gemini.translate(['Hello'], {}), ['ع Hello']);
  assert.equal(calls, 3);
  assert.deepEqual(waits, [400, 400]);

  const daily = http(429, JSON.stringify({
    error: { details: [{ '@type': 'type.googleapis.com/google.rpc.QuotaFailure',
      violations: [{ quotaId: 'GenerateRequestsPerDayPerModel-FreeTier' }] }] }
  }));
  assert.equal(classify(daily), 'quota');
  assert.equal(classify(http(429, 'rate limit exceeded')), 'rate');
});

const dir = () => mkdtempSync(join(tmpdir(), 'q-'));
const until = async fn => { const end = Date.now() + 4000; while (!fn()) { if (Date.now() > end) throw new Error('timeout'); await new Promise(r => setTimeout(r, 5)); } };
const found = async () => ({ results: [{ state: 'done', tracks: [{ url: 'u', label: 'English', language: 'en', provider: 'p' }] }] });

test('الانتظار: أولوية، إعادة محاولة، مهمة عالقة، ولا ترجمة مكررة', async () => {
  const store = createStore(dir());
  const order = [];
  let flaky = 0;
  const queue = createQueue(store, {
    delayMs: 1, retryBaseMs: 5, jobTimeoutMs: 100, ready: () => true, discover: found, download: async () => srt(2),
    translate: async (_, { title, signal }) => {
      order.push(title);
      if (title === 'flaky' && ++flaky === 1) throw new Error('انقطع الاتصال');
      if (title === 'stuck') await new Promise((_, no) => signal.addEventListener('abort', () => no(new Error('aborted'))));
      return { format: 'srt', content: 'x', engines: ['deepl'] };
    }
  });
  queue.pause();
  queue.add(1, 'normal', [1]);
  queue.add(2, 'watched', [1]);
  queue.add(3, 'flaky', [1]);
  queue.add(4, 'stuck', [1]);
  queue.prioritize('2:1');
  queue.resume();
  await until(() => store.data.jobs['4:1'].status === 'failed' && store.data.jobs['3:1'].status === 'completed');
  assert.equal(order[0], 'watched');
  assert.match(store.data.jobs['4:1'].error, /علقت/);
  assert.equal(store.getTranslation('2:1').engines[0], 'deepl');
  assert.equal(queue.add(2, 'watched', [1]).added, 0);
  queue.stop();
});

test('ملف الحالة التالف يستعاد من النسخة الاحتياطية', () => {
  const path = dir();
  const first = createStore(path);
  first.data.requests['1:1'] = { clients: [] };
  first.save();
  createStore(path); // ينشئ النسخة الاحتياطية
  writeFileSync(join(path, 'state.json'), '{broken');
  assert.ok(createStore(path).data.requests['1:1']);
});

test('لوحة الإدارة: محمية، لا تكشف المفاتيح، وأوامر Anivexa مغلقة، وضغط متدرج', async () => {
  process.env.DEEPL_API_KEY = 'super-secret-key';
  const actions = [];
  const supervisor = { status: () => ({ configured: true, state: 'running' }), start: async () => actions.push('start'), stop: async () => actions.push('stop'), restart: async () => actions.push('restart'), check: async () => actions.push('health') };
  const monitor = createMonitor();
  monitor.log('deepl', 'failed with super-secret-key');
  const store = createStore(dir());
  const app = createApp({ store, queue: createQueue(store), supervisor, monitor, orchestrator: createOrchestrator([deeplEngine({ apiKey: process.env.DEEPL_API_KEY })]), adminToken: 'tok' });
  await new Promise(r => app.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${app.address().port}/api/`;
  const auth = { Authorization: 'Bearer tok' };
  assert.equal((await fetch(base + 'admin/monitor')).status, 401);
  assert.equal((await fetch(base + 'admin/anivexa/stop', { method: 'POST' })).status, 401);
  const text = await (await fetch(base + 'admin/monitor', { headers: auth })).text();
  assert.ok(!text.includes('super-secret-key'));
  await fetch(base + 'admin/anivexa/restart', { method: 'POST', headers: auth });
  assert.equal((await fetch(base + 'admin/anivexa/rm%20-rf', { method: 'POST', headers: auth })).status, 404);
  assert.deepEqual(actions, ['restart']);
  for (const load of [10, 50, 200, 500]) {
    const statuses = await Promise.all(Array.from({ length: load }, () => fetch(base + 'requests/1/1').then(async r => { await r.text(); return r.status; })));
    assert.ok(statuses.every(s => s === 200 || s === 503), String(load));
  }
  assert.equal((await fetch(base + 'requests/1/1')).status, 200);
  assert.equal(redact('Bearer abc123456'), '***');
  app.close();
  delete process.env.DEEPL_API_KEY;
});

test('محرك واحد فقط: يتحمل 429 و503 المؤقتة ولا يفشل الحلقة', async () => {
  let calls = 0;
  const only = engine('gemini', async lines => { calls++; if (calls === 1) throw Object.assign(http(429), { retryAfter: 0.01 }); if (calls < 4) throw http(503); return arabic(lines); }, { parallel: 1, tries: 4 });
  const o = createOrchestrator([only], { retryMs: 1, cooldownMs: 50 });
  assert.ok((await o.translate(srt(10))).content.includes('ع line 9'));
});


test('تحديث مفاتيح المحركات أثناء التشغيل دون كشفها', async () => {
  let usedKey = '';
  const gemini = geminiEngine({ apiKey: 'old-gemini-key', call: async (lines, options) => { usedKey = options.apiKey; return lines; } });
  const deepl = deeplEngine({ apiKey: 'old-deepl-key' });
  const qwen = qwenEngine({ apiKey: 'old-qwen-key' });
  const orchestrator = createOrchestrator([gemini, deepl, qwen]);
  assert.equal(orchestrator.ready(), true);
  const statuses = orchestrator.setCredentials({ gemini: 'new-gemini-key', deepl: null });
  assert.deepEqual(statuses.map(x => x.configured), [true, false, true]);
  await gemini.translate(['Hello'], {});
  assert.equal(usedKey, 'new-gemini-key');
  assert.equal(orchestrator.status().some(x => JSON.stringify(x).includes('new-gemini-key')), false);
  assert.throws(() => orchestrator.setCredentials({ gemini: 'bad key', qwen: null }), /صيغة المفتاح/);
  assert.equal(orchestrator.status().find(x => x.name === 'qwen').configured, true);
  orchestrator.setCredentials({ gemini: null, qwen: null });
  assert.equal(orchestrator.ready(), false);
});


test('واجهة الإدارة تغيّر المفاتيح دون إرجاعها في الاستجابة', async () => {
  const store = createStore(dir());
  const engine = geminiEngine({ apiKey: 'initial-secret', call: async lines => lines });
  const orchestrator = createOrchestrator([engine]);
  const app = createApp({ store, queue: createQueue(store), orchestrator, adminToken: 'admin-test' });
  await new Promise(resolve => app.listen(0, '127.0.0.1', resolve));
  const base = 'http://127.0.0.1:' + app.address().port + '/api/admin/';
  const headers = { Authorization: 'Bearer admin-test', 'Content-Type': 'application/json' };
  try {
    assert.equal((await fetch(base + 'credentials', { method: 'POST', headers, body: JSON.stringify({ gemini: 'replacement-secret' }) })).status, 200);
    const response = await fetch(base + 'monitor', { headers });
    const body = await response.text();
    assert.ok(body.includes('"configured":true'));
    assert.ok(!body.includes('replacement-secret'));
    const cleared = await fetch(base + 'credentials', { method: 'POST', headers, body: JSON.stringify({ gemini: null }) });
    assert.deepEqual((await cleared.json()).engines, [{ name: 'gemini', configured: false }]);
    assert.equal((await fetch(base + 'credentials', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ gemini: 'blocked' }) })).status, 401);
  } finally { app.close(); }
});
