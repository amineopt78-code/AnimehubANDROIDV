import test from 'node:test';
import assert from 'node:assert/strict';
import { episodeNumbers, fallbackEpisodeNumbers, loadEpisodeList, providerEpisodeNumbers } from '../src/episodes.js';
import { listEpisodes } from '../src/anivexa.js';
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

test('لا تُعرض حلقات لم تُبث', () => {
  assert.deepEqual(fallbackEpisodeNumbers(toAnime({ id: 1, episodes: 12, status: 'NOT_YET_RELEASED' })), []);
  assert.deepEqual(fallbackEpisodeNumbers(toAnime({ id: 1, episodes: 12, status: 'RELEASING', nextAiringEpisode: { episode: 1 } })), []);
  assert.deepEqual(fallbackEpisodeNumbers({ episodes: 12, status: 'يُعرض حالياً' }), [], 'سجل قديم بلا عدد معروض');
  assert.equal(fallbackEpisodeNumbers(toAnime({ id: 1, episodes: 12, status: 'FINISHED' })).length, 12);
});

// قائمة المزودات الحقيقية (anivexa.js) مع fetch مزيف.
async function open(anilistId, fetchImpl, { graceMs = 20, anime = { episodes: 3 }, fetchMeta = async () => null } = {}) {
  const real = globalThis.fetch;
  globalThis.fetch = fetchImpl;
  const renders = [];
  const controller = new AbortController();
  const done = loadEpisodeList({
    anime, fetchMeta, graceMs,
    listProviders: ({ onUpdate }) => listEpisodes(anilistId, { signal: controller.signal, onUpdate }),
    render: (numbers, { fallback }) => renders.push({ numbers, fallback })
  }).finally(() => { globalThis.fetch = real; });
  return { done, renders, controller };
}
const refused = async () => { throw new TypeError('fetch failed'); };
const working = async () => new Response(JSON.stringify({ anizone: [{ number: 1, id: 'a' }, { number: 2, id: 'b' }], anikoto: [], reanime: [], animedunya: [], animeonsen: [], anihq: [], animegg: [], animenosub: [], pahenime: [], animesalt: [], kaa: [], anipm: [], animeheaven: [], mmani: [] }));

test('Anivexa متوقف: تظهر حلقات AniList ولا يمنع الخطأ فتحها', async () => {
  const { done, renders } = await open(101, refused);
  const result = await done;
  assert.deepEqual(result.numbers, [1, 2, 3]);
  assert.equal(result.fallback, true);
  assert.match(result.error.message, /Anivexa/);
  assert.deepEqual(renders.at(-1), { numbers: [1, 2, 3], fallback: true });
});

test('Anivexa لا يستجيب: تظهر القائمة بعد المهلة والطلب ما زال معلقًا', async () => {
  const hang = (url, { signal }) => new Promise((_, reject) => signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError'))));
  const { done, renders, controller } = await open(102, hang);
  await new Promise(resolve => setTimeout(resolve, 60));
  assert.deepEqual(renders, [{ numbers: [1, 2, 3], fallback: true }]);
  controller.abort();
  await done;
});

test('Anivexa متوقف ولا بيانات محلية: تُجلب من AniList', async () => {
  const { done } = await open(103, refused, { anime: {}, fetchMeta: async () => ({ episodes: 24, airedEpisodes: 2 }) });
  assert.deepEqual((await done).numbers, [1, 2]);
});

test('Anivexa يعمل: قائمته فقط، ولا يُستدعى البديل', async () => {
  const { done, renders } = await open(104, working, { graceMs: 5000, fetchMeta: () => assert.fail('لا يُستدعى') });
  assert.deepEqual(await done, { numbers: [1, 2], fallback: false, error: null });
  assert.ok(renders.every(r => !r.fallback));
});

test('Anivexa يعود: الفتح التالي يعرض بياناته', async () => {
  assert.equal((await (await open(105, refused)).done).fallback, true);
  assert.deepEqual((await (await open(105, working)).done).numbers, [1, 2]);
});

test('قائمة المزودات المتأخرة تحل محل البديل', async () => {
  const renders = [];
  const result = await loadEpisodeList({
    anime: { episodes: 3 }, graceMs: 5, fetchMeta: async () => null,
    listProviders: () => new Promise(resolve => setTimeout(() => resolve([1, 2]), 30)),
    render: (numbers, { fallback }) => renders.push({ numbers, fallback })
  });
  assert.deepEqual(renders, [{ numbers: [1, 2, 3], fallback: true }, { numbers: [1, 2], fallback: false }]);
  assert.equal(result.fallback, false);
});
