// الاتصال بخادم الترجمة المركزي (server/). غيابه لا يعطل التطبيق.
import { fetchJson } from './net.js';

const URL_KEY = 'animehub:server-url';
// عنوان الخادم العام يُثبّت وقت البناء (VITE_SERVER_URL) حتى يعمل لكل المستخدمين دون إعداد.
const env = import.meta.env || {};
export const DEFAULT_SERVER = String(env.VITE_SERVER_URL || 'http://127.0.0.1:4001').replace(/\/+$/, '');
const read = key => { try { return localStorage.getItem(key); } catch { return null; } };
const write = (key, value) => { try { value ? localStorage.setItem(key, value) : localStorage.removeItem(key); } catch {} };

export const getServerUrl = () => {
  const saved = read(URL_KEY);
  // 4002 مخصص للوحة الإدارة؛ خادم AnimeHub API يعمل على 4001.
  if (saved && /^https?:\/\/(127\.0\.0\.1|localhost):4002$/i.test(saved)) {
    const migrated = saved.replace(/:4002$/i, ':4001');
    write(URL_KEY, migrated);
    return migrated;
  }
  return saved || DEFAULT_SERVER;
};
export const setServerUrl = url => write(URL_KEY, /^https?:\/\//i.test(url) ? url.replace(/\/+$/, '') : '');

export function clientId() {
  let id = read('animehub:client-id');
  if (!id) {
    id = Array.from(crypto.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2, '0')).join('');
    write('animehub:client-id', id);
  }
  return id;
}

/** status: found | unchanged | missing (الخادم أجاب: لا توجد) | offline */
export async function centralTranslation(anilistId, episode, signal, have = '') {
  try {
    const data = await fetchJson(`${getServerUrl()}/api/translations/${anilistId}/${encodeURIComponent(episode)}${have ? '?have=' + encodeURIComponent(have) : ''}`, { signal, timeoutMs: 6000 });
    if (data.unchanged) return { status: 'unchanged' };
    return data.content ? { status: 'found', data } : { status: 'offline' };
  } catch (error) { return { status: error.status === 404 ? 'missing' : 'offline' }; }
}

export async function requestInfo(anilistId, episode, signal) {
  try { return await fetchJson(`${getServerUrl()}/api/requests/${anilistId}/${encodeURIComponent(episode)}?client=${clientId()}`, { signal, timeoutMs: 4000 }); }
  catch { return null; }
}

export const sendRequest = body => fetchJson(`${getServerUrl()}/api/requests`, {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...body, clientId: clientId() }), timeoutMs: 8000
});

/** يطلب من الخادم البحث عن ترجمة عربية جاهزة في SubDL وتنزيلها. يرمي خطأ برسالة واضحة. */
export async function searchSubDL(query, signal) {
  const server = getServerUrl();
  try {
    return await fetchJson(`${server}/api/subdl`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(query),
      signal,
      timeoutMs: 60000
    });
  } catch (error) {
    let reason = '';
    try { reason = JSON.parse(error.body).error; } catch {}
    if (reason === 'غير موجود') reason = 'خادم الترجمة قديم ولا يدعم SubDL، حدّثه وأعد تشغيله';
    if (!reason) reason = error.name === 'TimeoutError' ? 'انتهت مهلة خادم الترجمة'
      : error.status ? 'رد غير صالح من خادم الترجمة (HTTP ' + error.status + ')'
      : 'تعذر الاتصال بخادم الترجمة ' + server;
    throw new Error(reason);
  }
}
