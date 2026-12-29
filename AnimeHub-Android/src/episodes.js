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

// 1..N from AniList: the aired count for a running show, otherwise the announced total.
export function fallbackEpisodeNumbers(anime) {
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
