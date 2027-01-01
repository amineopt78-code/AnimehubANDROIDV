import { fetchJson } from './net.js';

export const JIKAN_BASE_URL = 'https://api.jikan.moe/v4';
export const CHARACTERS_PER_PAGE = 24;

export function buildCharacterSearchUrl(query = '', page = 1) {
  const url = new URL(JIKAN_BASE_URL + '/characters');
  url.searchParams.set('order_by', 'favorites');
  url.searchParams.set('sort', 'desc');
  url.searchParams.set('limit', String(CHARACTERS_PER_PAGE));
  url.searchParams.set('page', String(Math.max(1, Number(page) || 1)));
  if (String(query).trim()) url.searchParams.set('q', String(query).trim());
  return url.href;
}

export function sortCharactersByFavorites(characters) {
  return [...(Array.isArray(characters) ? characters : [])]
    .sort((a, b) => (Number(b?.favorites) || 0) - (Number(a?.favorites) || 0));
}

export async function fetchCharacters(query = '', { page = 1, signal } = {}) {
  const result = await fetchJson(buildCharacterSearchUrl(query, page), {
    signal,
    timeoutMs: 15000,
    headers: { Accept: 'application/json' }
  });
  return {
    items: sortCharactersByFavorites(result?.data),
    pagination: result?.pagination || {}
  };
}
