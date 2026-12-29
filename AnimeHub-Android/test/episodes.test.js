import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { episodeNumbers, fallbackEpisodeNumbers, providerEpisodeNumbers } from '../src/episodes.js';
import { toAnime } from '../src/anilist.js';

const eps = (...numbers) => numbers.map(number => ({ number }));

test('Anivexa أولًا: إن وُجدت حلقات لدى أي مزود تُعرض هي ولا يُستعمل البديل', () => {
  const result = episodeNumbers({ anizone: eps(1, 2, 3), anikoto: eps(2, 3, 4) }, { episodes: 12 });
  assert.deepEqual(result, { numbers: [1, 2, 3, 4], fallback: false });
});

test('لا حلقات لدى Anivexa: تُعرض حلقات AniList كي تبقى سيرفرات PD وMF متاحة', () => {
  assert.deepEqual(episodeNumbers({}, { episodes: 4 }), { numbers: [1, 2, 3, 4], fallback: true });
  assert.deepEqual(episodeNumbers({ anizone: [], kaa: [] }, { episodes: 2 }), { numbers: [1, 2], fallback: true });
  assert.equal(episodeNumbers(undefined, { episodes: 19 }).numbers.length, 19);
});

test('العنوان المعروض حاليًا: عدد الحلقات المعروضة فعلًا لا العدد المعلن', () => {
  assert.deepEqual(fallbackEpisodeNumbers({ episodes: 24, airedEpisodes: 3 }), [1, 2, 3]);
  assert.deepEqual(fallbackEpisodeNumbers({ episodes: 0, airedEpisodes: 5 }), [1, 2, 3, 4, 5]);
  assert.equal(fallbackEpisodeNumbers({ episodes: 2, airedEpisodes: 9 }).length, 2, 'لا يتجاوز العدد المعلن');
});

test('لا اختلاق: عدد مجهول أو غير صالح لا يعطي حلقات', () => {
  for (const anime of [undefined, {}, { episodes: 0 }, { episodes: null }, { episodes: -3 }, { episodes: 2.5 }, { episodes: 'x' }, { episodes: 99999 }]) {
    assert.deepEqual(episodeNumbers({}, anime), { numbers: [], fallback: false });
  }
  assert.deepEqual(providerEpisodeNumbers(null), []);
});

test('toAnime: يحسب الحلقات المعروضة من nextAiringEpisode', () => {
  assert.equal(toAnime({ id: 1, episodes: 24, nextAiringEpisode: { episode: 6 } }).airedEpisodes, 5);
  assert.equal(toAnime({ id: 1, episodes: 12 }).airedEpisodes, 0);
  assert.equal(toAnime({ id: 1, episodes: 12, nextAiringEpisode: { episode: 1 } }).airedEpisodes, 0);
});

test('حارس: شاشة الحلقات تستعمل البديل في مساري الكاش والجلب، ولا تعتمد على Anivexa وحده', () => {
  const main = readFileSync(new URL('../src/main.js', import.meta.url), 'utf8');
  assert.equal((main.match(/episodeNumbers\(/g) || []).length, 2);
  assert.doesNotMatch(main, /numbersOf\(providers\)\.length \? ''/);
});
