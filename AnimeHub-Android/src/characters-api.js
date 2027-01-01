import { fetchJson } from './net.js';
import { clientId } from './central.js';

const env = import.meta.env || {};
export const CHARACTER_API_BASE = String(
  env.VITE_CACHE_WORKER_URL || 'https://animehub-cache.amineopt12.workers.dev'
).replace(/\\/+$/, '');
export const CHARACTERS_PER_PAGE = 24;

export function buildCharactersUrl(query = '', page = 1, installId = '00000000000000000000000000000000') {
  const url = new URL(CHARACTER_API_BASE + '/v1/characters');
  url.searchParams.set('page', String(Math.max(1, Number(page) || 1)));
  url.searchParams.set('installId', String(installId));
  if (String(query).trim()) url.searchParams.set('q', String(query).trim());
  return url.href;
}

export function sortCharactersByHearts(characters) {
  return [...(Array.isArray(characters) ? characters : [])]
    .sort((a, b) => (Number(b?.appHearts) || 0) - (Number(a?.appHearts) || 0));
}

export async function fetchCharacters(query = '', { page = 1, signal } = {}) {
  const result = await fetchJson(buildCharactersUrl(query, page, clientId()), {
    signal,
    timeoutMs: 20000,
    headers: { Accept: 'application/json' }
  });
  return {
    items: sortCharactersByHearts(result?.data).map(item => ({
      ...item,
      appHearts: Math.max(0, Number(item?.appHearts) || 0),
      hearted: Boolean(item?.hearted)
    })),
    pagination: result?.pagination || {}
  };
}

export async function setCharacterHeart(characterId, liked) {
  const id = Number(characterId);
  if (!Number.isInteger(id) || id <= 0) throw new Error('معرّف الشخصية غير صالح');
  return fetchJson(CHARACTER_API_BASE + '/v1/characters/' + id + '/heart', {
    method: 'POST',
    headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
    body: JSON.stringify({ installId: clientId(), liked: Boolean(liked) }),
    timeoutMs: 12000
  });
}
