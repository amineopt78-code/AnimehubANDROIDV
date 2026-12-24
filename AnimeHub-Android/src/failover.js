// ترتيب مصادر الفيديو والانتقال بينها عند الفشل.
// أولوية سيرفرات Anime Witcher تُطبّق فقط عند وجود اسم مطابق تماماً.
const WITCHER_SERVER_PRIORITY = Object.freeze({ PD: 0, MF: 1, MF2: 1, GF: 2, Anime3rb: 3 });

export function rankCandidates(candidates, preferred) {
  const score = candidate => {
    if (candidate.key === preferred) return 0;
    if (candidate.key === 'library') return 1;
    if (Object.hasOwn(WITCHER_SERVER_PRIORITY, candidate.server)) {
      return 2 + WITCHER_SERVER_PRIORITY[candidate.server];
    }
    // نحافظ على ترتيب AnimeHub الحالي للمصادر التي لا تحمل أسماء Anime Witcher.
    if (candidate.provider === 'anizone') return 7;
    if (candidate.type === 'hls') return 8;
    return 9;
  };
  return [...candidates].sort((a, b) => score(a) - score(b));
}

export const nextCandidate = (candidates, failed, preferred) =>
  rankCandidates(candidates, preferred).find(candidate => !failed.has(candidate.url)) || null;
