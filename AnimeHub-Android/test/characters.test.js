import test from 'node:test';
import assert from 'node:assert/strict';
import { buildCharactersUrl, sortCharactersByHearts, CHARACTERS_PER_PAGE } from '../src/characters-api.js';

test('character listing goes through the public AnimeZenKora Worker endpoint', () => {
  const url = new URL(buildCharactersUrl('', 2, 'a'.repeat(32)));
  assert.equal(url.pathname, '/v1/characters');
  assert.equal(url.searchParams.get('page'), '2');
  assert.equal(url.searchParams.get('installId'), 'a'.repeat(32));
  assert.equal(url.searchParams.has('q'), false);
  assert.equal(CHARACTERS_PER_PAGE, 24);
});

test('character search sends its query to the Worker proxy', () => {
  const url = new URL(buildCharactersUrl('  Naruto Uzumaki  ', 3, 'b'.repeat(32)));
  assert.equal(url.searchParams.get('q'), 'Naruto Uzumaki');
  assert.equal(url.searchParams.get('page'), '3');
  assert.equal(url.pathname, '/v1/characters');
});

test('characters are sorted by global app hearts, highest first, without mutating input', () => {
  const input = [
    { mal_id: 1, appHearts: 0 },
    { mal_id: 2, appHearts: 19 },
    { mal_id: 3, appHearts: 7 },
    { mal_id: 4, appHearts: 0 }
  ];
  assert.deepEqual(sortCharactersByHearts(input).map(item => item.mal_id), [2, 3, 1, 4]);
  assert.deepEqual(input.map(item => item.mal_id), [1, 2, 3, 4]);
});

test('missing global heart counts default to zero', () => {
  assert.deepEqual(sortCharactersByHearts([{ mal_id: 1 }, { mal_id: 2, appHearts: 1 }]).map(item => item.mal_id), [2, 1]);
});
