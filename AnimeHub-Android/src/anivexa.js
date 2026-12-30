import { fetchJson } from './net.js';
import { resolveAniListId } from './anilist.js';

export const API_BASE = 'http://127.0.0.1:4000';
// قائمة مزودات Anivexa 2.3. لإضافة مزود جديد أضف اسمه هنا.
export const PROVIDERS = ['anizone', 'anikoto', 'reanime', 'animedunya', 'animeonsen', 'anihq', 'animegg',
  'animenosub', 'pahenime', 'animesalt', 'kaa', 'anipm', 'animeheaven', 'mmani'];

const LIST_TIMEOUT = 45000;
const WATCH_TIMEOUT = 30000;
const listCache = new Map();

export function episodeList(entry) {
  const episodes = Array.isArray(entry) ? entry : entry?.episodes;
  if (Array.isArray(episodes)) return episodes;
  return Array.isArray(episodes?.sub) ? episodes.sub : [];
}

export function watchPath(provider, anilistId, item) {
  const id = String(item?.id ?? item?.episodeId ?? '');
  // Anivexa يعيد المسار كاملاً: watch/<provider>/<anilistId>/sub/<provider>-<n>
  if (/^\/?watch\//.test(id)) return '/' + id.replace(/^\//, '').split('/').map(encodeURIComponent).join('/');
  const slug = id.startsWith(provider + '-') ? id : provider + '-' + (id || item.number);
  return `/watch/${provider}/${anilistId}/sub/${encodeURIComponent(slug)}`;
}

const absolute = url => {
  if (typeof url !== 'string' || !url.trim()) return '';
  try {
    const parsed = new URL(url, API_BASE);
    return /^https?:$/.test(parsed.protocol) ? parsed.href : '';
  } catch { return ''; }
};

export function isArabicTrack(track) {
  return /^(ar|ara)(?:[-_]|$)/i.test(track.language) || /arabic|العربية|عربي/i.test(track.label);
}

export function parseWatch(data, provider) {
  const tracks = [];
  const streams = [];
  const seen = new Set();
  function addTrack(item, headers) {
    const url = absolute(item?.url || item?.file || item?.src);
    if (!url || seen.has(url) || /thumb|chapter|sprite|storyboard/i.test(item.kind || item.label || '')) return;
    seen.add(url);
    const ext = url.split(/[?#]/)[0].split('.').pop().toLowerCase();
    tracks.push({
      url,
      label: String(item.label || item.title || item.language || item.srclang || 'ترجمة'),
      language: String(item.srclang || item.lang || item.languageCode || item.language || ''),
      format: String(item.format || (['ass', 'ssa', 'srt', 'vtt'].includes(ext) ? ext : 'auto')).toLowerCase(),
      default: Boolean(item.default),
      headers: item.headers || headers || (provider === 'anizone' ? { Referer: 'https://anizone.to/' } : null),
      provider
    });
  }
  function walk(node, headers) {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) { node.forEach(child => walk(child, headers)); return; }
    const own = node.headers && typeof node.headers === 'object' ? node.headers
      : typeof node.referer === 'string' && node.referer ? { Referer: node.referer } : headers;
    if (Array.isArray(node.subtitles)) node.subtitles.forEach(item => addTrack(item, own));
    for (const [key, value] of Object.entries(node)) if (key !== 'subtitles' && key !== 'headers') walk(value, own);
  }
  walk(data, null);
  for (const stream of Array.isArray(data?.streams) ? data.streams : []) {
    const url = absolute(stream?.url);
    const type = String(stream?.type || (url.includes('.m3u8') ? 'hls' : url.includes('.mp4') ? 'mp4' : '')).toLowerCase();
    const host = (() => { try { return new URL(url).hostname.toLowerCase(); } catch { return ''; } })();
    const path = (() => { try { return new URL(url).pathname; } catch { return ''; } })();
    const goFileHost = host === 'gofile.io' || host === 'www.gofile.io';
    const fireStreamHost = host === 'firestream.to' || host.endsWith('.firestream.to');
    const externalPlayerPage =
      (goFileHost && /^\/d\/[A-Za-z0-9_-]+\/?$/.test(path)) ||
      (fireStreamHost && /^\/(?:d|e)\/[A-Za-z0-9_-]+\/?$/.test(path)) ||
      /(^|\.)(streamwish\.(fun|to|com|net|site|top|live|xyz|one)|swhoi\.com|swdyu\.com|vidhide(pro)?\.(com|net|site|to|me|org|tv)|vidhidehub\.com)$/.test(host);
    // GoFile/StreamWish/VidHide/FireStream pages are not media files: hand them to AZ Player.
    // Keep the other providers on the existing in-app HLS/MP4 path.
    if (!url || (!externalPlayerPage && (!['hls', 'mp4', 'm3u8'].includes(type) || stream.playlist_key))) continue;
    streams.push({ url, type: externalPlayerPage ? 'external' : type === 'mp4' ? 'mp4' : 'hls', server: String(stream.server || provider), referer: String(stream.referer || stream.headers?.Referer || data.headers?.Referer || ''), provider });
  }
  return { tracks, streams };
}

/** ينفذ المهام بحد أقصى للتوازي (الخادم يحدده حتى لا يضغط الهاتف). */
async function pool(items, limit, task) {
  const queue = [...items];
  await Promise.all(Array.from({ length: Math.min(limit, queue.length) }, async () => {
    while (queue.length) await task(queue.shift());
  }));
}

const describe = error => error.name === 'TimeoutError' ? 'انتهت المهلة'
  : error.status ? 'HTTP ' + error.status
  : error.fromProvider ? 'غير متوفر لدى المزود' : 'تعذر الاتصال';

async function getList(provider, anilistId, signal) {
  const key = provider + ':' + anilistId;
  const cached = listCache.get(key);
  if (cached && Date.now() - cached.at < 5 * 60000) return cached.list;
  const data = await fetchJson(`${API_BASE}/episodes/${provider}/${anilistId}?map=false`, { signal, timeoutMs: LIST_TIMEOUT });
  const entry = data[provider] ?? data.providers?.[provider];
  if (entry?.error) throw Object.assign(new Error(String(entry.error)), { fromProvider: true });
  const list = episodeList(entry);
  if (listCache.size > 500) listCache.clear(); // الخادم يعمل لأيام: لا ندع الذاكرة تكبر.
  if (list.length) listCache.set(key, { at: Date.now(), list });
  return list;
}

/** يفحص كل المزودات بالتوازي ويبلغ onUpdate فور وصول كل نتيجة. */
export async function discoverSources(anime, episode, { signal, concurrency = Infinity, onStatus = () => {}, onUpdate = () => {} } = {}) {
  onStatus('جارٍ تحديد الأنمي...');
  const anilistId = await resolveAniListId(anime, { signal });
  onStatus('جارٍ فحص المزودات...');
  const results = [];
  let legacy = null; // نسخ Anivexa القديمة التي لا تدعم طلب مزود واحد
  const loadLegacy = () => legacy ||= fetchJson(`${API_BASE}/episodes/${anilistId}`, { signal, timeoutMs: 90000 })
    .then(data => data.providers || data);

  async function check(provider, preloaded) {
    const result = { provider, state: 'loading', tracks: [], streams: [], message: '' };
    results.push(result);
    const update = (state, message = '') => {
      if (signal?.aborted) return;
      Object.assign(result, { state, message });
      onUpdate(result, results);
    };
    update('loading');
    try {
      let list;
      try {
        list = preloaded ?? await getList(provider, anilistId, signal);
      } catch (error) {
        if (error.status !== 404 && error.status !== 400) throw error;
        list = episodeList((await loadLegacy())[provider]);
      }
      const item = list.find(row => Number(row?.number) === Number(episode));
      if (!item) return update('missing', 'الحلقة غير متوفرة');
      update('loading', 'وُجدت الحلقة');
      const data = await fetchJson(API_BASE + watchPath(provider, anilistId, item), { signal, timeoutMs: WATCH_TIMEOUT });
      Object.assign(result, parseWatch(data, provider));
      const arabic = result.tracks.some(isArabicTrack);
      update('done', arabic ? 'ترجمة عربية' : result.tracks.length ? 'ترجمة بلغات أخرى' : 'بدون ملف ترجمة');
    } catch (error) {
      if (!signal?.aborted) update('error', describe(error));
    }
  }

  await pool(PROVIDERS, concurrency, provider => signal?.aborted ? null : check(provider));
  // مزودات أضيفت في الخادم القديم وليست في القائمة.
  if (legacy) {
    const all = await legacy.catch(() => ({}));
    await Promise.all(Object.keys(all)
      .filter(name => !PROVIDERS.includes(name) && episodeList(all[name]).length)
      .map(name => check(name, episodeList(all[name]))));
  }
  if (!signal?.aborted && results.every(r => r.state === 'error' && r.message === 'تعذر الاتصال')) {
    throw new Error('تعذر الاتصال بـ Anivexa. تأكد من تشغيله على المنفذ 4000');
  }
  return { anilistId, results };
}

/** أرقام الحلقات المتاحة لدى المزودات (لأنمي ليست له روابط في المكتبة). */
export async function listEpisodes(anilistId, { signal, concurrency = Infinity, onUpdate = () => {}, onProvider = () => {} } = {}) {
  const numbers = new Set();
  let reached = 0;
  await pool(PROVIDERS, concurrency, async provider => {
    try {
      const list = await getList(provider, anilistId, signal);
      reached += 1;
      // نحفظ معرفات الحلقات الثابتة فقط، لا روابط التشغيل المؤقتة.
      const stable = list.filter(item => Number.isFinite(Number(item?.number))).map(item => ({ number: Number(item.number), id: String(item.id ?? item.episodeId ?? '') }));
      onProvider(provider, { state: stable.length ? 'done' : 'missing', list: stable });
      const before = numbers.size;
      for (const item of list) if (Number.isFinite(Number(item?.number))) numbers.add(Number(item.number));
      if (numbers.size !== before && !signal?.aborted) onUpdate([...numbers].sort((a, b) => a - b));
    } catch (error) {
      if (error.status || error.fromProvider) reached += 1;
      onProvider(provider, { state: 'error', list: [], message: describe(error) });
    }
  });
  if (!reached && !signal?.aborted) throw new Error('تعذر الاتصال بـ Anivexa. تأكد من تشغيله على المنفذ 4000');
  return [...numbers].sort((a, b) => a - b);
}

/** يعيد استخدام قوائم محفوظة حديثة حتى لا تُفحص المزودات من جديد. */
export function seedEpisodeLists(anilistId, providers) {
  for (const [provider, list] of Object.entries(providers || {})) {
    if (Array.isArray(list) && list.length) listCache.set(provider + ':' + anilistId, { at: Date.now(), list });
  }
}
