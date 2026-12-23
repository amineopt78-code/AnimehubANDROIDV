const API_BASE = 'http://127.0.0.1:4000';
const ANILIST_URL = 'https://graphql.anilist.co';
const KNOWN_ANILIST_IDS = {
  'dbs-beerus': 206814,
  'dragon ball super: beerus': 206814,
  'dragon ball super beerus': 206814
};

async function fetchWithTimeout(url, options = {}, timeoutMs = 15000, timeoutMessage = 'انتهت مهلة الاتصال') {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } catch (error) {
    if (error?.name === 'AbortError') throw new Error(timeoutMessage);
    throw new Error('تعذر الاتصال بالخادم: ' + (error?.message || 'تحقق من تشغيل السيرفر والاتصال'));
  } finally {
    clearTimeout(timer);
  }
}

async function apiJson(path, timeoutMs = 18000) {
  const response = await fetchWithTimeout(API_BASE + path, {
    headers: { Accept: 'application/json' },
    cache: 'no-store'
  }, timeoutMs, 'تأخر رد Anivexa أكثر من اللازم (' + path + ')');
  const body = await response.text();
  let data;
  try { data = JSON.parse(body); } catch { data = body; }
  if (!response.ok) {
    throw new Error('Anivexa HTTP ' + response.status);
  }
  if (typeof data === 'string') throw new Error('Anivexa returned an unexpected response');
  return data;
}

function titleKey(value) {
  return String(value || '').toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9\u0600-\u06ff]/g, '');
}

async function resolveAniListId(anime, onStatus = () => {}) {
  const explicit = Number(anime?.anilistId || anime?.aniListId || anime?.malId || String(anime?.id || '').match(/^anilist-(\d+)$/)?.[1]);
  if (Number.isInteger(explicit) && explicit > 0) return explicit;

  const knownId = KNOWN_ANILIST_IDS[String(anime?.id || '').toLowerCase()]
    || KNOWN_ANILIST_IDS[String(anime?.title || '').trim().toLowerCase()];
  if (Number.isInteger(knownId) && knownId > 0) return knownId;

  const cacheKey = 'animehub:anilist-id:' + anime.id + ':' + titleKey(anime.title);
  try {
    const cached = Number(localStorage.getItem(cacheKey));
    if (cached > 0) return cached;
  } catch {}

  const query = 'query ($search: String) { Page(perPage: 8) { media(search: $search, type: ANIME, isAdult: false, sort: [SEARCH_MATCH, POPULARITY_DESC]) { id title { romaji english native } } } }';
  onStatus('جارٍ تحديد معرّف الأنمي عبر AniList...');
  const response = await fetchWithTimeout(ANILIST_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ query, variables: { search: anime.title } })
  }, 12000, 'انتهت مهلة AniList. تحقق من اتصال الإنترنت ثم أعد المحاولة.');
  if (!response.ok) throw new Error('AniList search failed: HTTP ' + response.status);
  const result = await response.json();
  const candidates = result?.data?.Page?.media || [];
  if (!candidates.length) throw new Error('لم أجد معرّف AniList لهذا الأنمي');

  const wanted = titleKey(anime.title);
  const exact = candidates.find(item =>
    [item.title?.romaji, item.title?.english, item.title?.native]
      .some(title => titleKey(title) === wanted)
  );
  if (!exact) throw new Error('لم أتمكن من مطابقة عنوان الأنمي بدقة في AniList، أوقفت البحث لتجنب جلب ترجمة لأنمي آخر');
  try { localStorage.setItem(cacheKey, String(exact.id)); } catch {}
  return Number(exact.id);
}

function episodeNumber(item, fallback) {
  const value = item && typeof item === 'object'
    ? (item.number ?? item.episodeNumber ?? item.episode ?? item.ep ?? item.episode_no ?? item.num)
    : fallback;
  const match = String(value ?? '').match(/\d+(?:\.\d+)?/);
  return match ? Number(match[0]) : 0;
}

function episodeId(item, fallback) {
  if (typeof item === 'string' || typeof item === 'number') return String(item);
  return String(item?.id ?? item?.episodeId ?? item?.episode_id ?? item?.epId ?? item?.slug ?? item?.providerId ?? fallback ?? '');
}

function collectProviders(data) {
  const found = {};
  function walk(node, path) {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      const rows = node.filter(item => item && (typeof item === 'object' || typeof item === 'string' || typeof item === 'number'));
      const sample = rows.find(item => typeof item === 'object' && (item.id != null || item.episodeId != null || item.number != null || item.episode != null));
      if (sample && path.length) {
        const provider = String(sample.provider || sample.source || path[path.length - 1] || '').toLowerCase();
        if (provider && !found[provider]) {
          const episodes = rows.map((item, index) => ({
            number: episodeNumber(item, index + 1),
            id: episodeId(item, index + 1)
          })).filter(item => item.number > 0 && item.id);
          if (episodes.length) found[provider] = episodes;
        }
      }
      node.forEach((item, index) => { if (item && typeof item === 'object') walk(item, path.concat(String(index))); });
      return;
    }
    for (const [key, value] of Object.entries(node)) {
      if (value && typeof value === 'object') walk(value, path.concat(key));
    }
  }
  walk(data, []);

  for (const root of [data?.providers, data?.results, data?.data]) {
    if (!root || typeof root !== 'object' || Array.isArray(root)) continue;
    for (const [name, value] of Object.entries(root)) {
      const rows = Array.isArray(value) ? value : value?.episodes || value?.data || value?.results;
      if (!Array.isArray(rows) || found[name.toLowerCase()]) continue;
      const episodes = rows.map((item, index) => ({
        number: episodeNumber(item, index + 1),
        id: episodeId(item, index + 1)
      })).filter(item => item.number > 0 && item.id);
      if (episodes.length) found[name.toLowerCase()] = episodes;
    }
  }
  return found;
}

function extractSubtitleTracks(data, provider) {
  const tracks = [];
  const seen = new Set();
  function add(item) {
    if (!item || typeof item !== 'object') return;
    const url = item.url || item.file || item.src;
    if (typeof url !== 'string' || !/^https?:\/\//i.test(url) || seen.has(url)) return;
    seen.add(url);
    const label = String(item.label || item.title || item.name || item.language || 'Subtitle');
    const language = String(item.srclang || item.lang || item.languageCode || item.language || '');
    const ext = url.split('?')[0].split('.').pop().toLowerCase();
    tracks.push({
      url,
      label,
      language,
      format: String(item.format || (['ass', 'ssa', 'srt', 'vtt'].includes(ext) ? ext : 'vtt')).toLowerCase(),
      default: Boolean(item.default),
      provider
    });
  }
  function walk(node) {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) { node.forEach(walk); return; }
    if (Array.isArray(node.subtitles)) node.subtitles.forEach(add);
    for (const [key, value] of Object.entries(node)) {
      if (key !== 'subtitles' && value && typeof value === 'object') walk(value);
    }
  }
  walk(data);
  return tracks;
}

function isArabicTrack(track) {
  return /^ar(?:-|$)/i.test(track.language) || /arabic|العربية|عربي/i.test(track.label);
}

function providerOrder(providers, videoUrl) {
  const names = Object.keys(providers);
  let preferred = '';
  try {
    const host = new URL(videoUrl).hostname.toLowerCase();
    if (host.includes('suzaku') || host.includes('seiryuu') || host.includes('vid-cdn')) preferred = 'anizone';
  } catch {}
  return preferred && providers[preferred]
    ? [preferred, ...names.filter(name => name !== preferred)]
    : names;
}

export async function discoverEpisodeSubtitles(anime, episode, videoUrl, onStatus = () => {}) {
  onStatus('جارٍ تحديد الأنمي...');
  const anilistId = await resolveAniListId(anime, onStatus);
  onStatus('تم تحديد الأنمي. جارٍ الاتصال بـ Anivexa لجلب قائمة الحلقات...');
  const catalog = await apiJson('/episodes/' + encodeURIComponent(anilistId), 25000);
  const providers = collectProviders(catalog);
  const ordered = providerOrder(providers, videoUrl);
  if (!ordered.length) throw new Error('Anivexa لم يُرجع قائمة مزودات للحلقات');

  let fallback = [];
  for (const provider of ordered) {
    const match = (providers[provider] || []).find(item => item.number === Number(episode));
    if (!match) continue;
    const watchId = provider + '-' + match.id;
    const path = '/watch/' + encodeURIComponent(provider) + '/' +
      encodeURIComponent(anilistId) + '/sub/' + encodeURIComponent(watchId);
    try {
      onStatus('تم العثور على مزود ' + provider + '. جارٍ فحص ترجمة الحلقة...');
      const watchData = await apiJson(path, 18000);
      const tracks = extractSubtitleTracks(watchData, provider);
      if (!tracks.length) continue;
      const arabic = tracks.filter(isArabicTrack);
      if (arabic.length) {
        return { anilistId, provider, tracks, selected: arabic.find(track => track.default) || arabic[0] };
      }
      if (!fallback.length) fallback = tracks;
    } catch (error) {
      console.warn('Subtitle discovery failed for provider:', provider, error);
    }
  }

  onStatus('اكتمل فحص المزودات.');
  if (fallback.length) return { anilistId, provider: fallback[0].provider, tracks: fallback, selected: null };
  return { anilistId, provider: null, tracks: [], selected: null };
}
