// الاتصال بخادم الترجمة المركزي (server/). غيابه لا يعطل التطبيق.
import { fetchJson } from './net.js';

const URL_KEY = 'animehub:server-url';
export const DEFAULT_SERVER = 'http://127.0.0.1:4002';
const read = key => { try { return localStorage.getItem(key); } catch { return null; } };
const write = (key, value) => { try { value ? localStorage.setItem(key, value) : localStorage.removeItem(key); } catch {} };

export const getServerUrl = () => read(URL_KEY) || DEFAULT_SERVER;
export const setServerUrl = url => write(URL_KEY, /^https?:\/\//i.test(url) ? url.replace(/\/+$/, '') : '');

export function clientId() {
  let id = read('animehub:client-id');
  if (!id) {
    id = Array.from(crypto.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2, '0')).join('');
    write('animehub:client-id', id);
  }
  return id;
}

export async function centralTranslation(anilistId, episode, signal) {
  try { return await fetchJson(`${getServerUrl()}/api/translations/${anilistId}/${encodeURIComponent(episode)}`, { signal, timeoutMs: 4000 }); }
  catch { return null; }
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
