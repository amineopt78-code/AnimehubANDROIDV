// sources/index.js — registry of independent resolvers. Each source owns its own HTTP client and cookie
// jar, so one source failing (or being challenged) never touches another.
import { createAnime3rb } from './anime3rb.js';
import { createAnime4up } from './anime4up.js';
import { createWitanime } from './witanime.js';
import { createAnimeWitcher } from './animewitcher.js';
import { normalizePlayLink } from '../playback.js';

export function createSources(deps) {
  const anime3rb = createAnime3rb(deps), anime4up = createAnime4up(deps), witanime = createWitanime(deps), animewitcher = createAnimeWitcher(deps);
  return { anime3rb, anime4up, witanime, animewitcher };
}

// Resolves an episode reference with one source and returns validated play links
// ({ url, kind, headers, ... }) ready for deliverToPlayer(). Failures are returned as notes.
export async function resolvePlayLinks(sources, sourceId, reference) {
  const source = sources[sourceId];
  if (!source) throw new Error('مصدر غير معروف: ' + sourceId);
  const notes = [];
  let raw = [];
  try {
    if (sourceId === 'animewitcher') raw = [await source.resolve(reference)];
    else { const result = await source.links(reference); raw = result.links; notes.push(...result.notes); }
  } catch (error) {
    notes.push(`${sourceId}: ${error.message}`);
  }
  const links = [];
  for (const item of raw) {
    try { links.push(normalizePlayLink(item)); } catch (error) { notes.push(`${sourceId}: ${error.message}`); }
  }
  return { links, notes };
}
