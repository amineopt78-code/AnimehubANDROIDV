import { fetchJson } from './net.js';

const ANILIST_URL = 'https://graphql.anilist.co';
// احتياط قديم فقط. الطريقة العامة: أضف الحقل anilistId للأنمي في library.json.
const LEGACY_IDS = { 'dbs-beerus': 206814 };
const inflight = new Map();

export function titleKey(value) {
  return String(value || '').toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '').replace(/[^\p{L}\p{N}]/gu, '');
}

function explicitId(anime) {
  const value = Number(anime?.anilistId || anime?.aniListId || String(anime?.id || '').match(/^anilist-(\d+)$/)?.[1]);
  return Number.isInteger(value) && value > 0 ? value : 0;
}

function aliases(anime) {
  const keywords = String(anime?.keywords || '').split(/[،,|;]/);
  const seen = new Set();
  return [anime?.title, ...keywords].map(v => String(v || '').trim())
    .filter(v => v && !seen.has(titleKey(v)) && seen.add(titleKey(v)));
}

export function pickMatch(candidates, names, year) {
  const wanted = names.map(titleKey).filter(Boolean);
  // ترتيب الأسماء مهم: العنوان الأصلي أولاً ثم الأسماء البديلة.
  for (const name of wanted) {
    const matches = candidates.filter(item =>
      [item.title?.romaji, item.title?.english, item.title?.native, ...(item.synonyms || [])]
        .some(title => titleKey(title) === name));
    if (!matches.length) continue;
    if (!year) return matches.length === 1 ? matches[0] : null;
    const yearOf = item => Number(item.seasonYear || item.startDate?.year || 0);
    const sameYear = matches.filter(item => yearOf(item) === year);
    if (sameYear.length) return sameYear[0];
    if (matches.length === 1 && (!yearOf(matches[0]) || Math.abs(yearOf(matches[0]) - year) <= 1)) return matches[0];
  }
  return null;
}

async function query(search, signal) {
  const body = JSON.stringify({
    query: 'query ($search: String) { Page(perPage: 15) { media(search: $search, type: ANIME, isAdult: false) { id seasonYear startDate { year } synonyms title { romaji english native } } } }',
    variables: { search }
  });
  for (let attempt = 0; ; attempt += 1) {
    try {
      const result = await fetchJson(ANILIST_URL, {
        method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body, signal, timeoutMs: 9000
      });
      return result?.data?.Page?.media || [];
    } catch (error) {
      const temporary = error.name === 'TimeoutError' || !error.status || error.status === 429 || error.status >= 500;
      if (signal?.aborted || attempt >= 1 || !temporary) throw error;
      await new Promise(resolve => setTimeout(resolve, 1500));
    }
  }
}

export async function resolveAniListId(anime, { signal } = {}) {
  const direct = explicitId(anime) || LEGACY_IDS[String(anime?.id || '')];
  if (direct) return direct;

  const cacheKey = 'animehub:anilist:v2:' + anime?.id + ':' + titleKey(anime?.title) + ':' + (anime?.year || '');
  try {
    const cached = Number(localStorage.getItem(cacheKey));
    if (cached > 0) return cached;
  } catch {}
  if (inflight.has(cacheKey)) return inflight.get(cacheKey);

  const task = (async () => {
    const names = aliases(anime);
    const year = Number(String(anime?.year || '').match(/\d{4}/)?.[0] || 0);
    // بحثان على الأكثر حتى لا نصطدم بحدّ طلبات AniList.
    const searches = names.filter(n => /[a-z0-9\u3040-\u9fff]/i.test(n)).slice(0, 2);
    if (!searches.length && names.length) searches.push(names[0]);
    try {
      for (const search of searches) {
        const match = pickMatch(await query(search, signal), names, year);
        if (match) {
          try { localStorage.setItem(cacheKey, String(match.id)); } catch {}
          return Number(match.id);
        }
      }
    } catch (error) {
      throw new Error(error.name === 'TimeoutError' ? 'انتهت مهلة AniList' : 'تعذر الوصول إلى AniList (' + error.message + ')');
    }
    throw new Error('لم أجد تطابقاً دقيقاً في AniList. أضف الحقل anilistId لهذا الأنمي في المكتبة');
  })().finally(() => inflight.delete(cacheKey));
  inflight.set(cacheKey, task);
  return task;
}

const FIELDS = 'id title { romaji english native } synonyms coverImage { large } description(asHtml: false) averageScore episodes nextAiringEpisode { episode } status seasonYear format genres';
const STATUS = { FINISHED: 'مكتمل', RELEASING: 'يُعرض حالياً', NOT_YET_RELEASED: 'لم يُعرض بعد', CANCELLED: 'ملغى', HIATUS: 'متوقف مؤقتاً' };

export function toAnime(m) {
  return {
    id: 'anilist-' + m.id, anilistId: m.id, external: true,
    title: m.title?.english || m.title?.romaji || m.title?.native || 'بدون عنوان',
    titleJa: m.title?.native || '',
    names: [m.title?.english, m.title?.romaji, m.title?.native, ...(m.synonyms || [])].filter(Boolean).slice(0, 20),
    poster: m.coverImage?.large || '',
    story: String(m.description || '').replace(/<[^>]*>/g, '').slice(0, 3000),
    episodes: m.episodes || 0,
    airedEpisodes: m.nextAiringEpisode?.episode > 1 ? m.nextAiringEpisode.episode - 1 : 0,
    nextEpisode: m.nextAiringEpisode?.episode || 0,
    anilistStatus: m.status || '',
    year: m.seasonYear || '', status: STATUS[m.status] || '',
    genres: (m.genres || []).join('، '),
    info: [m.format, m.episodes ? m.episodes + ' حلقة' : '', m.averageScore ? '★ ' + m.averageScore + '%' : ''].filter(Boolean).join(' · '),
    links: {}
  };
}

async function graphql(query, variables, signal) {
  const options = {
    method: 'POST', signal, timeoutMs: 9000,
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ query, variables })
  };
  try {
    return (await fetchJson(ANILIST_URL, options))?.data;
  } catch (error) {
    // عند حد الطلبات ننتظر المدة التي يطلبها AniList (إن كانت قصيرة) ثم نعيد مرة واحدة.
    if (error.status !== 429 || error.retryAfter > 5) throw error;
    await new Promise(resolve => setTimeout(resolve, (error.retryAfter || 2) * 1000));
    if (signal?.aborted) throw error;
    return (await fetchJson(ANILIST_URL, options))?.data;
  }
}

const searches = new Map();
/** بحث عام لعرض المعلومات فقط. AniList ليس مصدراً لروابط المشاهدة. النتائج تُخزن ساعة. */
export async function searchAniList(term, { signal } = {}) {
  const key = term.trim().toLowerCase();
  const cached = searches.get(key);
  if (cached && Date.now() - cached.at < 3600000) return cached.list;
  const data = await graphql(`query ($search: String) { Page(perPage: 12) { media(search: $search, type: ANIME, isAdult: false) { ${FIELDS} } } }`, { search: term }, signal);
  const list = (data?.Page?.media || []).map(toAnime);
  if (searches.size > 50) searches.clear();
  searches.set(key, { at: Date.now(), list });
  return list;
}

export async function fetchAnime(anilistId, { signal } = {}) {
  const data = await graphql(`query ($id: Int) { Media(id: $id, type: ANIME, isAdult: false) { ${FIELDS} } }`, { id: anilistId }, signal);
  return data?.Media ? toAnime(data.Media) : null;
}

/** قوائم الرئيسية (الأكثر شهرة أو الأعلى تقييماً). تُحفظ 12 ساعة، وعند الانقطاع نعرض آخر نسخة. */
export async function browseAniList(sort, { signal } = {}) {
  if (!['POPULARITY_DESC', 'SCORE_DESC'].includes(sort)) throw new Error('ترتيب غير معروف');
  const key = 'animehub:browse:v2:' + sort;
  let saved = null;
  try { saved = JSON.parse(localStorage.getItem(key)); } catch {}
  if (saved?.list?.length && Date.now() - saved.at < 12 * 3600000) return saved.list;
  try {
    const data = await graphql(`query ($sort: [MediaSort]) { Page(perPage: 30) { media(sort: $sort, type: ANIME, isAdult: false) { ${FIELDS} } } }`, { sort: [sort] }, signal);
    const list = (data?.Page?.media || []).map(toAnime);
    if (list.length) try { localStorage.setItem(key, JSON.stringify({ at: Date.now(), list })); } catch {}
    return list;
  } catch (error) {
    if (saved?.list?.length) return saved.list;
    throw error;
  }
}

/** يستبدل نتيجة AniList بالأنمي المحلي المطابق حتى لا يتكرر. */
export function preferLocal(results, library) {
  const index = library.map(local => ({
    local, id: explicitId(local) || LEGACY_IDS[String(local.id || '')], year: Number(local.year) || 0,
    names: new Set(aliases(local).map(titleKey).filter(Boolean))
  }));
  const used = new Set();
  return results.map(remote => {
    const names = remote.names.map(titleKey).filter(Boolean);
    const match = index.find(x => x.id ? x.id === remote.anilistId
      : names.some(n => x.names.has(n)) && (!x.year || !remote.year || Math.abs(x.year - remote.year) <= 1));
    return match ? match.local : remote;
  }).filter(a => !used.has(a.id) && used.add(a.id));
}

/** جدول الحلقات القادمة من AniList. */
export async function browseAiringSchedule({ signal } = {}) {
  const data = await graphql(`query { Page(page: 1, perPage: 40) { airingSchedules(notYetAired: true, sort: TIME) { airingAt episode media { ${FIELDS} } } } }`, {}, signal);
  return (data?.Page?.airingSchedules || []).map(item => ({
    airingAt: item.airingAt,
    episode: item.episode,
    anime: item.media ? toAnime(item.media) : null
  })).filter(item => item.anime);
}


const upcomingCacheKey = 'animehub:upcoming:v1';
/** أعمال الأنمي التي لم تصدر بعد، بما فيها الأفلام وOVA وONA والخاصة. */
export async function browseUpcomingAnime({ signal } = {}) {
  let saved = null;
  try { saved = JSON.parse(localStorage.getItem(upcomingCacheKey)); } catch {}
  if (saved?.list?.length && Date.now() - saved.at < 6 * 3600000) return saved.list;
  try {
    const data = await graphql(`query {
      Page(page: 1, perPage: 50) {
        media(type: ANIME, status: NOT_YET_RELEASED, isAdult: false, sort: [START_DATE, POPULARITY_DESC]) {
          id title { romaji english native } synonyms coverImage { large }
          startDate { year month day } seasonYear format episodes genres averageScore
        }
      }
    }`, {}, signal);
    const list = (data?.Page?.media || []).map(m => ({
      id: 'anilist-' + m.id, anilistId: m.id,
      title: m.title?.english || m.title?.romaji || m.title?.native || 'بدون عنوان',
      titleNative: m.title?.native || '',
      poster: m.coverImage?.large || '',
      format: m.format || 'UNKNOWN',
      year: m.startDate?.year || m.seasonYear || 0,
      startDate: m.startDate || {},
      episodes: m.episodes || 0,
      genres: m.genres || [],
      score: m.averageScore || 0
    })).sort((x,y) => {
      const stamp = v => v.startDate?.year ? new Date(v.startDate.year, (v.startDate.month || 1)-1, v.startDate.day || 1).getTime() : Number.MAX_SAFE_INTEGER;
      return stamp(x)-stamp(y);
    });
    if (list.length) try { localStorage.setItem(upcomingCacheKey, JSON.stringify({ at: Date.now(), list })); } catch {}
    return list;
  } catch (error) {
    if (saved?.list?.length) return saved.list;
    throw error;
  }
}
