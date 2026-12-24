// ترتيب مصادر الفيديو والانتقال بينها عند الفشل.
export function rankCandidates(candidates, preferred) {
  const score = c => c.key === preferred ? 0 : c.key === 'library' ? 1 : c.provider === 'anizone' ? 2 : c.type === 'hls' ? 3 : 4;
  return [...candidates].sort((a, b) => score(a) - score(b));
}

export const nextCandidate = (candidates, failed, preferred) =>
  rankCandidates(candidates, preferred).find(c => !failed.has(c.url)) || null;
