// خادم ترجمة AnimeHub: تخزين مركزي، طلبات المستخدمين، قائمة الانتظار، ولوحة الإدارة.
import http from 'node:http';
import { readFileSync } from 'node:fs';
import { timingSafeEqual } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { listEpisodes } from '../AnimeHub-Android/src/anivexa.js';
import { createStore } from './store.js';
import { createQueue, jobKey } from './queue.js';
import { createCatalog } from './catalog.js';

const MAX_REQUESTS = 3000;
const fail = (status, message) => Object.assign(new Error(message), { status });
const positive = value => { const n = Number(value); if (!Number.isInteger(n) || n <= 0 || n > 1e8) throw fail(400, 'anilistId غير صالح'); return n; };
const episodeNumber = value => { const n = Number(value); if (value === null || value === '' || !Number.isFinite(n) || n < 0 || n > 5000) throw fail(400, 'رقم حلقة غير صالح'); return n; };

async function readBody(req) {
  let body = '';
  for await (const chunk of req) {
    body += chunk;
    if (body.length > 65536) throw fail(413, 'طلب كبير');
  }
  try { return JSON.parse(body || '{}') || {}; } catch { throw fail(400, 'JSON غير صالح'); }
}

export function createApp({ store, queue, adminToken = '', episodesOf = listEpisodes, catalog = createCatalog(store) }) {
  const { data } = store;
  const page = readFileSync(fileURLToPath(new URL('./admin.html', import.meta.url)));

  function authorize(req) {
    if (!adminToken) throw fail(503, 'اضبط ADMIN_TOKEN على الخادم أولاً');
    const given = Buffer.from(String(req.headers.authorization || '').replace(/^Bearer /, ''));
    const expected = Buffer.from(adminToken);
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) throw fail(401, 'رمز الإدارة غير صحيح');
  }

  const episodeStatus = key => store.hasTranslation(key) ? 'completed' : data.jobs[key]?.status || data.requests[key]?.status || 'none';
  const info = (key, client) => ({ status: episodeStatus(key), count: data.requests[key]?.clients.length || 0, mine: Boolean(data.requests[key]?.clients.includes(client)) });

  async function route(req, url) {
    const path = url.pathname.split('/').filter(Boolean);
    const [root, resource, a, b] = path;
    if (root !== 'api') throw fail(404, 'غير موجود');

    if (resource === 'anime') {
      const anilistId = positive(a);
      if (req.method === 'POST') return catalog.ensure(anilistId);
      const record = catalog.get(anilistId);
      if (!record) throw fail(404, 'غير محفوظ');
      return record;
    }
    if (req.method === 'GET' && resource === 'translations') {
      const found = store.getTranslation(jobKey(positive(a), episodeNumber(b)));
      if (!found) throw fail(404, 'لا توجد ترجمة');
      return found;
    }
    if (req.method === 'GET' && resource === 'requests') return info(jobKey(positive(a), episodeNumber(b)), url.searchParams.get('client'));

    if (req.method === 'POST' && resource === 'requests') {
      const body = await readBody(req);
      const anilistId = positive(body.anime?.anilistId);
      const episode = episodeNumber(body.episode);
      const client = String(body.clientId || '');
      if (!/^[a-f0-9]{16,64}$/.test(client)) throw fail(400, 'clientId غير صالح');
      const key = jobKey(anilistId, episode);
      let request = data.requests[key];
      if (!request) {
        if (Object.keys(data.requests).length >= MAX_REQUESTS) throw fail(429, 'قائمة الطلبات ممتلئة');
        const poster = String(body.anime.poster || '');
        request = data.requests[key] = {
          anilistId, episode, title: String(body.anime.title || '').slice(0, 200),
          poster: /^https:\/\//.test(poster) ? poster.slice(0, 500) : '',
          clients: [], status: 'pending', createdAt: new Date().toISOString()
        };
      }
      const episodeId = String(body.episodeId || '');
      if (/^[\w\/.:-]{1,200}$/.test(episodeId)) request.episodeId = episodeId;
      if (!request.clients.includes(client) && request.clients.length < 10000) request.clients.push(client);
      store.save();
      return info(key, client);
    }

    if (resource !== 'admin') throw fail(404, 'غير موجود');
    authorize(req);
    if (req.method === 'GET' && a === 'state') {
      return {
        paused: data.paused, pausedReason: data.pausedReason,
        requests: Object.entries(data.requests).map(([key, { clients, ...r }]) => ({ key, ...r, count: clients.length, jobStatus: episodeStatus(key) })),
        jobs: Object.entries(data.jobs).map(([key, { partial, ...job }]) => ({ key, ...job }))
      };
    }
    if (req.method !== 'POST') throw fail(404, 'غير موجود');
    const body = await readBody(req);
    if (a === 'decide') {
      if (!['approve', 'reject'].includes(body.action) || !Array.isArray(body.keys)) throw fail(400, 'طلب غير صالح');
      let added = 0;
      let skipped = 0;
      for (const key of body.keys) {
        const request = data.requests[key];
        if (!request) continue;
        request.status = body.action === 'approve' ? 'approved' : 'rejected';
        if (body.action === 'approve') {
          const result = queue.add(request.anilistId, request.title, [request.episode]);
          added += result.added;
          skipped += result.skipped;
        } else if (data.jobs[key]?.status === 'pending') delete data.jobs[key];
      }
      store.save();
      return { added, skipped };
    }
    if (a === 'enqueue') {
      const anilistId = positive(body.anilistId);
      const title = String(body.title || 'AniList ' + anilistId).slice(0, 200);
      let episodes;
      const wanted = String(body.episodes || '').trim();
      if (!wanted || wanted === 'all') episodes = await episodesOf(anilistId);
      else {
        const set = new Set();
        for (const part of wanted.split(/[,،]/)) {
          const range = part.trim().match(/^(\d+)\s*-\s*(\d+)$/);
          if (!range) set.add(episodeNumber(part.trim()));
          else {
            const [from, to] = [episodeNumber(range[1]), episodeNumber(range[2])];
            for (let n = from; n <= to; n += 1) set.add(n);
          }
        }
        episodes = [...set];
      }
      if (!episodes.length) throw fail(404, 'لم تُعرف أي حلقة لهذا الأنمي');
      return queue.add(anilistId, title, episodes);
    }
    if (a === 'pause') { queue.pause(); return { ok: true }; }
    if (a === 'resume') { queue.resume(); return { ok: true }; }
    if (a === 'retry') return { retried: queue.retry() };
    throw fail(404, 'غير موجود');
  }

  return http.createServer(async (req, res) => {
    const headers = {
      'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type,Authorization', 'Access-Control-Allow-Private-Network': 'true',
      'X-Content-Type-Options': 'nosniff'
    };
    const send = (status, body, type = 'application/json; charset=utf-8') => { res.writeHead(status, { ...headers, 'Content-Type': type }); res.end(body); };
    try {
      if (req.method === 'OPTIONS') return send(204, '');
      const url = new URL(req.url, 'http://localhost');
      if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/admin')) return send(200, page, 'text/html; charset=utf-8');
      send(200, JSON.stringify(await route(req, url)));
    } catch (error) {
      if (!error.status) console.error(error);
      send(error.status || 500, JSON.stringify({ error: error.status ? error.message : error.message || 'خطأ في الخادم' }));
    }
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const env = process.env;
  const store = createStore(env.DATA_DIR || fileURLToPath(new URL('./data', import.meta.url)));
  const queue = createQueue(store, {
    apiKey: env.GEMINI_API_KEY || '',
    concurrency: Math.min(3, Math.max(1, Number(env.QUEUE_CONCURRENCY) || 1)),
    delayMs: Number(env.QUEUE_DELAY_MS) || 5000,
    fast: env.TRANSLATE_MODE === 'fast'
  });
  const port = Number(env.PORT) || 4002;
  const host = env.HOST || '127.0.0.1';
  createApp({ store, queue, adminToken: env.ADMIN_TOKEN || '' }).listen(port, host, () => {
    console.log(`AnimeHub translation server: http://${host}:${port}/admin`);
    if (!env.ADMIN_TOKEN) console.log('تنبيه: ADMIN_TOKEN غير مضبوط، لوحة الإدارة معطلة');
    if (!env.GEMINI_API_KEY) console.log('تنبيه: GEMINI_API_KEY غير مضبوط، الترجمة الآلية معطلة');
    console.log('وضع الترجمة: ' + (env.TRANSLATE_MODE === 'fast' ? 'سريع' : 'دقيق'));
    queue.start();
  });
}
