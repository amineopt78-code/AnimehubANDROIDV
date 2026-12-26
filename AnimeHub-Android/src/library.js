// تحميل المكتبة بمهلة، مع آخر نسخة محفوظة عند انقطاع الاتصال.
const KEY = 'animehub:library';

export async function fetchLibrary(url, { timeoutMs = 12000 } = {}) {
  try {
    const response = await fetch(`${url}?t=${Date.now()}`, { cache: 'no-store', signal: AbortSignal.timeout(timeoutMs) });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const data = await response.json();
    if (!Array.isArray(data)) throw new Error('صيغة library.json غير متوقعة');
    try { localStorage.setItem(KEY, JSON.stringify(data)); } catch {}
    return { data, offline: false };
  } catch (error) {
    let saved = null;
    try { saved = JSON.parse(localStorage.getItem(KEY)); } catch {}
    if (Array.isArray(saved) && saved.length) return { data: saved, offline: true };
    throw error;
  }
}
