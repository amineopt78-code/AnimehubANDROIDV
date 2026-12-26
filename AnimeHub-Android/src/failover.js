// ترتيب مصادر الفيديو والانتقال بينها عند الفشل.
// أولوية سيرفرات Anime Witcher تُطبّق فقط عند وجود اسم مطابق تماماً.
const WITCHER_SERVER_PRIORITY = Object.freeze({ PD: 0, MF: 1, MF2: 1, GF: 2, Anime3rb: 3 });

export function rankCandidates(candidates, preferred) {
  const score = candidate => {
    // اختيار المستخدم الصريح يتقدم دائماً على الترتيب الافتراضي.
    if (preferred && candidate.key === preferred) return 0;
    // الترتيب الافتراضي الظاهر والتلقائي: PD ثم MF/MF2 ثم GF ثم Anime3rb.
    if (Object.hasOwn(WITCHER_SERVER_PRIORITY, candidate.server)) {
      return 1 + WITCHER_SERVER_PRIORITY[candidate.server];
    }
    if (candidate.key === 'library') return 5;
    // بقية مصادر AnimeHub تبقى متاحة كخيارات احتياطية.
    if (candidate.provider === 'anizone') return 6;
    if (candidate.type === 'hls') return 7;
    return 8;
  };
  return [...candidates].sort((a, b) => score(a) - score(b));
}

export const nextCandidate = (candidates, failed, preferred) =>
  rankCandidates(candidates, preferred).find(candidate => !failed.has(candidate.url)) || null;
