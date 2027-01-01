// خادم ترجمة AnimeHub: تخزين مركزي، طلبات المستخدمين، قائمة الانتظار، ولوحة الإدارة.
import http from 'node:http';
import { readFileSync } from 'node:fs';
import { timingSafeEqual } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { listEpisodes } from '../AnimeHub-Android/src/anivexa.js';
import { createStore } from './store.js';
import { createQueue, jobKey } from './queue.js';
import { createCatalog } from './catalog.js';
import { geminiEngine, deeplEngine, qwenEngine } from './engines.js';
import { createOrchestrator } from './orchestrator.js';
import { createSupervisor } from './supervisor.js';
import { createMonitor, redact } from './monitor.js';
import { fetchSubDLSubtitle } from './subdl.js';
import { fetchAnime } from '../AnimeHub-Android/src/anilist.js';
import { createLibrary, contentHash, inspectSubtitle } from './library.js';
import { SOURCES } from './sources/index.js';
import { LIMITS } from './zip.js';
import { connectCloud, withCloud } from './cloud.js';
import { createAnimeWitcherSource, resolveMediaFire } from './animewitcher.js';

const MAX_REQUESTS = 3000;
const fail = (status, message) => Object.assign(new Error(message), { status });
const positive = value => { const n = Number(value); if (!Number.isInteger(n) || n <= 0 || n > 1e8) throw fail(400, 'anilistId غير صالح'); return n; };
const episodeNumber = value => { const n = Number(value); if (value === null || value === '' || !Number.isFinite(n) || n < 0 || n > 5000) throw fail(400, 'رقم حلقة غير صالح'); return n; };

async function readRaw(req, maxBytes) {
  const chunks = [];
  let size = 0;
  // نجمع البايتات ثم نفك الترميز مرة واحدة حتى لا ينقسم الحرف العربي بين حزمتين.
  for await (const chunk of req) {
    size += chunk.length;
    if (size > maxBytes) throw fail(413, 'طلب كبير');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function readBody(req, maxBytes = 65536) {
  const raw = await readRaw(req, maxBytes);
  try { return JSON.parse(raw.toString('utf8') || '{}') || {}; } catch { throw fail(400, 'JSON غير صالح'); }
}

// مسافات أو علامات تنصيص ملصقة مع المفتاح تسبب HTTP 401.
const cleanKey = value => String(value || '').trim().replace(/^["']+|["']+$/g, '');

export function createApp({ store, queue, adminToken = '', subdlApiKey = '', episodesOf = listEpisodes, catalog = createCatalog(store), orchestrator = null, supervisor = null, monitor = createMonitor(), maxActive = 64, animeInfo = fetchAnime, sources = SOURCES, subdlPerMinute = 60, episodeServerSource = null }) {
  const library = createLibrary(store, { animeInfo });
  const { data } = store;
  const subdlCache = new Map();
  const subdlRunning = new Map();
  const hits = new Map();

  function throttle(client) {
    const minute = Math.floor(Date.now() / 60000);
    const entry = hits.get(client);
    if (entry?.minute !== minute) {
      if (hits.size >= 5000) hits.clear();
      hits.set(client, { minute, count: 1 });
    } else if (++entry.count > subdlPerMinute) throw fail(429, 'طلبات كثيرة، حاول بعد دقيقة');
  }

  // الأسماء تأتي من AniList لا من العميل، حتى لا يحقن أحد ترجمة أنمي آخر في الكاش المشترك.
  async function searchSubDL({ anilistId, title, titles, year, episode }) {
    const signal = AbortSignal.timeout(50000);
    const info = anilistId ? await animeInfo(anilistId).catch(() => null) : null;
    if (info) {
      try {
        const found = await fetchSubDLSubtitle(info.title, episode, { apiKey: subdlApiKey, titles: info.names || [], year: Number(info.year) || 0, signal });
        const total = Number(info.episodes) || 0;
        if (Number.isInteger(episode) && (!total || episode <= total)) {
          try {
            inspectSubtitle(Buffer.from(found.content));
            const key = jobKey(anilistId, episode);
            if (!store.hasTranslation(key)) store.putTranslation(key, { ...found, origin: 'provider', provider: 'SubDL', title: info.title });
          } catch (error) { monitor.log('server', 'لم تُحفظ ترجمة SubDL: ' + error.message); }
        }
        return found;
      } catch (error) { if (error.status !== 404) throw error; }
    }
    // أسماء التطبيق احتياطاً: تُعرض للمستخدم ولا تُنشر في الكاش المشترك.
    return fetchSubDLSubtitle(title, episode, { apiKey: subdlApiKey, titles, year, signal });
  }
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

    if (resource === 'anime4up-servers' && a && b !== undefined) {
      const animeId = positive(a), episode = episodeNumber(b);
      if (req.method === 'GET') {
        const cached = await store.cloud?.getAnime4upEpisodeServers?.(animeId, episode)
          .catch(error => { monitor.log('cloud', error.message); return null; });
        return cached || { items: [], checkedAt: '' };
      }
      if (req.method === 'POST') {
        const body = await readBody(req);
        const sourceEpisodeUrl = String(body.sourceEpisodeUrl || '');
        const items = Array.isArray(body.items) ? body.items.slice(0, 30) : [];
        if (!sourceEpisodeUrl) throw fail(400, 'رابط حلقة Anime4up مطلوب');
        const result = await store.cloud?.putAnime4upEpisodeServers?.(animeId, episode, { sourceEpisodeUrl, items });
        if (!result) throw fail(503, 'كاش D1 غير متصل');
        return result;
      }
      throw fail(405, 'طريقة غير مدعومة');
    }
    if (resource === 'episode-servers' && a === 'resolve' && req.method === 'POST') {
      const body = await readBody(req);
      const animeId = positive(body.animeId), episode = episodeNumber(body.episode);
      const serverType = String(body.serverType || '').toUpperCase(), quality = String(body.quality || '').slice(0, 40);
      const originalUrl = String(body.originalUrl || '');
      if (!['MF','MF2'].includes(serverType)) throw fail(400, 'نوع السيرفر غير مدعوم');
      const cached = await store.cloud?.getEpisodeServers?.(animeId, episode).catch(error => { monitor.log('cloud', error.message); return null; });
      const saved = cached?.items?.find(item => item.serverType === serverType && item.quality === quality && item.originalUrl === originalUrl);
      if (saved?.resolvedUrl) return { resolvedUrl: saved.resolvedUrl, cached: true };
      const resolvedUrl = await resolveMediaFire(originalUrl);
      await store.cloud?.setEpisodeServerResolved?.(animeId, episode, { serverType, quality, originalUrl, resolvedUrl }).catch(error => monitor.log('cloud', error.message));
      return { resolvedUrl, cached: false };
    }
    if (resource === 'episode-servers' && a && b !== undefined && req.method === 'GET') {
      const animeId = positive(a), episode = episodeNumber(b);
      const cached = await store.cloud?.getEpisodeServers?.(animeId, episode).catch(error => { monitor.log('cloud', error.message); return null; });
      const fresh = cached?.checkedAt && Date.now() - Date.parse(cached.checkedAt) < 86400000;
      if (fresh) return { ...cached, cached: true };
      if (!episodeServerSource) return { items: cached?.items || [], cached: Boolean(cached?.items?.length), sourceUnavailable: true };
      try {
        const anime = await animeInfo(animeId);
        if (!anime) throw fail(404, 'تعذر العثور على بيانات الأنمي');
        const found = await episodeServerSource.fetchEpisodeServers({ anime, episode });
        const payload = { animePath: found.animePath, sourceEpisodeId: found.sourceEpisodeId || 'not-found', items: found.items };
        await store.cloud?.putEpisodeServers?.(animeId, episode, payload).catch(error => monitor.log('cloud', error.message));
        return { ...found, cached: false };
      } catch (error) {
        monitor.log('episode-servers', error.message);
        return { items: cached?.items || [], cached: Boolean(cached?.items?.length), sourceUnavailable: true };
      }
    }
    if (resource === 'anime') {
      const anilistId = positive(a);
      if (req.method === 'POST') return catalog.ensure(anilistId);
      const record = catalog.get(anilistId);
      if (!record) throw fail(404, 'غير محفوظ');
      return record;
    }
    if (req.method === 'GET' && resource === 'translations') {
      const key = jobKey(positive(a), episodeNumber(b));
      const have = url.searchParams.get('have') || '';
      const remote = await store.pull?.(key, have);
      if (remote?.unchanged) return { unchanged: true, version: remote.checksum, origin: remote.origin };
      const found = store.getTranslation(key);
      // 503 لا 404 عند تعطل السحابة، حتى لا يحذف التطبيق نسخته المحفوظة.
      if (!found && remote?.unavailable) throw fail(503, 'الكاش السحابي غير متاح مؤقتاً');
      if (!found) throw fail(404, 'لا توجد ترجمة');
      // التطبيق يرسل نسخة الكاش؛ إن لم تتغير لا نعيد إرسال المحتوى.
      const version = found.sha256 || contentHash(found.content);
      if (have === version) return { unchanged: true, version, origin: found.origin };
      return { ...found, version };
    }
    // بحث مباشر عن ترجمة عربية جاهزة، مع إبقاء مفتاح SubDL على الخادم.
    if (req.method === 'POST' && resource === 'subdl') {
      const body = await readBody(req);
      const title = String(body.title || '').trim().slice(0, 160);
      if (!title) throw fail(400, 'اسم الأنمي مطلوب');
      const episode = episodeNumber(body.episode);
      const titles = (Array.isArray(body.titles) ? body.titles : []).slice(0, 20).map(v => String(v).slice(0, 160));
      const year = Number(String(body.year || '').match(/\d{4}/)?.[0]) || 0;
      const anilistId = body.anilistId === undefined ? 0 : positive(body.anilistId);
      // الكاش المركزي أولاً: لا نتصل بـ SubDL لحلقة محفوظة.
      if (anilistId) {
        const id = jobKey(anilistId, episode);
        await store.pull?.(id);
        const stored = store.getTranslation(id);
        if (stored) return { content: stored.content, format: stored.format, origin: stored.origin, provider: stored.provider || 'SubDL' };
      }
      if (!subdlApiKey) throw fail(503, 'مفتاح SubDL غير مضبوط على الخادم');
      // الكاش يحفظ حصة SubDL اليومية، ولا نحفظ فيه إلا الملفات التي نجحت.
      const key = JSON.stringify([anilistId, title, titles, episode, year]);
      let found = subdlCache.get(key);
      if (!found) {
        let running = subdlRunning.get(key);
        if (!running) {
          throttle(req.socket.remoteAddress);
          running = searchSubDL({ anilistId, title, titles, year, episode }).finally(() => subdlRunning.delete(key));
          subdlRunning.set(key, running);
        }
        found = await running;
        // مع معرف AniList يكفي المخزن، ولا نبقي نسخة قد يحذفها المدير في الذاكرة.
        if (anilistId && store.hasTranslation(jobKey(anilistId, episode))) return { ...found, origin: 'provider', provider: 'SubDL' };
        if (subdlCache.size >= 100) subdlCache.delete(subdlCache.keys().next().value);
        subdlCache.set(key, found);
      }
      return { ...found, origin: 'provider', provider: 'SubDL' };
    }
    if (req.method === 'GET' && resource === 'requests') {
      const key = jobKey(positive(a), episodeNumber(b));
      queue.prioritize?.(key); // فتح الحلقة في التطبيق يقدمها في الانتظار.
      return info(key, url.searchParams.get('client'));
    }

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
    if (req.method === 'GET' && a === 'episode-servers') {
      if (!store.cloud?.listEpisodeServers) return { enabled: false, items: [] };
      return { enabled: true, ...(await store.cloud.listEpisodeServers()) };
    }
    if (req.method === 'GET' && a === 'state') {
      return {
        paused: data.paused, pausedReason: data.pausedReason,
        requests: Object.entries(data.requests).map(([key, { clients, ...r }]) => ({ key, ...r, count: clients.length, jobStatus: episodeStatus(key) })),
        jobs: Object.entries(data.jobs).map(([key, { partial, ...job }]) => ({ key, ...job }))
      };
    }
    if (req.method === 'GET' && a === 'monitor') {
      return {
        server: monitor.snapshot(), anivexa: supervisor?.status() || { state: 'unconfigured' },
        engines: orchestrator?.status() || [], settings: orchestrator?.settings() || null,
        queue: { paused: data.paused, pausedReason: data.pausedReason, ...queue.counts?.() }
      };
    }
    if (a === 'cloud') {
      const cloud = store.cloud;
      const pending = Object.keys(data.cloudPending || {}).length;
      if (req.method === 'GET') {
        if (!cloud) return { enabled: false, pending, items: [] };
        try {
          if (b === 'stats') return { enabled: true, pending, ...await cloud.stats() };
          const id = url.searchParams.get('anilistId');
          const episode = url.searchParams.get('episode');
          return { enabled: true, pending, items: await cloud.list({ anilistId: id ? positive(id) : 0, episode: episode ? episodeNumber(episode) : undefined }) };
        } catch (error) {
          if (error.status === 400) throw error;
          monitor.log('cloud', error.message);
          throw fail(502, 'تعذر الاتصال بالكاش السحابي');
        }
      }
      if (!cloud) throw fail(503, 'الكاش السحابي غير مضبوط على الخادم');
      if (b === 'sync') { store.syncAll(); store.retryPending(); return { queued: Object.keys(data.cloudPending).length }; }
      if (b === 'delete') {
        const body = await readBody(req);
        const anilistId = positive(body.anilistId);
        const episode = episodeNumber(body.episode);
        const key = jobKey(anilistId, episode);
        if (store.hasTranslation(key)) library.remove(anilistId, episode);
        else store.deleteTranslation(key);
        subdlCache.clear();
        await store.idle(key);
        return { ok: true, pending: Boolean(data.cloudPending[key]) };
      }
      throw fail(404, 'غير موجود');
    }
    if (req.method === 'GET' && a === 'sources') return { sources: sources.map(({ fetchRange, ...info }) => info) };
    if (req.method === 'GET' && a === 'library') {
      if (b === undefined) return library.overview();
      const anilistId = positive(b);
      if (path[4] === undefined) return { anilistId, episodes: store.listTranslations().filter(item => item.anilistId === anilistId).sort((x, y) => x.episode - y.episode) };
      const found = store.getTranslation(jobKey(anilistId, episodeNumber(path[4])));
      if (!found) throw fail(404, 'لا توجد ترجمة');
      const { content, ...meta } = found;
      return { ...meta, preview: content.slice(0, 4000) };
    }
    if (req.method !== 'POST') throw fail(404, 'غير موجود');
    // رفع ثنائي (ZIP أو ملف واحد) بلا base64. المصادقة تمت قبل قراءة الجسم.
    if (a === 'library' && b === 'stage') {
      const anilistId = positive(url.searchParams.get('anilistId'));
      return library.stage({ anilistId, fileName: url.searchParams.get('name'), bytes: await readRaw(req, LIMITS.zipBytes) });
    }
    const body = await readBody(req, a === 'import' ? 12 * 1024 * 1024 : a === 'library' ? 512 * 1024 : 65536);
    if (a === 'import') {
      const anilistId = positive(body.anilistId);
      const episode = episodeNumber(body.episode);
      const fileName = String(body.fileName || '').slice(0, 240);
      if (!/\.(ass|ssa|srt|vtt)$/i.test(fileName)) throw fail(400, 'الصيغ المدعومة: ASS وSSA وSRT وVTT');
      const encoded = String(body.contentBase64 || '');
      if (!encoded || encoded.length > 11 * 1024 * 1024 || !/^[A-Za-z0-9+/]*={0,2}$/.test(encoded)) throw fail(400, 'محتوى الملف غير صالح أو كبير جداً');
      return library.importOne({ anilistId, episode, bytes: Buffer.from(encoded, 'base64'), sourceFile: fileName, replace: body.replace === true, provider: body.provider, translator: body.translator, release: body.release, title: body.title });
    }
    if (a === 'library') {
      if (b === 'commit') return library.commit(body);
      if (b === 'delete') return library.remove(positive(body.anilistId), episodeNumber(body.episode));
      if (b === 'move') {
        const place = v => ({ anilistId: positive(v?.anilistId), episode: episodeNumber(v?.episode) });
        return library.move(place(body.from), place(body.to), body.replace === true);
      }
      if (b === 'source') {
        const source = sources.find(item => item.id === body.id && item.mode === 'remote');
        if (!source) throw fail(400, 'هذا المصدر يدوي: ارفع ملفاته');
        if (body.rightsConfirmed !== true) throw fail(400, 'أكد أولاً أن لك حق إعادة توزيع هذه الملفات');
        const files = await source.fetchRange({ folder: body.folder, from: Number(body.from), to: Number(body.to) });
        const results = [];
        for (const file of files) {
          const preview = await library.stage({ anilistId: source.anilistId, fileName: file.name, bytes: file.bytes });
          for (const item of preview.items) results.push(item.status === 'ready'
            ? library.commit({ token: preview.token, provider: source.label, items: [{ id: item.id, episode: item.episode }] }).results[0]
            : { name: item.name, added: false, reason: item.reasons.join('، ') });
        }
        return { added: results.filter(r => r.added).length, results };
      }
      throw fail(404, 'غير موجود');
    }
    if (a === 'credentials') {
      if (!orchestrator?.setCredentials) throw fail(503, 'إدارة مفاتيح المحركات غير متاحة');
      try { return { engines: orchestrator.setCredentials(body) }; }
      catch (error) { throw fail(400, error.message); }
    }
    if (a === 'settings' || a === 'engines') {
      if (!orchestrator) throw fail(503, 'المحركات غير متاحة');
      return a === 'settings' ? orchestrator.update(body) : { results: await orchestrator.test() };
    }
    if (a === 'anivexa') {
      if (!supervisor?.status().configured) throw fail(503, 'اضبط ANIVEXA_DIR على مجلد Anivexa أولاً');
      // قائمة أوامر مغلقة: لا يُنفذ أي نص قادم من الواجهة.
      const actions = { start: () => supervisor.start(), stop: () => supervisor.stop(), restart: () => supervisor.restart(), health: () => supervisor.check() };
      if (!Object.hasOwn(actions, b)) throw fail(404, 'غير موجود');
      try { return await actions[b](); } catch (error) { throw fail(409, redact(error.message)); }
    }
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
      if (!wanted || wanted === 'all') episodes = await episodesOf(anilistId, { concurrency: 5 });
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

  let activeRequests = 0;
  return http.createServer(async (req, res) => {
    const headers = {
      'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type,Authorization', 'Access-Control-Allow-Private-Network': 'true',
      'X-Content-Type-Options': 'nosniff'
    };
    const send = (status, body, type = 'application/json; charset=utf-8') => { res.writeHead(status, { ...headers, 'Content-Type': type }); res.end(body); };
    const started = Date.now();
    activeRequests += 1;
    monitor.active(activeRequests);
    res.on('close', () => { activeRequests -= 1; monitor.active(activeRequests); monitor.request(Date.now() - started); });
    try {
      if (req.method === 'OPTIONS') return send(204, '');
      if (activeRequests > maxActive) throw fail(503, 'الخادم مشغول، حاول بعد قليل');
      const url = new URL(req.url, 'http://localhost');
      if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/admin')) return send(200, page, 'text/html; charset=utf-8');
      send(200, JSON.stringify(await route(req, url)));
    } catch (error) {
      // الأخطاء غير المتوقعة تُسجل على الخادم فقط ولا تكشف تفاصيلها للعميل.
      if (!error.status) monitor.log('server', error.stack || error.message);
      send(error.status || 500, JSON.stringify({ error: error.status ? error.message : 'خطأ في الخادم' }));
    }
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const env = process.env;
  const dataDir = env.DATA_DIR || fileURLToPath(new URL('./data', import.meta.url));
  let store = createStore(dataDir);
  const monitor = createMonitor();
  let cloudState = 'غير مضبوط (الترجمات على هذا الجهاز فقط)';
  try {
    const cloud = connectCloud(env, { log: monitor.log });
    if (cloud) {
      store = withCloud(store, cloud, { log: monitor.log });
      cloudState = 'مضبوط (لم يُختبر الاتصال بعد)';
      store.retryPending();
      setInterval(() => store.retryPending(), 60000).unref();
    }
  } catch (error) { cloudState = 'تعذرت التهيئة: ' + error.message; }
  const orchestrator = createOrchestrator([
    geminiEngine({ apiKey: env.GEMINI_API_KEY, fast: env.TRANSLATE_MODE === 'fast' }),
    deeplEngine({ apiKey: env.DEEPL_API_KEY }),
    qwenEngine({ apiKey: env.DASHSCOPE_API_KEY, baseUrl: env.QWEN_BASE_URL || undefined, model: env.QWEN_MODEL || undefined })
  ], {
    settings: store.data.settings, log: monitor.log,
    onSettings: settings => { store.data.settings = settings; store.save(); }
  });
  let queue = null;
  const supervisor = createSupervisor({
    dir: env.ANIVEXA_DIR || '', command: env.ANIVEXA_CMD || 'node server.js', port: Number(env.ANIVEXA_PORT) || 4000,
    pidFile: dataDir + '/anivexa.pid', log: monitor.log,
    maxRssMb: Number(env.ANIVEXA_MAX_RSS_MB) || 700,
    preventiveMs: (Number(env.ANIVEXA_PREVENTIVE_HOURS) || 0) * 3600000,
    canRestartNow: () => !queue?.discovering()
  });
  queue = createQueue(store, {
    subdlApiKey: cleanKey(env.SUBDL_API_KEY),
    concurrency: Math.min(3, Math.max(1, Number(env.QUEUE_CONCURRENCY) || 1)),
    delayMs: Number(env.QUEUE_DELAY_MS) || 5000,
    translate: orchestrator.translate,
    ready: orchestrator.ready,
    canRun: () => !monitor.underPressure() && !['starting', 'restarting'].includes(supervisor.status().state)
  });
  const port = Number(env.PORT) || 4002;
  const host = env.HOST || '127.0.0.1';
  createApp({ store, queue, orchestrator, supervisor, monitor, episodeServerSource: createAnimeWitcherSource({ apiKey: cleanKey(env.ANIMEWITCHER_FIREBASE_API_KEY) || 'AIzaSyAcbWRwfFNnCpoydDXlEALWnM_TYVcJOMU' }), adminToken: env.ADMIN_TOKEN || '', subdlApiKey: cleanKey(env.SUBDL_API_KEY), subdlPerMinute: Number(env.SUBDL_PER_MINUTE) || 60 }).listen(port, host, async () => {
    console.log(`AnimeHub translation server: http://${host}:${port}/admin`);
    if (!env.ADMIN_TOKEN) console.log('تنبيه: ADMIN_TOKEN غير مضبوط، لوحة الإدارة معطلة');
    for (const engine of orchestrator.status()) console.log(`${engine.label}: ${engine.configured ? 'مضبوط' : 'غير مضبوط'}`);
    console.log('SubDL: ' + (env.SUBDL_API_KEY ? 'مضبوط' : 'غير مضبوط (اضبط SUBDL_API_KEY)'));
    console.log('الكاش السحابي: ' + cloudState);
    console.log('وضع Gemini: ' + (env.TRANSLATE_MODE === 'fast' ? 'سريع' : 'دقيق'));
    await supervisor.boot(env.ANIVEXA_AUTOSTART !== 'false');
    console.log('Anivexa: ' + supervisor.status().state + ' ' + supervisor.status().message);
    queue.start();
  });
  let closing = false;
  for (const name of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(name, async () => {
    if (closing) return;
    closing = true;
    await supervisor.shutdown();
    process.exit(0);
  });
  process.on('unhandledRejection', error => monitor.log('server', error?.stack || String(error)));
}
