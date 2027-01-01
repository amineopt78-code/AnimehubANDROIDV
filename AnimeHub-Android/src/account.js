// Google sign-in and private per-user cloud sync.
import { SocialLogin } from '@capgo/capacitor-social-login';
import { fetchJson } from './net.js';

const WEB_CLIENT_ID = '327143171928-hfbe72rmjpu29u7g9blp1adp21bi503o.apps.googleusercontent.com';
const WORKER_URL = String(import.meta.env?.VITE_CACHE_WORKER_URL || '').replace(/\/+$/, '');
const TOKEN_KEY = 'animehub:account-token';
const USER_KEY = 'animehub:account-user';
const KEYS = {
  saved: 'animehub:saved',
  history: 'animehub:history',
  discovered: 'animehub:discovered',
  savedState: 'animehub:saved-state'
};

let initializePromise;
let syncPromise;

const read = key => { try { return localStorage.getItem(key); } catch { return null; } };
const write = (key, value) => { try { value == null ? localStorage.removeItem(key) : localStorage.setItem(key, value); } catch {} };
const parse = (key, fallback) => { try { return JSON.parse(read(key) || '') ?? fallback; } catch { return fallback; } };
const token = () => read(TOKEN_KEY) || '';

function requireWorker() {
  if (!WORKER_URL || !/^https:\/\//i.test(WORKER_URL)) {
    throw new Error('خدمة الحسابات غير مضبوطة في نسخة التطبيق');
  }
  return WORKER_URL;
}

async function initializeGoogle() {
  if (!initializePromise) {
    initializePromise = SocialLogin.initialize({
      google: {
        webClientId: WEB_CLIENT_ID,
        mode: 'online',
        // The backend only needs the signed ID token; skip the optional access-token authorization step.
        skipAuthOnlyAuthorizationAfterSignIn: true
      }
    }).catch(error => {
      initializePromise = null;
      throw error;
    });
  }
  return initializePromise;
}

function localData() {
  return {
    saved: parse(KEYS.saved, []).filter(value => typeof value === 'string' || typeof value === 'number').map(String),
    savedState: parse(KEYS.savedState, {}),
    history: parse(KEYS.history, {}),
    discovered: parse(KEYS.discovered, {})
  };
}

function mergeHistory(left = {}, right = {}) {
  const merged = {};
  for (const id of new Set([...Object.keys(left || {}), ...Object.keys(right || {})])) {
    const a = left?.[id] || {};
    const b = right?.[id] || {};
    const seen = {};
    for (const episode of new Set([...Object.keys(a.seen || {}), ...Object.keys(b.seen || {})])) {
      const x = a.seen?.[episode];
      const y = b.seen?.[episode];
      seen[episode] = (Number(y?.updatedAt || b.at || 0) > Number(x?.updatedAt || a.at || 0)) ? y : (x || y);
    }
    const latest = Number(b.at || 0) > Number(a.at || 0) ? b : a;
    merged[id] = { ...latest, seen };
  }
  return merged;
}

function mergeDiscovered(left = {}, right = {}) {
  const merged = {};
  for (const id of new Set([...Object.keys(left || {}), ...Object.keys(right || {})])) {
    const a = left?.[id];
    const b = right?.[id];
    merged[id] = Number(b?.openedAt || 0) > Number(a?.openedAt || 0) ? b : (a || b);
  }
  return Object.fromEntries(Object.entries(merged).sort((a, b) => Number(b[1]?.openedAt || 0) - Number(a[1]?.openedAt || 0)).slice(0, 150));
}

function mergeSaved(a = {}, b = {}) {
  const states = {};
  const left = { ...(a.savedState || {}) };
  const right = { ...(b.savedState || {}) };
  for (const id of Array.isArray(a.saved) ? a.saved : []) if (!left[String(id)]) left[String(id)] = { saved: true, at: 0 };
  for (const id of Array.isArray(b.saved) ? b.saved : []) if (!right[String(id)]) right[String(id)] = { saved: true, at: 0 };
  for (const id of new Set([...Object.keys(left), ...Object.keys(right)])) {
    const x = left[id], y = right[id];
    states[id] = Number(y?.at || 0) >= Number(x?.at || 0) ? (y || x) : x;
  }
  return { states, saved: Object.keys(states).filter(id => states[id]?.saved) };
}

function mergeData(a = {}, b = {}) {
  const saved = mergeSaved(a, b);
  return {
    saved: saved.saved,
    savedState: saved.states,
    history: mergeHistory(a.history, b.history),
    discovered: mergeDiscovered(a.discovered, b.discovered)
  };
}

function applyData(data) {
  write(KEYS.saved, JSON.stringify(Array.isArray(data?.saved) ? data.saved : []));
  write(KEYS.savedState, JSON.stringify(data?.savedState && typeof data.savedState === 'object' ? data.savedState : {}));
  write(KEYS.history, JSON.stringify(data?.history && typeof data.history === 'object' ? data.history : {}));
  write(KEYS.discovered, JSON.stringify(data?.discovered && typeof data.discovered === 'object' ? data.discovered : {}));
}

function accountRequest(path, options = {}) {
  return fetchJson(requireWorker() + path, {
    ...options,
    headers: { ...(options.headers || {}), ...(token() ? { Authorization: 'Bearer ' + token() } : {}) },
    timeoutMs: options.timeoutMs || 20000
  });
}

function clearSession() {
  write(TOKEN_KEY, null);
  write(USER_KEY, null);
}

export const getAccountUser = () => parse(USER_KEY, null);

export function recordSavedChange(id, saved) {
  const state = parse(KEYS.savedState, {});
  state[String(id)] = { saved: Boolean(saved), at: Date.now() };
  write(KEYS.savedState, JSON.stringify(state));
}

export async function signInWithGoogle() {
  await initializeGoogle();
  const response = await SocialLogin.login({ provider: 'google', options: {} });
  const idToken = response?.result?.idToken;
  if (response?.result?.responseType !== 'online' || !idToken) {
    throw new Error('لم تُرجع Google رمز هوية صالحاً');
  }
  const session = await fetchJson(requireWorker() + '/v1/auth/google', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ idToken }),
    timeoutMs: 25000
  });
  if (!session?.token || !session?.user) throw new Error('استجابة تسجيل الدخول غير مكتملة');
  write(TOKEN_KEY, session.token);
  write(USER_KEY, JSON.stringify(session.user));
  await syncAccount();
  return session.user;
}

async function performSync() {
  if (!token()) return false;
  let remote;
  try {
    remote = await accountRequest('/v1/account/sync');
  } catch (error) {
    if (error.status === 401) clearSession();
    throw error;
  }
  if (remote?.user) write(USER_KEY, JSON.stringify(remote.user));
  let merged = mergeData(localData(), remote?.data || {});
  applyData(merged);
  let saved = await accountRequest('/v1/account/sync', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ baseRevision: Number(remote?.revision || 0), data: merged })
  });
  if (saved?.conflict) {
    merged = mergeData(localData(), saved.data || {});
    applyData(merged);
    saved = await accountRequest('/v1/account/sync', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ baseRevision: Number(saved.revision || 0), data: merged })
    });
  }
  if (saved?.conflict) throw new Error('تغيرت بيانات الحساب على جهاز آخر؛ أعد المزامنة');
  return true;
}

export function syncAccount() {
  if (syncPromise) return syncPromise;
  syncPromise = performSync().finally(() => { syncPromise = null; });
  return syncPromise;
}

export async function initializeAccount() {
  if (!token()) return null;
  try {
    await syncAccount();
  } catch (error) {
    if (error.status !== 401) throw error;
  }
  return getAccountUser();
}

export async function signOutAccount() {
  if (token()) {
    try { await accountRequest('/v1/auth/logout', { method: 'POST' }); } catch {}
  }
  clearSession();
}
