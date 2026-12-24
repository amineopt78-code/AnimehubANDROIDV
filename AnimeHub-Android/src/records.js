// سجل الأنميات المكتشفة على الجهاز (المعرف: anilist-<id>).
import { getServerUrl } from './central.js';
import { fetchJson } from './net.js';

const KEY = 'animehub:discovered';
export const FRESH_MS = 6 * 3600000;

export function allRecords() {
  try { return JSON.parse(localStorage.getItem(KEY) || '{}') || {}; } catch { return {}; }
}

export function saveRecord(anime, changes = {}) {
  const records = allRecords();
  records[anime.id] = { ...records[anime.id], ...changes, anime, openedAt: Date.now() };
  // نبقي آخر 150 أنمي حتى لا تمتلئ ذاكرة التطبيق.
  const kept = Object.entries(records).sort((a, b) => b[1].openedAt - a[1].openedAt).slice(0, 150);
  try { localStorage.setItem(KEY, JSON.stringify(Object.fromEntries(kept))); } catch {}
  return records[anime.id];
}

export const isFresh = record => Boolean(record?.providersAt && Date.now() - record.providersAt < FRESH_MS && Object.keys(record.providers || {}).length);

export async function serverRecord(anilistId, signal) {
  try { return await fetchJson(`${getServerUrl()}/api/anime/${anilistId}`, { signal, timeoutMs: 4000 }); } catch { return null; }
}

/** يطلب من الخادم حفظ السجل. الخادم يجلب البيانات بنفسه ولا يقبلها من العميل. */
export function publishRecord(anilistId) {
  fetchJson(`${getServerUrl()}/api/anime/${anilistId}`, { method: 'POST', timeoutMs: 120000 }).catch(() => {});
}
