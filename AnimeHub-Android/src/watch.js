// سجل المشاهدة على الهاتف: آخر حلقة وموضعها لكل أنمي.
const KEY = 'animehub:history';
export const readHistory = () => { try { const value = JSON.parse(localStorage.getItem(KEY) || '{}'); return value && typeof value === 'object' ? value : {}; } catch { return {}; } };

export function saveProgress(animeId, episode, time = 0, duration = 0) {
  const all = readHistory();
  const entry = all[animeId] || { seen: {} };
  const key = String(episode);
  entry.episode = key;
  entry.at = Date.now();
  const done = duration > 0 && time / duration > 0.9;
  entry.seen[key] = { time: done ? 0 : Math.floor(time), ratio: duration > 0 ? Math.min(1, time / duration) : 0, done: done || Boolean(entry.seen[key]?.done) };
  all[animeId] = entry;
  try { localStorage.setItem(KEY, JSON.stringify(all)); } catch {}
  try { window.dispatchEvent(new CustomEvent('animehub:progress', { detail: { animeId: String(animeId), at: entry.at } })); } catch {}
}

export const episodeState = (animeId, episode) => readHistory()[animeId]?.seen?.[String(episode)] || null;
export const recentlyWatched = (limit = 10) => Object.entries(readHistory()).sort((a, b) => b[1].at - a[1].at).slice(0, limit).map(([id, entry]) => ({ id, episode: entry.episode, ...entry.seen[entry.episode] }));
