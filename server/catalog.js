// سجل مركزي للأنميات المكتشفة. الخادم يجلب بياناته بنفسه حتى لا يلوثه أي عميل.
import { fetchAnime } from '../AnimeHub-Android/src/anilist.js';
import { listEpisodes } from '../AnimeHub-Android/src/anivexa.js';

const META_MS = 7 * 86400000;
const PROVIDERS_MS = 6 * 3600000;
const MAX_ANIME = 2000;

export function createCatalog(store, { anime = fetchAnime, episodes = listEpisodes } = {}) {
  const inflight = new Map();

  async function refresh(anilistId) {
    const record = store.getAnime(anilistId) || { anilistId, providers: {}, metaAt: 0, providersAt: 0, createdAt: new Date().toISOString() };
    if (!record.metaAt && store.countAnime() >= MAX_ANIME) throw Object.assign(new Error('السجل ممتلئ'), { status: 429 });
    if (Date.now() - record.metaAt > META_MS) {
      const info = await anime(anilistId).catch(() => null);
      if (info) Object.assign(record, { anime: info, metaAt: Date.now() });
      else if (!record.anime) throw Object.assign(new Error('تعذر جلب الأنمي من AniList'), { status: 502 });
    }
    if (Date.now() - record.providersAt > PROVIDERS_MS) {
      const providers = {};
      await episodes(anilistId, { concurrency: 5, onProvider: (name, result) => { if (result.list.length) providers[name] = result.list; } }).catch(() => {});
      // فشل مؤقت لمزود لا يمسح ما حُفظ عنه سابقاً.
      if (Object.keys(providers).length) Object.assign(record, { providers: { ...record.providers, ...providers }, providersAt: Date.now() });
    }
    record.episodes = [...new Set(Object.values(record.providers).flatMap(list => list.map(e => e.number)))].sort((a, b) => a - b);
    store.putAnime(anilistId, record);
    return record;
  }

  return {
    get: anilistId => store.getAnime(anilistId),
    ensure(anilistId) {
      if (!inflight.has(anilistId)) {
        if (inflight.size >= 3) return Promise.reject(Object.assign(new Error('الخادم مشغول'), { status: 429 }));
        inflight.set(anilistId, refresh(anilistId).finally(() => inflight.delete(anilistId)));
      }
      return inflight.get(anilistId);
    }
  };
}
