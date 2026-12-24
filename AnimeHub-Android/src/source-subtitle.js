// اختيار ملف ترجمة صالح للترجمة الآلية. يستعمله التطبيق وخادم الترجمة.
import { isArabicTrack } from './anivexa.js';
import { parseCues } from './translate.js';

export function rankSources(tracks) {
  const score = t => (/sign|song|forced/i.test(t.label) ? 2 : 0) + (/^en/i.test(t.language) || /english/i.test(t.label) ? 0 : 1);
  return tracks.filter(t => !t.machine && !isArabicTrack(t)).sort((a, b) => score(a) - score(b));
}

/** يجرب الملفات بالترتيب حتى يجد ملفاً فيه نص فعلاً. لا يرسل ملفاً فارغاً أو صفحة خطأ إلى Gemini. */
export async function findUsable(tracks, fetcher) {
  const failures = [];
  for (const track of tracks) {
    try {
      const content = await fetcher(track);
      if (parseCues(content).cues.length) return { track, content, failures };
      failures.push(`${track.provider}: ملف فارغ`);
    } catch (error) {
      failures.push(`${track.provider}: ${error.message}`);
    }
  }
  return { track: null, content: null, failures };
}
