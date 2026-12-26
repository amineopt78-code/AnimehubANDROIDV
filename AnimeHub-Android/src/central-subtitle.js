// قرار الأولوية بين الكاش المحلي والمكتبة المركزية. منفصل عن main.js حتى يمكن اختباره.
import { isArabicTrack } from './anivexa.js';

export const isEmbeddedArabic = track => Boolean(track) && isArabicTrack({ label: track.label || track.name || '', language: track.language || track.lang || '' });

export function centralTrack(found) {
  const machine = found.origin === 'machine';
  return {
    content: found.content, format: found.format, language: 'ar', provider: found.translator || found.provider || 'الخادم',
    label: machine ? 'العربية (ترجمة آلية)' : 'العربية', machine, central: true, origin: found.origin, version: found.version
  };
}

/**
 * يعيد { track, from: 'cache' | 'library' | null }.
 * الكاش أولاً، لكن ما رفعه المدير (archive) يحل محل أي نسخة أقدم، ولا نعيد تنزيل نسخة لم تتغير.
 */
export async function resolveStored({ readCache, writeCache, dropCache, lookup }) {
  const cached = await Promise.resolve().then(readCache).catch(() => null);
  let result = { status: 'offline' };
  try { result = await lookup(cached?.central ? cached.version : ''); } catch {}
  if (result.status === 'found' && (!cached || cached.central || result.track.origin === 'archive')) {
    await Promise.resolve().then(() => writeCache(result.track)).catch(() => {});
    return { track: result.track, from: 'library' };
  }
  // حذف المدير الترجمة أو أعاد ربطها: لا نبقي نسخة خاطئة على الهاتف.
  if (result.status === 'missing' && cached?.central) {
    await Promise.resolve().then(dropCache).catch(() => {});
    return { track: null, from: null };
  }
  return cached ? { track: cached, from: 'cache' } : { track: null, from: null };
}
