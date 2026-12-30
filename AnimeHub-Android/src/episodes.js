// episodes.js — which episode numbers the detail screen lists.
//
// Anivexa providers are the primary source. When none of them has the title, the list used to stay
// empty, so the PD / MF / MF2 servers (fetched per episode from the cloud Worker when an episode is
// opened) could never be reached. The fallback lists the episodes AniList says exist, so those
// servers stay available. Unaired episodes simply report "no servers" when opened.
const MAX_EPISODES = 2000;
const whole = value => { const n = Number(value); return Number.isInteger(n) && n > 0 && n <= MAX_EPISODES ? n : 0; };

export function providerEpisodeNumbers(providers) {
  return [...new Set(Object.values(providers || {}).flatMap(list => (Array.isArray(list) ? list : []).map(e => e.number)))].sort((x, y) => x - y);
}

// 1..N from AniList, aired episodes only. A show that has not started, or is still running with no
// known aired count, lists nothing rather than the announced total.
export function fallbackEpisodeNumbers(anime) {
  const is = (code, label) => anime?.anilistStatus === code || anime?.status === label;
  if (is('NOT_YET_RELEASED', 'لم يُعرض بعد') || anime?.nextEpisode === 1) return [];
  if (!whole(anime?.airedEpisodes) && (is('RELEASING', 'يُعرض حالياً') || is('HIATUS', 'متوقف مؤقتاً'))) return [];
  const total = whole(anime?.episodes);
  const aired = whole(anime?.airedEpisodes);
  const count = aired ? (total ? Math.min(aired, total) : aired) : total;
  return Array.from({ length: count }, (_, i) => i + 1);
}

export function episodeNumbers(providers, anime) {
  const fromProviders = providerEpisodeNumbers(providers);
  if (fromProviders.length) return { numbers: fromProviders, fallback: false };
  const numbers = fallbackEpisodeNumbers(anime);
  return { numbers, fallback: numbers.length > 0 };
}

// How long the providers may stay silent before the AniList list is shown beside the pending request.
export const FALLBACK_GRACE_MS = 3000;

/**
 * Lists episodes without making Anivexa a requirement.
 * listProviders({ onUpdate }) resolves to provider episode numbers and throws when Anivexa is unreachable.
 * fetchMeta() resolves to fresh AniList metadata. Provider numbers always replace the fallback.
 */
export async function loadEpisodeList({ anime, listProviders, fetchMeta, render, graceMs = FALLBACK_GRACE_MS }) {
  let fromProviders = false;
  let numbers = [];
  let pending = null;
  const show = (list, fallback) => { numbers = list; render(list, { fallback }); };
  const showProviders = list => {
    if (!list?.length) return;
    fromProviders = true;
    show(list, false);
  };
  const showFallback = () => pending ||= (async () => {
    // What is already on the device first: no network needed.
    const local = fallbackEpisodeNumbers(anime);
    if (local.length) show(local, true);
    const meta = await Promise.resolve().then(fetchMeta).catch(() => null);
    if (!meta || fromProviders) return;
    const fresh = fallbackEpisodeNumbers(meta);
    if (fresh.length) show(fresh, true);
  })();

  const timer = setTimeout(() => { if (!fromProviders) showFallback(); }, graceMs);
  let error = null;
  try {
    showProviders(await listProviders({ onUpdate: showProviders }));
  } catch (failure) {
    error = failure;
  } finally {
    clearTimeout(timer);
  }
  if (!fromProviders) await showFallback();
  return { numbers, fallback: !fromProviders && numbers.length > 0, error };
}
