// الكاش السحابي تحت مخزن الخادم المحلي. لا يصل إليه التطبيق مباشرة.
// المزود أي كائن فيه get/put/remove/list/stats؛ الحالي Cloudflare Worker (server/worker/).
import { inspectSubtitle } from './library.js';

const fail = (status, message) => Object.assign(new Error(message), { status });

export function createWorkerCache({ url, apiKey, timeoutMs = 15000, missTtlMs = 5 * 60000, now = Date.now, log = () => {}, fetcher = (...args) => fetch(...args) }) {
  const base = url.replace(/\/+$/, '') + '/v1/';
  const misses = new Map();
  const path = key => 'subtitles/' + encodeURIComponent(key);

  async function call(route, { method = 'GET', body, timeout = timeoutMs } = {}) {
    let response;
    try {
      response = await fetcher(base + route, {
        method, headers: { Authorization: 'Bearer ' + apiKey, ...(body ? { 'Content-Type': 'application/json' } : {}) },
        body: body && JSON.stringify(body), signal: AbortSignal.timeout(timeout)
      });
    } catch (error) {
      // السبب الفعلي (مهلة، DNS، انقطاع) يظهر في "مراقبة الخوادم".
      throw fail(504, `تعذر الاتصال بالكاش السحابي (${error.cause?.code || error.name || error.message})`);
    }
    const data = await response.json().catch(() => null);
    // 404 من عنوان خاطئ لا يعني "لا توجد ترجمة".
    if (response.ok && data) return data;
    if (response.status === 404 && data?.error === 'لا توجد ترجمة') return null;
    throw fail(response.ok ? 502 : response.status, data?.error || 'الكاش السحابي HTTP ' + response.status);
  }

  /** يعيد null إن لم توجد، ويرمي خطأ إن تعذر الوصول. */
  async function get(key, have = '') {
    if (misses.get(key) > now()) return null;
    const found = await call(path(key) + (have ? '?have=' + encodeURIComponent(have) : ''));
    if (!found) {
      if (misses.size >= 2000) misses.delete(misses.keys().next().value);
      misses.set(key, now() + missTtlMs);
      return null;
    }
    if (found.unchanged) return found;
    let file;
    try { file = inspectSubtitle(Buffer.from(found.content)); } catch {}
    if (file?.sha256 !== found.checksum) {
      log('cloud', 'ملف تالف حُذف من السحابة: ' + key);
      await remove(key).catch(error => log('cloud', error.message));
      return null;
    }
    const { checksum, storagePath, size, cues, animeId, episodeNumber, language, source, createdAt, updatedAt, ...meta } = found;
    return { ...meta, content: file.content, format: file.format, sha256: file.sha256, provider: meta.provider || source, importedAt: updatedAt };
  }

  async function put(key, value, { createOnly = false, force = false } = {}) {
    const file = inspectSubtitle(Buffer.from(String(value.content || ''))); // يرفض الفارغ والتالف وغير العربي
    const origin = value.origin || 'provider';
    const result = await call(path(key) + (force ? '?force=1' : createOnly ? '?createOnly=1' : ''), {
      method: 'PUT', timeout: Math.max(timeoutMs, 30000), // الرفع المنقطع قد يكتمل بعد حذف لاحق
      body: { ...value, content: file.content, format: file.format, checksum: file.sha256, cues: file.cues, origin, source: value.provider || origin }
    });
    misses.delete(key);
    return result;
  }

  async function remove(key) {
    await call(path(key), { method: 'DELETE' });
    misses.delete(key);
  }

  async function list({ anilistId, episode } = {}) {
    const { items } = await call('subtitles' + (anilistId ? '?anilistId=' + anilistId : ''));
    return episode === undefined ? items : items.filter(item => item.episodeNumber === episode);
  }

  async function getEpisodeServers(animeId, episode) { return call('episode-servers/' + encodeURIComponent(animeId) + '/' + encodeURIComponent(episode)); }
  async function putEpisodeServers(animeId, episode, payload) { return call('episode-servers/' + encodeURIComponent(animeId) + '/' + encodeURIComponent(episode), { method: 'PUT', body: payload }); }
  async function setEpisodeServerResolved(animeId, episode, item) { return call('episode-servers/resolve', { method: 'POST', body: { animeId, episode, ...item } }); }
  async function listEpisodeServers() { return call('episode-servers?limit=200'); }
  async function getAnime4upEpisodeServers(animeId, episode) {
    return call('anime4up-servers/' + encodeURIComponent(animeId) + '/' + encodeURIComponent(episode));
  }
  async function putAnime4upEpisodeServers(animeId, episode, payload) {
    return call('anime4up-servers/' + encodeURIComponent(animeId) + '/' + encodeURIComponent(episode), { method: 'POST', body: payload });
  }
  return { get, put, remove, list, getEpisodeServers, putEpisodeServers, setEpisodeServerResolved, listEpisodeServers, getAnime4upEpisodeServers, putAnime4upEpisodeServers, stats: () => call('stats') };
}

/** يعيد null إن لم تضبط المتغيرات. */
export function connectCloud(env, options = {}) {
  const url = String(env.CACHE_WORKER_URL || '').trim();
  const apiKey = String(env.CACHE_API_KEY || '').trim();
  if (!url || !apiKey) return null;
  // السر لا يرسل دون تشفير إلا لنفس الجهاز (للتجربة المحلية).
  if (!/^https:\/\/|^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?(\/|$)/.test(url)) throw new Error('CACHE_WORKER_URL يجب أن يبدأ بـ https');
  return createWorkerCache({ url, apiKey, ...options });
}

/** السحابة المشتركة: رفع المدير، والترجمة الآلية، وSubDL. عربية مزودات الفيديو لا تُرفع. */
export const shareable = value => value.origin === 'archive' || value.origin === 'machine' || value.provider === 'SubDL';

/**
 * يغلف المخزن المحلي: القراءة المحلية أولاً ثم السحابة، والكتابة والحذف يُنسخان للسحابة.
 * ما فشل بسبب انقطاع يبقى في data.cloudPending ويعاد لاحقاً.
 */
export function withCloud(store, cloud, { log = () => {} } = {}) {
  const data = store.data;
  data.cloudPending ||= {};
  const pulling = new Map();
  const generation = new Map(); // يتغير مع كل رفع أو حذف محلي.
  const queued = new Map();
  let chain = Promise.resolve();
  let seq = Date.now();

  let fullUntil = 0; // الحد بلغ: لا نكرر محاولات الرفع ساعة، والحذف والقراءة مستمران.
  async function send(key) {
    const entry = data.cloudPending[key];
    if (!entry || (entry.action !== 'delete' && Date.now() < fullUntil)) return true;
    try {
      const value = entry.action === 'delete' ? null : store.getTranslation(key);
      if (entry.action === 'delete') await cloud.remove(key);
      else if (value && shareable(value)) await cloud.put(key, value, { createOnly: entry.action === 'sync', force: entry.action === 'force' });
    } catch (error) {
      log('cloud', `${key}: ${error.message}`);
      if (error.status === 507) { fullUntil = Date.now() + 3600000; return true; }
      if (error.status !== 400 && error.status !== 413) return false; // عطل مؤقت: يبقى في الانتظار
    }
    // إن وصلت عملية أحدث أثناء الإرسال تبقى في الانتظار.
    if (data.cloudPending[key]?.seq === entry.seq) delete data.cloudPending[key];
    store.save();
    return true;
  }
  // عمليات الكتابة بالتسلسل، ولا يتكرر المفتاح الواحد في الطابور.
  function enqueue(key) {
    if (!queued.has(key)) {
      const task = chain.then(() => { queued.delete(key); return send(key); })
        .catch(error => { log('cloud', error.message); return false; });
      queued.set(key, task);
      chain = task;
    }
    return queued.get(key);
  }
  function mark(key, action) {
    generation.set(key, (generation.get(key) || 0) + 1);
    data.cloudPending[key] = { action, seq: ++seq };
    store.save();
    return enqueue(key);
  }

  async function fetchRemote(key, have) {
    const before = generation.get(key);
    try {
      const found = await cloud.get(key, have);
      // رفع أو حذف المدير أثناء التنزيل: المحلي هو الأحدث.
      if (generation.get(key) !== before) return null;
      if (found && !found.unchanged && !store.hasTranslation(key)) store.putTranslation(key, found);
      return found;
    } catch (error) {
      log('cloud', `${key}: ${error.message}`);
      return { unavailable: true }; // تعطل الكاش لا يوقف مصادر الترجمة المعتادة.
    }
  }

  return {
    ...store,
    cloud,
    putTranslation: (key, value, { force = false } = {}) => { store.putTranslation(key, value); mark(key, force ? 'force' : 'put'); },
    deleteTranslation: key => { store.deleteTranslation(key); mark(key, 'delete'); },
    /** يضمن وجود نسخة محلية إن كانت في السحابة. الطلبات المتزامنة تتشارك تنزيلاً واحداً. */
    pull(key, have = '') {
      if (store.hasTranslation(key) || data.cloudPending[key]?.action === 'delete') return Promise.resolve(null);
      const id = key + '|' + have;
      if (!pulling.has(id)) pulling.set(id, fetchRemote(key, have).finally(() => pulling.delete(id)));
      return pulling.get(id);
    },
    async retryPending() {
      // ملف واحد متعثر لا يوقف البقية. ثلاثة إخفاقات متتالية تعني أن الخدمة متوقفة.
      let failures = 0;
      for (const key of Object.keys(data.cloudPending)) {
        if (await enqueue(key)) { failures = 0; continue; }
        // المتعثر ينتقل إلى آخر الطابور.
        const entry = data.cloudPending[key];
        if (entry) { delete data.cloudPending[key]; data.cloudPending[key] = entry; store.save(); }
        if (++failures >= 3) break;
      }
    },
    syncAll() {
      for (const { key } of store.listTranslations()) data.cloudPending[key] ||= { action: 'sync', seq: ++seq };
      store.save();
      return Object.keys(data.cloudPending).length;
    },
    idle: key => (key ? queued.get(key) || Promise.resolve() : chain)
  };
}
