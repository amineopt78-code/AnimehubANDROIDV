import test from 'node:test';
import assert from 'node:assert/strict';
import { buildCharacterSearchUrl, sortCharactersByFavorites, CHARACTERS_PER_PAGE } from '../src/characters-api.js';

test('character listing requests MyAnimeList favorites in descending order', () => {
  const url = new URL(buildCharacterSearchUrl());
  assert.equal(url.origin, 'https://api.jikan.moe');
  assert.equal(url.pathname, '/v4/characters');
  assert.equal(url.searchParams.get('order_by'), 'favorites');
  assert.equal(url.searchParams.get('sort'), 'desc');
  assert.equal(url.searchParams.get('limit'), String(CHARACTERS_PER_PAGE));
  assert.equal(url.searchParams.has('q'), false);
});

test('character search preserves the query and page number', () => {
  const url = new URL(buildCharacterSearchUrl('  Naruto Uzumaki  ', 3));
  assert.equal(url.searchParams.get('q'), 'Naruto Uzumaki');
  assert.equal(url.searchParams.get('page'), '3');
  assert.equal(url.searchParams.get('order_by'), 'favorites');
  assert.equal(url.searchParams.get('sort'), 'desc');
});

test('characters are sorted by MyAnimeList favorite count, highest first', () => {
  const input = [{ mal_id: 1, favorites: 12 }, { mal_id: 2, favorites: 950 }, { mal_id: 3, favorites: 140 }];
  assert.deepEqual(sortCharactersByFavorites(input).map(item => item.mal_id), [2, 3, 1]);
  assert.deepEqual(input.map(item => item.mal_id), [1, 2, 3]);
});
