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

/** بحث عام لعرض المعلومات فقط. AniList ليس مصدراً لروابط المشاهدة. */
export async function searchAniList(term, { signal } = {}) {
  const result = await fetchJson(ANILIST_URL, {
    method: 'POST', signal, timeoutMs: 9000,
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({
      query: 'query ($search: String) { Page(perPage: 12) { media(search: $search, type: ANIME, isAdult: false) { id title { romaji english native } coverImage { large } description(asHtml: false) averageScore episodes status seasonYear format genres } } }',
      variables: { search: term }
    })
  });
  return (result?.data?.Page?.media || []).map(m => ({
    id: 'anilist-' + m.id, anilistId: m.id, external: true,
    title: m.title?.english || m.title?.romaji || m.title?.native || 'بدون عنوان',
    poster: m.coverImage?.large || '',
    story: String(m.description || '').replace(/<[^>]*>/g, ''),
    year: m.seasonYear || '', status: m.status || '',
    genres: (m.genres || []).join('، '),
    info: [m.format, m.episodes ? m.episodes + ' حلقة' : '', m.averageScore ? '★ ' + m.averageScore + '%' : ''].filter(Boolean).join(' · '),
    links: {}
  }));
}
