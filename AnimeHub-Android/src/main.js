import './style.css';
import { shieldHeaders, addShieldIdentityToUrl } from './shield-identity.js';
import Hls from 'hls.js';
import { Capacitor, CapacitorHttp, registerPlugin } from '@capacitor/core';
import { SocialLogin } from '@capgo/capacitor-social-login';
import { StatusBar, Style } from '@capacitor/status-bar';
import { createNativeLoader } from './native-hls.js';
import { deliverToPlayer, sanitizeHeaders } from './playback.js';
import { createWitanime } from './sources/witanime.js';
import { createAnime4up } from './sources/anime4up.js';
import { discoverSources, isArabicTrack, listEpisodes, seedEpisodeLists } from './anivexa.js';
import { allRecords, saveRecord, isFresh, serverRecord, publishRecord } from './records.js';
import { resolveAniListId, searchAniList, preferLocal, browseAniList, browseAiringSchedule, browseUpcomingAnime, fetchAnime } from './anilist.js';
import { resolveMediaFireUrl } from './mediafire-resolver.js';
import { loadEpisodeList, providerEpisodeNumbers } from './episodes.js';
import { rankSources, findUsable } from './source-subtitle.js';
import { nextCandidate, rankCandidates } from './failover.js';
import { getServerUrl, setServerUrl, centralTranslation, searchSubDL, requestInfo, sendRequest } from './central.js';
import { fetchJson } from './net.js';
import { createSubtitleSession, fetchSubtitle } from './subtitles.js';
import { detectFormat, toVtt, shiftVtt } from './subtitle-format.js';
import { applySubDL, subdlQuery, waitForProviders } from './subdl-player.js';
import { getApiKey, setApiKey, translateSubtitle } from './translate.js';
import { readSubtitle, saveSubtitle, deleteSubtitle } from './cache.js';
import { resolveStored, centralTrack, isEmbeddedArabic } from './central-subtitle.js';
import { fetchLibrary } from './library.js';
import { rotate, watchFullscreen } from './screen.js';
import { saveProgress, episodeState, readHistory, recentlyWatched } from './watch.js';
import { getCurrentUser, restoreSession, registerAccount, loginAccount, googleLogin, updateAccountProfile, addWatchSeconds, getWatchtimeCredentials, logoutAccount, getSocialProfile, getEpisodeComments, postEpisodeComment, saveSocialAnime, removeSocialAnime, uploadAccountAvatar, markEpisodeCompleted, getWatchHistory, saveWatchHistory } from './auth.js';

// روابط المكتبة من شبكة AniZone، وخوادمها قد تشترط هذا الـReferer.
const DEFAULT_REFERER = 'https://anizone.to/';
const DEFAULT_REFERERS = { anizone: DEFAULT_REFERER };

// Google Web OAuth Client ID: used by Android Credential Manager and verified by Worker.
const GOOGLE_WEB_CLIENT_ID = '327143171928-hfbe72rmjpu29u7g9blp1adp21bi503o.apps.googleusercontent.com';
let googleAuthInitialization = null;
async function initializeGoogleAuth() {
  if (!googleAuthInitialization) {
    googleAuthInitialization = SocialLogin.initialize({
      google: { webClientId: GOOGLE_WEB_CLIENT_ID, mode: 'online', skipAuthOnlyAuthorizationAfterSignIn: true }
    }).catch(error => { googleAuthInitialization = null; throw error; });
  }
  return googleAuthInitialization;
}

// Keep the Android notification/status bar outside the WebView content area.
if (Capacitor.isNativePlatform()) {
  StatusBar.setOverlaysWebView({ overlay: false }).catch(() => {});
  StatusBar.setStyle({ style: Style.Light }).catch(() => {});
  StatusBar.setBackgroundColor({ color: '#090910' }).catch(() => {});
}

// Witanime's own server list is queried directly; Mega URLs are handed to AZ Player
// unchanged so its native Mega resolver can use the fragment decryption key.
const witanimeWebView = Capacitor.isNativePlatform() && Capacitor.isPluginAvailable('WitanimeWebView')
  ? registerPlugin('WitanimeWebView') : null;
const witanimeMegaSource = createWitanime({
  webViewSources: witanimeWebView ? async url => witanimeWebView.getSources({ url }) : null,
  webViewResolve: witanimeWebView ? async args => witanimeWebView.resolveServer(args) : null,
  request: async ({ method, url, headers, body }) => {
    if (Capacitor.isNativePlatform()) {
      const response = await CapacitorHttp.request({
        url, method, headers, responseType: 'text', disableRedirects: true,
        connectTimeout: 15000, readTimeout: 20000,
        ...(body !== undefined ? { data: body } : {})
      });
      return { status: response.status, headers: response.headers || {}, data: response.data ?? '', url: response.url || url };
    }
    const response = await fetch(url, { method, headers, body, redirect: 'manual' });
    return { status: response.status, headers: Object.fromEntries(response.headers.entries()), data: await response.text(), url: response.url || url };
  }
});

const anime4upSource = createAnime4up({
  request: async ({ method, url, headers, body }) => {
    if (Capacitor.isNativePlatform()) {
      const response = await CapacitorHttp.request({
        url, method, headers, responseType: 'text', disableRedirects: false,
        connectTimeout: 15000, readTimeout: 25000,
        ...(body !== undefined ? { data: body } : {})
      });
      return { status: response.status, headers: response.headers || {}, data: response.data ?? '', url: response.url || url };
    }
    const response = await fetch(url, { method, headers, body, redirect: 'follow' });
    return { status: response.status, headers: Object.fromEntries(response.headers.entries()), data: await response.text(), url: response.url || url };
  }
});

const LIBRARY_URL = 'https://raw.githubusercontent.com/amineopt78-code/Amine./main/library.json';
const readSaved = () => { try { const value = JSON.parse(localStorage.getItem('animehub:saved') || '[]'); return new Set(Array.isArray(value) ? value : []); } catch { return new Set(); } };
const state = { anime: [], discover: [], filtered: [], saved: readSaved(), favorites: readSaved(), query: '', activeAnime: null, currentEpisode: '', hls: null, subtitleSession: null, discovery: null, listing: null, searchAbort: null, searchTimer: null, watchTimer: null, external: new Map(Object.values(allRecords()).map(r => [r.anime.id, r.anime])) };

const $ = (s) => document.querySelector(s);
const escapeHtml = (v='') => String(v).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const posterOf = a => { const poster = String(a?.poster || '').trim(); if (!poster) return ''; if (/^(https?:|data:|blob:)/i.test(poster)) return poster; const relativePath = poster.startsWith('/') ? poster.slice(1) : poster; return `https://raw.githubusercontent.com/amineopt78-code/Amine./main/${relativePath}`; };
const episodesOf = a => a.links && typeof a.links === 'object' ? Object.entries(a.links).filter(([,url]) => typeof url === 'string' && url.trim()) : [];

async function loadLibrary() {
  // اكتشاف الأنميات مستقل عن مستودع روابط الحلقات القديم.
  loadDiscover();
  try {
    const { data, offline } = await fetchLibrary(LIBRARY_URL);
    if (offline) toast('لا يوجد اتصال، نعرض آخر نسخة محفوظة من المكتبة');
    state.anime = data;
    state.filtered = [];
    renderGrid();
    renderGenres();
    renderHome();
    loadRows();
  } catch (err) {
    if (!state.discover.length) {
      $('#anime-grid').innerHTML = `<div class="error">تعذّر تحميل الأنميات. تحقق من اتصال الإنترنت ثم أعد المحاولة.<small>${escapeHtml(err.message)}</small><button class="secondary-btn" id="retry">إعادة المحاولة</button></div>`;
      $('#retry')?.addEventListener('click', loadLibrary);
    } else toast('تعذر تحديث روابط المكتبة القديمة؛ الاكتشاف يعمل من AniList');
  }
}

const findAnime = id => state.anime.find(x => String(x.id) === String(id)) || state.external.get(String(id));
const GENRE_AR = {"Action":"أكشن","Adventure":"مغامرات","Comedy":"كوميديا","Drama":"دراما","Fantasy":"خيال","Horror":"رعب","Mystery":"غموض","Romance":"رومانسي","Sci-Fi":"خيال علمي","Slice of Life":"شريحة من الحياة","Sports":"رياضة","Supernatural":"خوارق","Thriller":"تشويق","Psychological":"نفسي","Mecha":"ميكا","Music":"موسيقى","Ecchi":"إيتشي","Hentai":"هنتاي","Mahou Shoujo":"فتاة ساحرة","Martial Arts":"فنون قتالية","Historical":"تاريخي","Military":"عسكري","Parody":"محاكاة ساخرة","Police":"بوليسي","Samurai":"ساموراي","Space":"فضاء","Vampire":"مصاصو دماء","Kids":"أطفال","Educational":"تعليمي","Gourmet":"طبخ","Work":"عمل","Award Winning":"حائز على جوائز","Visual Arts":"فنون بصرية"};
const genresOf = a => String(a.genres || '').split(/[،,|]/).map(v => v.trim()).filter(Boolean);
const genreLabel = value => GENRE_AR[value] || value;
function renderHome() {
  const recent = recentlyWatched().map(item => ({ ...item, anime: findAnime(item.id) })).filter(item => item.anime);
  $('#continue').classList.remove('hidden');
  $('#continue-list').innerHTML = recent.length ? recent.map(item => `
    <button class="continue-card" data-id="${escapeHtml(item.id)}" data-episode="${escapeHtml(item.episode)}">
      ${posterOf(item.anime) ? `<img src="${escapeHtml(posterOf(item.anime))}" loading="lazy" alt="">` : ''}
      <span>${escapeHtml(item.anime.title || '')}<small>الحلقة ${escapeHtml(item.episode)}</small></span>
      <i style="width:${Math.round((item.done ? 1 : item.ratio || 0) * 100)}%"></i>
    </button>`).join('') : '<div class="continue-empty">ستظهر هنا الحلقات التي تتابعها بعد بدء المشاهدة.</div>';
  document.querySelectorAll('.continue-card').forEach(card => card.addEventListener('click', () => {
    openAnime(card.dataset.id);
    const a = findAnime(card.dataset.id);
    if (a) playEpisode(a, card.dataset.episode);
  }));
}
function renderGenres() {
  const counts = new Map();
  for (const a of state.discover) for (const g of genresOf(a)) counts.set(g, (counts.get(g) || 0) + 1);
  const top = [...counts].sort((x, y) => y[1] - x[1]).slice(0, 12).map(([g]) => g);
  $('#genres').innerHTML = top.length ? ['الكل', ...top].map((g, i) => `<button class="chip${i ? '' : ' active'}" data-genre="${i ? escapeHtml(g) : ''}">${escapeHtml(genreLabel(g))}</button>`).join('') : '';
  document.querySelectorAll('.chip').forEach(chip => chip.addEventListener('click', () => {
    cancelRemoteSearch();
    document.querySelectorAll('.chip').forEach(x => x.classList.toggle('active', x === chip));
    state.filtered = chip.dataset.genre ? state.discover.filter(a => genresOf(a).includes(chip.dataset.genre)) : [...state.discover];
    renderGrid();
  }));
}
async function loadDiscover() {
  $('#anime-grid').innerHTML = '<div class="loading">جارٍ تحميل الأنميات المشهورة من AniList...</div>';
  try {
    const list = preferLocal(await browseAniList('POPULARITY_DESC'), state.anime);
    state.discover = list;
    for (const anime of list) if (anime.external) state.external.set(anime.id, anime);
    state.filtered = [...list];
    renderGenres();
    renderGrid();
    $('#hero-action').onclick = () => showAppPage('anime');
  } catch (error) {
    if (!state.discover.length) $('#anime-grid').innerHTML = `<div class="error">تعذّر تحميل الأنميات المشهورة من AniList.<small>${escapeHtml(error.message)}</small><button class="secondary-btn" id="retry-discover">إعادة المحاولة</button></div>`;
    $('#retry-discover')?.addEventListener('click', loadDiscover);
  }
}
// ملصق مفقود: نجرب غلاف AniList، وإلا نعرض البديل بدل أيقونة الصورة المكسورة.
async function replacePoster(img, a) {
  const placeholder = () => img.replaceWith(Object.assign(document.createElement('div'), { className: 'poster-placeholder', textContent: 'ANIME' }));
  try {
    const cover = (await fetchAnime(await resolveAniListId(a)))?.poster;
    if (!cover) return placeholder();
    a.poster = cover;
    img.addEventListener('error', placeholder, { once: true });
    img.src = cover;
  } catch { placeholder(); }
}
async function loadRows() {
  for (const [sort, id] of [['POPULARITY_DESC', 'popular'], ['SCORE_DESC', 'top']]) {
    try {
      const list = preferLocal(await browseAniList(sort), state.anime);
      for (const a of list) if (a.external) state.external.set(a.id, a);
      $(`#${id}-list`).innerHTML = list.map(a => `
        <button class="row-card" data-id="${escapeHtml(a.id)}">
          ${posterOf(a) ? `<img src="${escapeHtml(posterOf(a))}" loading="lazy" alt="">` : '<div class="poster-placeholder">ANIME</div>'}
          <span dir="auto">${escapeHtml(a.title || '')}</span><small>${escapeHtml(String(a.info || a.year || '').split(' · ').find(part => part.startsWith('★')) || a.year || '')}</small>
        </button>`).join('');
      document.querySelectorAll(`#${id}-list .row-card`).forEach(card => card.addEventListener('click', () => openAnime(card.dataset.id)));
      $(`#${id}`).classList.toggle('hidden', !list.length);
    } catch {}
  }
}
// صفوف الرئيسية تختفي أثناء البحث وفي "مكتبتي".
const showHomeRows = show => $('#home-rows').classList.toggle('hidden', !show);

const descriptionTranslations = new Map();
async function translateAnimeDescription(anime, element) {
  if (!anime || !element) return;
  const source = String(anime.story || '').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
  if (!source || /[\u0600-\u06ff]/.test(source)) return;
  const key = String(anime.anilistId || anime.id || anime.title || 'unknown');
  const cacheKey = 'animehub:description:ar:v3:' + key;
  try {
    const saved = localStorage.getItem(cacheKey);
    if (saved) { if (element.isConnected) { element.textContent = saved; element.dir = 'rtl'; element.style.textAlign = 'right'; } return; }
  } catch {}
  const chunks = source.match(/[\s\S]{1,450}/g) || [];
  const translatedParts = [];
  for (const chunk of chunks) {
    try {
      const url = 'https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=ar&dt=t&q=' + encodeURIComponent(chunk);
      let part = '';
      try {
        const response = await fetch(url, { headers: { Accept: 'application/json' } });
        if (!response.ok) throw new Error('translation HTTP ' + response.status);
        const data = await response.json();
        part = Array.isArray(data?.[0]) ? data[0].map(row => row?.[0] || '').join('') : '';
      } catch {}
      if (!part.trim()) {
        const fallbackUrl = 'https://api.mymemory.translated.net/get?q=' + encodeURIComponent(chunk) + '&langpair=en|ar';
        const fallbackResponse = await fetch(fallbackUrl, { headers: { Accept: 'application/json' } });
        if (fallbackResponse.ok) {
          const fallbackData = await fallbackResponse.json();
          part = String(fallbackData?.responseData?.translatedText || '').trim();
        }
      }
      if (!part.trim() || /MYMEMORY WARNING|QUERY LENGTH LIMIT/i.test(part)) throw new Error('translation unavailable');
      translatedParts.push(part);
    } catch {
      translatedParts.length = 0;
      break;
    }
  }
  const translated = translatedParts.join('').trim();
  if (translated && element.isConnected) {
    element.textContent = translated;
    element.dir = 'rtl';
    element.style.textAlign = 'right';
    try { localStorage.setItem(cacheKey, translated); } catch {}
  }
}
function genresArabic(value) {
  return String(value || '').split(/[،,|]/).map(part => genreLabel(part.trim())).filter(Boolean).join('، ');
}
function renderGrid() {
  const list = state.filtered;
  if (!list.length) { $('#anime-grid').innerHTML = '<div class="empty">لا توجد نتائج مطابقة.</div>'; return; }
  $('#anime-grid').innerHTML = list.map(a => `
    <button class="anime-card" data-id="${escapeHtml(a.id)}">
      <div class="poster-wrap">${a.poster ? `<img src="${escapeHtml(posterOf(a))}" loading="lazy" alt="">` : '<div class="poster-placeholder">ANIME</div>'}
        <span class="card-tag">${escapeHtml(a.year || 'Anime')}</span>
        <span class="save-mark">${state.favorites.has(String(a.id)) ? '♥' : '♡'}</span>
      </div>
      <span class="card-title" dir="auto">${escapeHtml(a.title || 'بدون عنوان')}</span>
      <span class="card-meta">${escapeHtml(a.status || genresOf(a).slice(0,2).map(genreLabel).join('، ') || '')}</span>
    </button>`).join('');
  document.querySelectorAll('.anime-card').forEach(card => { const img = card.querySelector('img'); img?.addEventListener('error', () => replacePoster(img, findAnime(card.dataset.id)), { once: true }); });
  document.querySelectorAll('.anime-card').forEach(card => card.addEventListener('click', () => openAnime(card.dataset.id)));
}

function openAnime(id) {
  const a = state.anime.find(x => String(x.id) === String(id)) || state.external.get(String(id));
  if (!a) return;
  destroyPlayer();
  state.listing?.abort();
  state.activeAnime = a;
  const local = episodesOf(a).map(([n]) => n);
  $('#modal-body').innerHTML = `
    <div class="detail-layout">
      ${posterOf(a) ? `<img class="detail-poster" src="${escapeHtml(posterOf(a))}" alt="">` : ''}
      <div class="detail-info"><span class="eyebrow">${escapeHtml(a.year || 'Anime')}</span><h2>${escapeHtml(a.title || '')}</h2>
      <div class="detail-meta">${escapeHtml([a.titleJa, a.external ? a.status : '', a.info].filter(Boolean).join(' · '))}</div>
      <p id="anime-story">${escapeHtml(a.story || 'لا توجد قصة متاحة حالياً.')}</p>
      <div class="detail-meta">${escapeHtml(genresArabic(a.genres))}</div>
      ${a.external ? '<div class="muted">من AniList</div>' : ''}<div class="anime-social-actions"><button id="favorite-toggle" class="secondary-btn favorite-action${state.favorites.has(String(a.id)) ? ' is-favorite' : ''}">${state.favorites.has(String(a.id)) ? '<span aria-hidden="true">♥</span> في المفضلة' : '<span aria-hidden="true">♡</span> أضف للمفضلة'}</button></div></div>
    </div>
    <div id="player-area"></div>
    <h3 class="episode-heading">الحلقات <small id="episode-count"></small></h3>
    <div class="episode-list"></div>`;
  if (a.external) saveRecord(a);
  $('#favorite-toggle').onclick = () => toggleFavorite(a.id);
  translateAnimeDescription(a, $('#anime-story'));
  if ($('#modal').classList.contains('hidden')) {
    state.modalScrollY = window.scrollY;
    window.scrollTo(0, 0);
    if (history.state?.modal !== true) history.pushState({ modal: true }, '');
  }
  $('#modal').classList.remove('hidden');
  if (local.length) renderEpisodes(a, local);
  else loadProviderEpisodes(a);
}
function renderEpisodes(a, numbers) {
  $('#episode-count').textContent = numbers.length;
  state.numbers = numbers.map(String);
  const last = readHistory()[a.id]?.episode;
  $('.episode-list').innerHTML = numbers.map(n => {
    const seen = episodeState(a.id, n);
    return `<button class="episode-btn${seen?.done ? ' watched' : ''}${String(n) === last ? ' last' : ''}" data-episode="${escapeHtml(n)}">الحلقة ${escapeHtml(n)} <span>${seen?.done ? '✓' : '▶'}</span></button>`;
  }).join('');
  document.querySelectorAll('.episode-btn').forEach(btn => btn.addEventListener('click', () => playEpisode(a, btn.dataset.episode)));
}
const EMPTY_NOTE = 'لا توجد حلقات متاحة لهذا العنوان حالياً.';
async function loadProviderEpisodes(a) {
  const controller = new AbortController();
  state.listing = controller;
  const providers = {};
  async function listProviders({ onUpdate }) {
    const anilistId = await resolveAniListId(a, { signal: controller.signal });
    let record = allRecords()[a.id];
    if (!isFresh(record)) {
      const remote = await serverRecord(anilistId, controller.signal);
      if (remote?.anime && a.external) saveRecord({ ...a, ...remote.anime, id: a.id });
      if (isFresh(remote)) record = remote;
    }
    if (controller.signal.aborted) return [];
    if (isFresh(record)) {
      seedEpisodeLists(anilistId, record.providers);
      if (a.external) saveRecord(a, { providers: record.providers, providersAt: record.providersAt });
      return providerEpisodeNumbers(record.providers);
    }
    const numbers = await listEpisodes(anilistId, {
      signal: controller.signal,
      onUpdate: list => { if (!controller.signal.aborted) onUpdate(list); },
      onProvider: (name, result) => { if (result.list.length) providers[name] = result.list; }
    });
    if (!controller.signal.aborted && Object.keys(providers).length) {
      if (a.external) saveRecord(a, { providers, providersAt: Date.now() });
      publishRecord(anilistId);
    }
    return numbers;
  }
  const listed = await loadEpisodeList({
    anime: a,
    listProviders,
    fetchMeta: async () => fetchAnime(await resolveAniListId(a, { signal: controller.signal }), { signal: controller.signal }),
    render: (numbers) => {
      if (!controller.signal.aborted) renderEpisodes(a, numbers);
    }
  });
  if (!controller.signal.aborted && !listed.numbers.length) {
    toast(listed.error?.message || EMPTY_NOTE);
  }
}
async function toggleSaved(id) { return toggleFavorite(id); }
async function toggleFavorite(id) {
  const key=String(id), adding=!state.favorites.has(key), anime=findAnime(id)||{id,title:String(id)};
  adding ? state.favorites.add(key) : state.favorites.delete(key);
  if (adding) state.saved.add(key); else state.saved.delete(key);
  try { localStorage.setItem('animehub:saved',JSON.stringify([...state.saved])); } catch {}
  if (getCurrentUser()) {
    try { if(adding) await saveSocialAnime('favorite',anime); else await removeSocialAnime('favorite',id); }
    catch(error) { toast('تعذرت مزامنة المفضلة: '+error.message); }
  }
  if ($('#favorite-toggle')) {
    $('#favorite-toggle').classList.toggle('is-favorite',adding);
    $('#favorite-toggle').innerHTML=adding?'<span aria-hidden="true">♥</span> في المفضلة':'<span aria-hidden="true">♡</span> أضف للمفضلة';
  }
  if (state.page==='saved' && !adding) state.filtered=state.filtered.filter(a=>String(a.id)!==key);
  renderGrid();
  toast(adding?'أضيف إلى المفضلة':'أزيل من المفضلة');
}
async function syncAccountSocial() {
  const user=getCurrentUser(); if(!user)return;
  try {
    const data=await getSocialProfile(user.id);
    state.favorites=new Set((data.favorites||[]).map(a=>String(a.id)));
    state.saved=new Set(state.favorites);
    try { localStorage.setItem('animehub:saved',JSON.stringify([...state.saved])); } catch {}
    // Merge local and cloud watch progress instead of overwriting either device's history.
    const localHistory=readHistory();
    const cloudResult=await getWatchHistory();
    const cloudHistory=cloudResult?.history && typeof cloudResult.history==='object' ? cloudResult.history : {};
    const merged={...cloudHistory};
    for (const [animeId, localEntry] of Object.entries(localHistory)) {
      const cloudEntry=merged[animeId] && typeof merged[animeId]==='object' ? merged[animeId] : {};
      const seen={...(cloudEntry.seen||{}),...(localEntry?.seen||{})};
      const latest=(Number(localEntry?.at)||0) >= (Number(cloudEntry?.at)||0) ? localEntry : cloudEntry;
      merged[animeId]={...cloudEntry,...localEntry,episode:latest?.episode || cloudEntry.episode || localEntry?.episode || '',at:Math.max(Number(localEntry?.at)||0,Number(cloudEntry?.at)||0),seen};
    }
    try { localStorage.setItem('animehub:history',JSON.stringify(merged)); } catch {}
    await saveWatchHistory(merged);
    if(state.page==='account')renderAccountPage();
  } catch(error) { console.warn('[AnimeZenKora] account sync:',error); }
}
function playEpisode(a, number) {
  const url = a.links?.[number] || '';
  destroyPlayer();
  state.currentEpisode=String(number);
  $('#modal-body').innerHTML = `<div id="episode-page" class="episode-page" dir="rtl"><header class="episode-page-header"><button id="episode-back" class="secondary-btn">‹ صفحة الأنمي</button><strong>${escapeHtml(a.title||'')}</strong><button id="episode-comments-toggle" class="primary-btn">التعليقات</button></header><div id="player-area"></div></div><section id="episode-comments-page" class="comments-page hidden" dir="rtl"><header class="comments-page-header"><button id="episode-comments-back" class="secondary-btn">‹ العودة للحلقة</button><strong>تعليقات الحلقة ${escapeHtml(number)}</strong><span></span></header><div class="comments-warning">تنبيه: ممنوع نشر تعليق خارج نطاق الأنمي أو الحلقة.</div><div id="episode-comments-list"><div class="loading">جارٍ تحميل التعليقات...</div></div><button id="comment-compose-open" class="comment-compose-open" type="button" aria-label="إضافة تعليق">＋</button><form id="episode-comment-form" class="episode-comment-form hidden"><div id="comment-reply-context" class="comment-reply-context hidden"></div><div class="comment-compose-warning">ممنوع نشر تعليق خارج نطاق الأنمي.</div><textarea name="text" maxlength="1000" placeholder="اكتب تعليقك..." required></textarea><label class="comment-spoiler-option"><input type="checkbox" name="isSpoiler"> يحتوي على حرق</label><button class="primary-btn" type="submit">نشر</button><button id="comment-compose-cancel" class="secondary-btn" type="button">إلغاء</button><small id="comment-status"></small></form></section>`;
  $('#episode-back').onclick=()=>{destroyPlayer();openAnime(a.id);};
  $('#episode-comments-toggle').onclick=()=>{ $('#episode-page').classList.add('hidden'); $('#episode-comments-page').classList.remove('hidden'); loadEpisodeComments(a,number); };
  $('#episode-comments-back').onclick=()=>{ $('#episode-comments-page').classList.add('hidden'); $('#episode-page').classList.remove('hidden'); };
  $('#comment-compose-open').onclick=()=>{const form=$('#episode-comment-form');form.classList.remove('hidden');$('#comment-compose-open').classList.add('hidden');form.elements.text.focus();};
  $('#comment-compose-cancel').onclick=()=>{const form=$('#episode-comment-form');form.reset();delete form.dataset.replyTo;if(form.elements.isSpoiler)form.elements.isSpoiler.disabled=false;$('#comment-reply-context')?.classList.add('hidden');form.classList.add('hidden');$('#comment-compose-open').classList.remove('hidden');};
  $('#episode-comment-form').addEventListener('submit',async event=>{event.preventDefault();const form=event.currentTarget,status=$('#comment-status'),button=form.querySelector('[type=submit]');if(!getCurrentUser()){status.textContent='سجّل الدخول أولاً لإضافة تعليق.';return;}button.disabled=true;status.textContent='جارٍ النشر...';try{await postEpisodeComment(a.id,number,form.elements.text.value,form.dataset.replyTo||null,form.elements.isSpoiler.checked);form.reset();delete form.dataset.replyTo;if(form.elements.isSpoiler)form.elements.isSpoiler.disabled=false;$('#comment-reply-context')?.classList.add('hidden');form.elements.text.placeholder='اكتب تعليقك...';form.classList.add('hidden');$('#comment-compose-open').classList.remove('hidden');status.textContent='تم النشر.';await loadEpisodeComments(a,number);}catch(error){status.textContent=error.message;}finally{button.disabled=false;}});
  $('#player-area').innerHTML = `
    <div class="episode-nav episode-nav-top"><button id="prev-episode" class="secondary-btn">الحلقة السابقة</button><strong>الحلقة ${escapeHtml(number)}</strong><button id="next-episode" class="secondary-btn">الحلقة التالية</button></div>
    <section id="cloud-server-section" class="server-section">
      <div class="server-section-heading"><h3>السيرفرات الخارجية</h3><span>تفتح في AZ Player</span></div>
      <div id="cloud-server-list" class="server-button-list server-groups"><p class="server-empty">جارٍ البحث عن السيرفرات الخارجية...</p></div>
      <ul id="witcher-status" class="provider-status"></ul>
      <ul id="anime4up-status" class="provider-status"></ul>
      <ul id="witanime-status" class="provider-status"></ul>
    </section>
    <section id="anivexa-section" class="server-section anivexa-section">
      <div class="server-section-heading"><h3>سيرفرات داخلية</h3></div>
      <p class="anivexa-hint">قد تكون غير متصلة احيانا وقد تواجه مشاكل في الترجمة ينصح في السيرفرات الخارجية.</p>
      <div id="anivexa-server-list" class="server-button-list"><p class="server-empty">جارٍ البحث عن سيرفرات المشاهدة...</p></div>
    <div class="player-wrap">
      <div class="video-stage">
        <video id="video" controls controlslist="nofullscreen" playsinline autoplay></video>
        <button id="stage-full" class="stage-full" aria-label="ملء الشاشة">⛶</button>
        <button id="stage-rotate" class="stage-full stage-rotate" aria-label="تدوير الشاشة">⟳</button>
      </div>
      <div id="video-error" class="video-error hidden" role="alert"><span></span><button id="video-retry" class="secondary-btn">إعادة المحاولة</button></div>
      <div class="player-bar" dir="ltr">
        <button id="seek-back" aria-label="رجوع 10 ثوان">−10</button>
        <button id="seek-forward" aria-label="تقديم 10 ثوان">+10</button>
        <button id="skip-intro">تخطي المقدمة</button>
        <select id="speed-select" aria-label="سرعة التشغيل">${[0.75, 1, 1.25, 1.5, 2].map(v => `<option value="${v}"${v === 1 ? ' selected' : ''}>${v}×</option>`).join('')}</select>
      </div>
      <div class="subtitle-controls">
        <label class="subtitle-toggle"><input id="subtitle-enabled" type="checkbox" checked> الترجمة</label>
        <select id="subtitle-select" disabled><option value="">جارٍ البحث عن ترجمة عربية...</option></select>
        <span id="subtitle-status" role="status">يتم البحث عن الترجمات المتاحة...</span>
      </div>
      <details class="ai-settings">
        <summary>ضبط توقيت الترجمة</summary>
        <div class="subtitle-controls">
          <button id="sub-earlier" class="secondary-btn">تقديم الترجمة</button>
          <span id="sub-offset"></span>
          <button id="sub-later" class="secondary-btn">تأخير الترجمة</button>
        </div>
      </details>
      <div id="request-box" class="subtitle-controls hidden">
        <button id="request-btn" class="secondary-btn">طلب ترجمة</button>
        <span id="request-status"></span>
      </div>
      <details class="ai-settings" id="ai-panel">
        <summary>الترجمة الآلية (Gemini)</summary>
        <div class="subtitle-controls">
          <input id="api-key" type="password" autocomplete="off" placeholder="${getApiKey() ? 'المفتاح محفوظ ✓' : 'الصق مفتاح Gemini API'}">
          <button id="api-key-save" class="secondary-btn">حفظ</button>
          <button id="translate-now" class="secondary-btn" disabled>ترجم الآن</button>
          <span>يُحفظ المفتاح على هاتفك فقط. ترسل نصوص الترجمة إلى Google.</span>
          <input id="server-url" type="url" dir="ltr" value="${escapeHtml(getServerUrl())}" aria-label="عنوان خادم الترجمة">
          <button id="server-save" class="secondary-btn">حفظ عنوان الخادم</button>
        </div>
      </details>
      <div id="source-controls" class="subtitle-controls">
        <select id="source-select">${url ? '<option value="">رابط المكتبة</option>' : '<option value="">اختيار تلقائي</option>'}</select>
        <select id="quality-select" aria-label="الجودة" disabled><option value="-1">الجودة: ثابتة</option></select>
      </div>
      <button id="discover-retry" class="secondary-btn hidden">إعادة البحث عن السيرفرات والترجمة</button>
      <ul id="provider-status" class="provider-status"></ul>
    </div>
    </section>`;
  const video = $('#video');
  const stage = video.parentElement;
  const nativeMedia3 = Capacitor.isNativePlatform() && Capacitor.isPluginAvailable('Media3Player') ? registerPlugin('Media3Player') : null;
  let nativeSubtitleTrack = null;
  let nativePlaybackHeaders = {};
  // يفتح المصدر الحالي في Media3. يعيد 'closed' أو 'ass' (تبقى على المشغّل القديم) أو 'error' أو 'stale'.
  async function openNative(seconds = video.currentTime || 0) {
    if (!nativeMedia3 || (!currentUrl && !currentCandidate?.url)) return 'stale';
    const generation = candidateGeneration;
    const stale = () => !alive() || generation !== candidateGeneration;
    const resumeAt = Math.max(0, Math.round(seconds * 1000));
    let subtitleText = '';
    let subtitleFormat = '';
    try {
      if (nativeSubtitleTrack && enabled.checked) {
        subtitleText = await fetchSubtitle(nativeSubtitleTrack);
        subtitleFormat = detectFormat(subtitleText, nativeSubtitleTrack.format);
        if (subtitleFormat === 'ass') {
          $('.player-wrap')?.classList.remove('native-media3');
          toast('ترجمة ASS تستمر عبر مشغّل الترجمة المتوافق');
          return 'ass';
        }
        subtitleText = shiftVtt(toVtt(subtitleText), offset);
        subtitleFormat = 'vtt';
      }
      // استخدم رابط المصدر المختار مباشرة، لا عنوان الوسيط المحلي الخاص بالمشغّل القديم.
      let nativeUrl = currentCandidate?.url || currentUrl || '';
      if (currentCandidate && isCloudServer(currentCandidate)) {
        const server = String(currentCandidate.server || '').toUpperCase();
        const original = currentCandidate.originalUrl || currentCandidate.url;
        if (server === 'MF' || server === 'MF2') {
          // Reuse a direct MediaFire URL already resolved for this candidate by the
          // ordinary player. Avoid resolving the same page again through a second client.
          const alreadyDirect = (() => {
            try {
              const parsed = new URL(nativeUrl);
              return /^download\\d*\\.mediafire\\.com$/i.test(parsed.hostname) &&
                parsed.protocol === 'https:' && parsed.pathname.length > 1;
            } catch { return false; }
          })();
          // AH Player resolves the original MediaFire page itself. Keep the original
          // page URL here so its cookie-aware resolver can follow the provider flow.
          if (!alreadyDirect) nativeUrl = original;
        } else if (server === 'PD') {
          nativeUrl = pixeldrainDirect(original) || original;
        } else if (server === 'GOFILE') {
          // GoFile API may be unreachable from some mobile networks. Resolve it
          // server-side through our Worker, then hand Media3 the fresh direct URL.
          const workerUrl = String(import.meta.env?.VITE_CACHE_WORKER_URL || '').replace(/\/+$/, '');
          if (!workerUrl) throw new Error('عنوان خادم حل GoFile غير مضبوط');
          const controller = new AbortController();
          const resolveTimer = setTimeout(() => controller.abort(), 25000);
          const resolveBody = {
            animeId: Number(anilistId),
            episode: Number(number),
            serverType: 'GOFILE',
            quality: currentCandidate.quality || '',
            originalUrl: original
          };
          const sendResolve = async () => {
            const result = await fetch(workerUrl + '/v1/episode-servers/resolve', {
              method: 'POST',
              headers: await shieldHeaders({ 'Content-Type': 'application/json' }),
              signal: controller.signal,
              body: JSON.stringify(resolveBody)
            });
            return { response: result, payload: await result.json().catch(() => ({})) };
          };
          let response;
          let payload;
          try {
            ({ response, payload } = await sendResolve());
            // The server list can arrive before its D1 row is visible (or a
            // previous cache write can fail). Force one source refresh, verify
            // this exact GoFile entry, then retry the same resolve request once.
            if (response.status === 404 && /كاش الحلقة/.test(String(payload.error || payload.message || ''))) {
              const titles = [...new Set([a.title, a.titleJa, ...(Array.isArray(a.names) ? a.names : [])]
                .map(value => String(value || '').trim()).filter(Boolean))].slice(0, 8);
              const refreshUrl = new URL(await addShieldIdentityToUrl(workerUrl + '/v1/episode-servers/' + encodeURIComponent(anilistId) + '/' + encodeURIComponent(number)));
              refreshUrl.searchParams.set('refresh', '1');
              refreshUrl.searchParams.set('titles', JSON.stringify(titles));
              const refreshedResponse = await fetch(refreshUrl.href, { signal: controller.signal });
              const refreshed = await refreshedResponse.json().catch(() => ({}));
              if (!refreshedResponse.ok || refreshed.sourceUnavailable || refreshed.code === 'D1_FAILED') {
                throw new Error(refreshed.error || 'فشل تحديث كاش الحلقة في الخادم (D1)');
              }
              const cachedEntry = (refreshed.items || []).some(item =>
                String(item.serverType || '').toUpperCase() === 'GOFILE' &&
                String(item.quality || '') === String(resolveBody.quality) &&
                String(item.originalUrl || '') === original
              );
              if (!cachedEntry) throw new Error('لم يعد رابط GoFile موجوداً في بيانات الحلقة بعد تحديث الكاش');
              ({ response, payload } = await sendResolve());
            }
          } catch (error) {
            if (error?.name === 'AbortError') throw new Error('انتهت مهلة اتصال GoFile بالخادم (25 ثانية). أعد المحاولة بعد التحقق من الاتصال.');
            throw new Error('تعذر الاتصال بخادم GoFile: ' + (error?.message || 'خطأ شبكة'));
          } finally {
            clearTimeout(resolveTimer);
          }
          if (!response.ok || !payload.resolvedUrl) {
            throw new Error(payload.error || payload.message || 'تعذر حل رابط GoFile عبر الخادم');
          }
          nativeUrl = payload.resolvedUrl;
          nativePlaybackHeaders = payload.headers || {};
        } else if (server === 'MEGA' || server === 'STREAMWISH' || server === 'VIDHIDE') {
          // These providers are page/redirect links, not necessarily playable media URLs.
          // Resolve them with the same tested Anime4up player extractors before handing
          // them to Media3; PD and MF already have their own dedicated paths above.
          const resolved = await anime4upSource.resolveServer(original, {
            label: server === 'MEGA' ? 'MegaMax' : server === 'STREAMWISH' ? 'StreamWish' : 'VidHide',
            referer: currentCandidate?.referer || ''
          });
          const links = Array.isArray(resolved?.links) ? resolved.links.filter(link => /^https:\/\//i.test(String(link.url || ''))) : [];
          if (!links.length) {
            const detail = Array.isArray(resolved?.notes) ? resolved.notes.filter(Boolean).join(' ') : '';
            throw new Error(detail || 'تعذر استخراج رابط تشغيل مباشر من ' + server);
          }
          const wantedQuality = Number.parseInt(String(currentCandidate?.quality || '').match(/\d{3,4}/)?.[0] || '', 10);
          const ranked = links.slice().sort((a, b) => {
            const qa = Number.parseInt(String(a.quality || '').match(/\d{3,4}/)?.[0] || '0', 10);
            const qb = Number.parseInt(String(b.quality || '').match(/\d{3,4}/)?.[0] || '0', 10);
            if (wantedQuality) return Math.abs(qa - wantedQuality) - Math.abs(qb - wantedQuality);
            return qb - qa;
          });
          nativeUrl = ranked[0].url;
          nativePlaybackHeaders = ranked[0].headers || {};
        }
      }
      if (!nativeUrl) throw new Error('لم يتم العثور على رابط صالح للمشغّل الجديد');
      if (stale()) return 'stale';

      // Launch the standalone AH Player. Headers and subtitle data are sent as
      // Android intent extras, not packed into a fragile/oversized deep-link URL.
      if (currentCandidate && isCloudServer(currentCandidate) && typeof nativeMedia3.launchAhPlayer === 'function') {
        const launchHeaders = String(currentCandidate?.server || '').toUpperCase() === 'GOFILE' && Object.keys(nativePlaybackHeaders || {}).length
          ? nativePlaybackHeaders
          : Object.keys(currentCandidate?.headers || {}).length
            ? currentCandidate.headers
            : (currentCandidate?.referer ? { Referer: currentCandidate.referer } : nativePlaybackHeaders);
        video.pause();
        if (state.hls) { state.hls.destroy(); state.hls = null; }
        video.removeAttribute('src');
        video.load();
        await nativeMedia3.launchAhPlayer({
          url: nativeUrl,
          title: a.title || 'AnimeHub',
          headers: launchHeaders || {},
          subtitleText,
          subtitleFormat,
          subtitleLanguage: 'ar',
          position: resumeAt,
          progressKey: String(a.id) + ':' + String(number),
          watchtime: getWatchtimeCredentials()
        });
        return 'closed';
      }

      video.pause();
      if (state.hls) { state.hls.destroy(); state.hls = null; }
      video.removeAttribute('src');
      video.load();
      const readNativeBounds = () => {
        const rect = stage.getBoundingClientRect();
        return {
          x: Math.round(rect.left), y: Math.round(rect.top),
          width: Math.max(1, Math.round(rect.width)), height: Math.max(1, Math.round(rect.height))
        };
      };
      let nativeBounds = readNativeBounds();
      // The modal is part of the document scroll now. The native PlayerView is
      // attached to the WebView at this content coordinate and scrolls with it.
      // Only recalculate its size after viewport changes; never chase scroll events.
      let resizeFrame = 0;
      const syncNativeSize = () => {
        if (resizeFrame) return;
        resizeFrame = requestAnimationFrame(() => {
          resizeFrame = 0;
          const next = readNativeBounds();
          if (next.width === nativeBounds.width && next.height === nativeBounds.height) return;
          nativeBounds = next;
          nativeMedia3.updateBounds({ bounds: next }).catch(() => {});
        });
      };
      window.addEventListener('resize', syncNativeSize, { passive: true });
      window.visualViewport?.addEventListener('resize', syncNativeSize, { passive: true });
      try {
        const nativeResult = await nativeMedia3.play({
          url: nativeUrl,
          headers: Object.keys(currentCandidate?.headers || {}).length ? currentCandidate.headers : (currentCandidate?.referer ? { Referer: currentCandidate.referer } : nativePlaybackHeaders),
          subtitleText,
          subtitleFormat,
          position: resumeAt,
          title: a.title || 'AnimeHub',
          bounds: nativeBounds
        });
        if (nativeResult?.position > 0) {
          saveProgress(a.id, number, nativeResult.position / 1000, (nativeResult.duration || 0) / 1000);
        }
      } finally {
        if (resizeFrame) cancelAnimationFrame(resizeFrame);
        window.removeEventListener('resize', syncNativeSize);
        window.visualViewport?.removeEventListener('resize', syncNativeSize);
      }
      return 'closed';
    } catch (error) {
      if (stale()) return 'stale';
      const message = 'تعذر فتح مشغل Media3: ' + (error?.message || 'خطأ غير معروف');
      toast(message);
      // لا يوجد تشغيل قديم خلفه: نُبقي السبب ظاهراً مع صفحة المزود الرسمية.
      if (currentCandidate && isCloudServer(currentCandidate)) {
        errorBox.querySelector('span').textContent = message;
        offerOfficialPage(currentCandidate);
        errorBox.classList.remove('hidden');
      }
      return 'error';
    }
  }
  const numbers = state.numbers || [];
  $('.episode-heading')?.classList.add('hidden');
  $('.episode-list')?.classList.add('hidden');
  const seek = seconds => { video.currentTime = Math.max(0, Math.min(video.duration || Infinity, video.currentTime + seconds)); };
  $('#seek-back').onclick = () => seek(-10);
  $('#seek-forward').onclick = () => seek(10);
  $('#skip-intro').onclick = () => seek(85);
  const speed = $('#speed-select');
  speed.onchange = () => { video.playbackRate = video.defaultPlaybackRate = Number(speed.value); };
  const at = numbers.indexOf(String(number));
  for (const [id, step] of [['#prev-episode', -1], ['#next-episode', 1]]) {
    const target = at < 0 ? undefined : numbers[at + step];
    $(id).disabled = target === undefined;
    $(id).onclick = () => playEpisode(a, target);
  }
  const resume = episodeState(a.id, number)?.time || 0;
  saveProgress(a.id, number, resume);
  document.querySelectorAll('.episode-btn').forEach(btn => btn.classList.toggle('last', btn.dataset.episode === String(number)));
  video.addEventListener('loadedmetadata', () => { if (resume > 10 && video.currentTime < 1) video.currentTime = resume; }, { once: true });
  clearInterval(state.watchTimer);
  let watchLastWall = Date.now();
  state.watchTimer = setInterval(() => {
    const now = Date.now(), elapsed = Math.round((now - watchLastWall) / 1000);
    watchLastWall = now;
    if (!getCurrentUser() || video !== $('#video') || video.paused || video.seeking || video.readyState < 2) return;
    // Count only real playback time; discard long gaps caused by buffering/backgrounding.
    if (elapsed >= 1 && elapsed <= 12) addWatchSeconds(elapsed);
  }, 10000);
  let savedAt = 0, completionSynced = Boolean(episodeState(a.id, number)?.done);
  const remember = () => {
    if (video.currentTime > 0) {
      saveProgress(a.id, number, video.currentTime, video.duration || 0);
      if (!completionSynced && episodeState(a.id, number)?.done) { completionSynced=true; markEpisodeCompleted(a.id,number).catch(()=>{}); }
    }
  };
  video.addEventListener('timeupdate', () => { if (Date.now() - savedAt > 5000) { savedAt = Date.now(); remember(); } });
  video.addEventListener('pause', remember);
  video.addEventListener('ended', () => { remember(); if ($('#video') === video && at >= 0 && numbers[at + 1] !== undefined) playEpisode(a, numbers[at + 1]); });
  state.remember = remember;
  $('#player-area').scrollIntoView({ block: 'start' });
  const select = $('#subtitle-select');
  const sourceSelect = $('#source-select');
  const enabled = $('#subtitle-enabled');
  const status = $('#subtitle-status');
  const errorBox = $('#video-error');
  const retry = $('#discover-retry');
  const session = createSubtitleSession(video);
  state.subtitleSession = session;
  state.stopPlayer = () => clearTimeout(watchdog);
  const tracks = [];
  const streams = [];
  let witanimeDiscovered = [];
  let currentUrl = url;
  let currentCandidateUrl = '';
  let candidateGeneration = 0;
  let anilistId = 0;
  const failedSources = new Set();
  const preferenceKey = 'animehub:source:' + a.id;
  let preferred = '';
  try { preferred = localStorage.getItem(preferenceKey) || ''; } catch {}
  let watchdog = 0;
  let userPicked = false;
  let arabicLoaded = false;
  let arabicAttempt = null;
  let subdlMessage = '';
  let embedded = false;
  let notifyArabic = () => {};
  let searched = false;

  const alive = () => $('#video') === video;
  const cacheKey = `${a.id}:${number}`;
  const translateButton = $('#translate-now');
  let translating = false;

  function addTrack(track, label) {
    const index = tracks.push(track) - 1;
    select.add(new Option(label, String(index)));
    select.disabled = false;
    return index;
  }

  async function translate() {
    const sources = rankSources(tracks);
    if (translating || !sources.length) return;
    if (!getApiKey()) {
      status.textContent = (subdlMessage ? 'SubDL: ' + subdlMessage + '. ' : '') + 'لا توجد ترجمة عربية. اطلبها، أو أضف مفتاح Gemini لترجمتها آلياً.';
      $('#ai-panel').open = true;
      return;
    }
    translating = true;
    translateButton.disabled = true;
    const signal = state.discovery.signal;
    try {
      status.textContent = 'جارٍ تنزيل الترجمة للترجمة الآلية...';
      const source = await findUsable(sources, fetchSubtitle);
      if (signal.aborted) return;
      if (!source.track) throw new Error('تعذر استخراج ترجمة صالحة: ' + source.failures.join(' | '));
      const partKey = cacheKey + ':part';
      const result = await translateSubtitle(source.content, {
        partial: await readSubtitle(partKey) || {},
        onBatch: done => saveSubtitle(partKey, done).catch(() => {}),
        apiKey: getApiKey(), title: a.title, signal,
        onProgress: percent => { if (alive()) status.textContent = `جارٍ الترجمة إلى العربية... ${percent}%`; }
      });
      const track = { ...result, label: 'العربية (ترجمة آلية)', language: 'ar', provider: source.track.provider, machine: true };
      let saved = true;
      await saveSubtitle(cacheKey, track).catch(() => { saved = false; });
      if (!alive() || signal.aborted) return;
      userPicked = true;
      select.value = String(addTrack(track, '★ ' + track.label));
      await useTrack(track);
      toast(saved ? 'تم حفظ الترجمة على الهاتف' : 'تعذر حفظ الترجمة على الهاتف');
    } catch (error) {
      if (alive() && !signal.aborted) status.textContent = error.message || 'فشلت الترجمة الآلية';
    } finally {
      translating = false;
      translateButton.disabled = false;
    }
  }
  translateButton.addEventListener('click', translate);
  $('#api-key-save').addEventListener('click', () => {
    const input = $('#api-key');
    setApiKey(input.value.trim());
    input.placeholder = getApiKey() ? 'المفتاح محفوظ ✓' : 'الصق مفتاح Gemini API';
    input.value = '';
    toast(getApiKey() ? 'تم حفظ المفتاح' : 'تم مسح المفتاح');
    if (getApiKey() && !tracks.some(isArabicTrack)) translate();
  });

  const candidates = () => [
    ...(url ? [{ key: 'library', url, referer: DEFAULT_REFERER, provider: 'library', type: url.includes('.m3u8') ? 'hls' : 'mp4' }] : []),
    ...streams.map(x => ({ key: x.server ? `animehub:${x.server}:${x.quality || ''}` : x.provider, url: x.url, originalUrl: x.originalUrl || x.url, quality: x.quality || '', referer: x.referer || DEFAULT_REFERERS[x.provider] || '', provider: x.provider, server: x.server, type: x.type, headers: x.headers }))
  ];

  // لا تُشغّل السيرفرات الخارجية تلقائياً؛ اختيارها من مجموعتها هو ما يفتح AZ Player.
  const autoCandidates = () => nativeMedia3 ? candidates().filter(c => !isCloudServer(c)) : candidates();
  const cloudChosen = () => Boolean(nativeMedia3 && currentCandidate && isCloudServer(currentCandidate));

  // اعرض السيرفرات بنفس أولوية التشغيل، مع إبقاء قيمة الخيار مرتبطة بالرابط لا بترتيب وصول الشبكة.
  function renderSourceOptions() {
    const selectedUrl = currentCandidateUrl || (sourceSelect.value === '' ? '' : streams[Number(sourceSelect.value)]?.url || '');
    const ranked = rankCandidates(streams.map((stream, originalIndex) => ({
      ...stream, key: stream.provider, originalIndex
    })), preferred);
    const ordered = ranked.map(candidate => streams[candidate.originalIndex]);
    streams.splice(0, streams.length, ...ordered);
    sourceSelect.length = 1;
    sourceSelect.options[0].value = '';
    sourceSelect.options[0].textContent = 'اختر سيرفراً للتشغيل';
    if (url) sourceSelect.add(new Option('رابط المكتبة', 'library'));
    streams.forEach((stream, index) => {
      sourceSelect.add(new Option(`${stream.server || stream.provider}${stream.quality ? ' · ' + stream.quality : ''}`, String(index)));
    });
    const selectedIndex = streams.findIndex(stream => stream.url === selectedUrl);
    sourceSelect.value = selectedUrl === url && url ? 'library' : (selectedIndex >= 0 ? String(selectedIndex) : '');
    renderServerSections();
  }

  // طلب صفحة MediaFire من الجهاز نفسه (احتياط إن تعذر الحل من Cloudflare).
  async function requestMediaFirePage(pageUrl, { timeoutMs }) {
    if (Capacitor.isNativePlatform()) {
      // نعرّف التطبيق بهوية WebView الحقيقية ونطلب HTML، كما يفعل المشروع التجريبي.
      const response = await CapacitorHttp.get({ url: pageUrl, headers: { Accept: 'text/html,application/xhtml+xml', 'User-Agent': navigator.userAgent }, responseType: 'text', disableRedirects: true, connectTimeout: timeoutMs, readTimeout: timeoutMs });
      // Keep the redirect response visible to mediafire-resolver; it validates each Location
      // and follows only MediaFire's own page hosts or its trusted download hosts.
      const headers = Object.fromEntries(Object.entries(response.headers || {}).map(([name, value]) => [name.toLowerCase(), value]));
      return { status: response.status, data: response.data, url: response.url || pageUrl, headers };
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetch(pageUrl, { redirect: 'follow', signal: controller.signal });
      return { status: response.status, data: await response.text(), url: response.url || pageUrl, headers: response.headers };
    } finally { clearTimeout(timer); }
  }

  // السيرفرات الخارجية المدعومة القادمة من الكاش السحابي فقط (provider = animehub). بقية مصادر Anivexa لا تمر من هنا.
  const CLOUD_SERVER_TYPES = ['PD', 'MF', 'MF2', 'GOFILE', 'STREAMWISH', 'VIDHIDE', 'MEGA', 'VOE', 'ANIME4UP', 'WITANIME_YONAPLAY', 'WITANIME_GOOGLE', 'WITANIME_HGCLOUD', 'WITANIME_4SHARED'];
  const CLOUD_SERVER_LABELS = { PD: 'PD', MF: 'MF', MF2: 'MF2', GOFILE: 'GoFile', STREAMWISH: 'StreamWish', VIDHIDE: 'VidHide', MEGA: 'MegaMax', VOE: 'Voe.sx', ANIME4UP: 'مصادر أخرى', WITANIME_YONAPLAY: 'YonaPlay', WITANIME_GOOGLE: 'Google', WITANIME_HGCLOUD: 'HGCloud', WITANIME_4SHARED: '4Shared' };
  const isCloudServer = candidate => candidate.provider === 'animehub' && CLOUD_SERVER_TYPES.includes(String(candidate.server || '').toUpperCase());
  function renderServerSections() {
    const cloudBox = $('#cloud-server-list');
    const anivexaBox = $('#anivexa-server-list');
    if (!cloudBox || !anivexaBox) return;
    const all = candidates();
    const cloud = all.filter(isCloudServer);
    const anivexa = all.filter(candidate => !isCloudServer(candidate));
    const makeButton = (candidate, label, cloudServer) => {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'server-choice' + (currentCandidateUrl === candidate.url ? ' active' : '');
      button.textContent = label;
      button.addEventListener('click', () => {
        failedSources.clear();
        if (cloudServer) selectCloudServer(candidate);
        else {
          preferred = candidate.key === 'library' ? 'library' : (candidate.server ? `animehub:${candidate.server}:${candidate.quality || ''}` : candidate.provider);
          try { localStorage.setItem(preferenceKey, preferred); } catch {}
          playCandidate(candidate, episodeState(a.id, number)?.time || 0);
        }
      });
      return button;
    };
    cloudBox.replaceChildren();
    if (!cloud.length) cloudBox.innerHTML = '<p class="server-empty">لم يتم العثور على سيرفرات خارجية مدعومة لهذه الحلقة.</p>';
    else {
      for (const server of CLOUD_SERVER_TYPES) {
        const entries = cloud.filter(candidate => String(candidate.server || '').toUpperCase() === server);
        if (!entries.length) continue;
        const group = document.createElement('div');
        group.className = 'server-provider-group';
        const heading = document.createElement('h4');
        heading.className = 'server-provider-title';
        heading.textContent = CLOUD_SERVER_LABELS[server] || server;
        const qualities = document.createElement('div');
        qualities.className = 'server-quality-list';
        entries.forEach((candidate, index) => {
          const row = document.createElement('div');
          row.className = 'server-choice-row';
          row.append(makeButton(candidate, candidate.quality || ('جودة ' + (index + 1)), true));
          const download = document.createElement('button');
          download.type = 'button';
          download.className = 'server-download';
          download.textContent = 'تحميل';
          download.setAttribute('aria-label', 'فتح موقع تحميل ' + server + ' ' + (candidate.quality || ''));
          download.addEventListener('click', event => {
            event.stopPropagation();
            const target = String(candidate.originalUrl || candidate.url || '').trim();
            if (!target) { toast('رابط التحميل غير متوفر'); return; }
            window.open(target, '_system');
          });
          row.append(download);
          qualities.append(row);
        });
        group.append(heading, qualities);
        cloudBox.append(group);
      }
    }
    const resolvedKeys = new Set(cloud.map(candidate => String(candidate.server || '').toUpperCase() + '|' + String(parseInt(candidate.quality, 10) || '')));
    const pending = witanimeDiscovered.filter(item => { const code = String(item.serverCode || '').toUpperCase(); const normalized = code === 'WITANIME_MEGA' ? 'MEGA' : code; return !normalized || !resolvedKeys.has(normalized + '|' + String(item.quality || '')); });
    for (const item of pending) {
      const group = document.createElement('div');
      group.className = 'server-provider-group';
      const heading = document.createElement('h4');
      heading.className = 'server-provider-title';
      heading.textContent = String(item.label || 'سيرفر Witanime');
      const qualities = document.createElement('div');
      qualities.className = 'server-quality-list';
      const row = document.createElement('div');
      row.className = 'server-choice-row';
      const unavailable = document.createElement('button');
      unavailable.type = 'button';
      unavailable.className = 'server-choice';
      unavailable.disabled = true;
      unavailable.textContent = (item.quality ? item.quality + 'p' : 'متاح في الصفحة') + ' · لم يُحل الرابط بعد';
      row.append(unavailable);
      qualities.append(row);
      group.append(heading, qualities);
      cloudBox.append(group);
    }
    anivexaBox.replaceChildren();
    if (!anivexa.length) anivexaBox.innerHTML = '<p class="server-empty">جارٍ البحث عن سيرفرات المشاهدة...</p>';
    else anivexa.forEach(candidate => anivexaBox.append(makeButton(candidate,
      candidate.key === 'library' ? 'رابط المكتبة' : (candidate.server || candidate.provider || 'Anivexa'), false)));
  }
  const pixeldrainDirect = value => {
    try {
      const u = new URL(value);
      const id = u.pathname.match(/^\/(?:u|api\/file)\/([A-Za-z0-9_-]+)\/?$/)?.[1];
      return id && /(^|\.)pixeldrain\.(com|net|dev)$/i.test(u.hostname) ? `${u.origin}/api/file/${id}` : '';
    } catch { return ''; }
  };
  // مؤقتاً: التبديل التلقائي لسيرفرات PD/MF/MF2 متوقف حتى يُعرف سبب قطع الفيديو.
  // لإعادته دون بناء جديد: localStorage.setItem('animehub:auto-failover', '1')
  const autoFailover = () => { try { return localStorage.getItem('animehub:auto-failover') === '1'; } catch { return false; } };
  const holdCloud = () => Boolean(currentCandidate && isCloudServer(currentCandidate) && !autoFailover());
  const deviceTried = new Set(); // "رابط|وضع" لكل محاولة تشغيل جرّبت لهذا السيرفر
  const attemptNotes = [];
  let currentCandidate = null;
  let currentMode = '';

  // يقرأ أول 64 بايت من بث الوسيط ليعرف نوع الحاوية الفعلي: خطأ <video> لا يخبرنا بذلك.
  async function describeStream(href) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 10000);
    try {
      const response = await fetch(href, { headers: { Range: 'bytes=0-63' }, signal: controller.signal });
      const type = response.headers.get('Content-Type') || '?';
      if (!response.ok && response.status !== 206) {
        const data = await response.json().catch(() => ({}));
        return `HTTP ${response.status}${data.stage ? ' · ' + data.stage : ''}${data.error ? ': ' + data.error : ''}`;
      }
      const total = (response.headers.get('Content-Range') || '').split('/')[1] || response.headers.get('Content-Length') || '?';
      const bytes = new Uint8Array(await response.arrayBuffer());
      const ascii = String.fromCharCode(...bytes.slice(0, 64)).replace(/[^\x20-\x7e]/g, '.');
      let container = 'غير معروفة';
      if (ascii.slice(4, 8) === 'ftyp') container = 'MP4 (' + ascii.slice(8, 12) + ')';
      else if (bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3) container = ascii.includes('webm') ? 'WebM' : 'MKV';
      else if (ascii.trimStart().startsWith('<')) container = 'صفحة HTML وليست فيديو';
      return `HTTP ${response.status} · ${type} · الحجم ${total} · ${response.headers.get('Accept-Ranges') === 'bytes' ? 'يدعم Range' : 'بلا Range'} · الحاوية: ${container}`;
    } catch (error) { return error.name === 'AbortError' ? 'انتهت مهلة التشخيص' : 'تعذر قراءة البث: ' + error.message; }
    finally { clearTimeout(timer); controller.abort(); }
  }

  // MediaFire وPixeldrain يبدآن من الجهاز مثل التطبيق التجريبي؛ إذا فشل الطلب ينتقل failover إلى Worker.
  // هذا يتجنب Hotlink الناتج عن طلب PD من Cloudflare عندما يقبل المصدر طلب الهاتف.
  const firstMode = candidate => 'device';
  async function playCandidate(candidate, resumeAt = 0, mode = '') {
    const generation = ++candidateGeneration;
    if (!mode) {
      mode = isCloudServer(candidate) ? firstMode(candidate) : 'worker';
      attemptNotes.length = 0;
    }
    if (isCloudServer(candidate)) deviceTried.add(candidate.url + '|' + mode);
    const index = streams.findIndex(x => x.url === candidate.url);
    sourceSelect.value = candidate.key === 'library' ? 'library' : (index < 0 ? '' : String(index));
    currentCandidateUrl = candidate.url;
    currentCandidate = candidate;
    currentUrl = candidate.url;
    currentMode = mode;
    const serverType = String(candidate.server || '').toUpperCase();
    if (isCloudServer(candidate)) {
      if (serverType === 'MEGA' && (!nativeMedia3 || typeof nativeMedia3.launchAhPlayer !== 'function')) {
        fail('تشغيل Mega يتطلب تثبيت AZ Player وتفعيل إضافة Media3.');
        return;
      }
      // Supported cloud servers are handed off to the standalone AZ Player.
      // Keep the existing in-app resolver path only as a compatibility fallback.
      if (nativeMedia3 && typeof nativeMedia3.launchAhPlayer === 'function') {
        await openNative(resumeAt);
        return;
      }
      try {
        if (mode === 'device') {
          // احتياط: PD رابط الملف المباشر، وMF/MF2 يحلها معالج MediaFire على الجهاز.
          const direct = serverType === 'PD' ? pixeldrainDirect(candidate.originalUrl || candidate.url)
            : (serverType === 'MF' || serverType === 'MF2')
              ? await resolveMediaFireUrl(candidate.originalUrl || candidate.url, { request: requestMediaFirePage })
              : '';
          if (!direct) throw new Error('رابط غير صالح');
          if (/\.(zip|rar|7z)$/i.test(new URL(direct).pathname)) throw new Error('الملف أرشيف مضغوط وليس فيديو');
          if (!alive() || generation !== candidateGeneration) return;
          playSource(direct, resumeAt, '');
          return;
        }
        const workerUrl = String(import.meta.env?.VITE_CACHE_WORKER_URL || '').replace(/\/+$/, '');
        if (!workerUrl) throw new Error('عنوان Cloudflare Worker غير مضبوط في إعدادات بناء التطبيق');
        const playback = new URL(await addShieldIdentityToUrl(workerUrl + '/v1/episode-servers/stream'));
        playback.searchParams.set('animeId', String(anilistId));
        playback.searchParams.set('episode', String(Number(number)));
        playback.searchParams.set('serverType', serverType);
        playback.searchParams.set('quality', candidate.quality || '');
        if (!alive() || generation !== candidateGeneration) return;
        playSource(playback.href, resumeAt, '');
      } catch (error) {
        if (!alive() || generation !== candidateGeneration) return;
        fail('تعذر تجهيز سيرفر ' + serverType + ': ' + (error.message || 'خطأ غير معروف'));
      }
      return;
    }
    // Anivexa يعود إلى مشغّل الفيديو القديم داخل الصفحة؛ Media3 مخصص فقط لـ AH Player الخارجي.
    // روابط المصادر المستقلة تحمل ترويساتها من الـResolver ولا تُختزل إلى Referer.
    const delivery = candidate.headers && Object.keys(candidate.headers).length ? { headers: candidate.headers, strict: true } : candidate.referer;
    if (alive() && generation === candidateGeneration) playSource(candidate.url, resumeAt, delivery);
  }

  // الطريق المسموح حين يرفض المزود التشغيل الخارجي: صفحته الرسمية في متصفح الهاتف.
  function offerOfficialPage(candidate) {
    errorBox.querySelector('.official-page')?.remove();
    let page = '';
    try {
      const u = new URL(candidate.originalUrl || candidate.url);
      if (u.protocol !== 'https:') return;
      if (/(^|\.)pixeldrain\.(com|net|dev)$/i.test(u.hostname)) {
        const id = u.pathname.match(/^\/(?:u|api\/file)\/([A-Za-z0-9_-]+)/)?.[1];
        if (id) page = 'https://pixeldrain.com/u/' + id;
      } else if (/^(www\.|m\.)?mediafire\.com$/i.test(u.hostname)) page = u.href;
    } catch { return; }
    if (!page) return;
    const link = document.createElement('a');
    link.className = 'official-page';
    link.href = page;
    link.target = '_blank';
    link.rel = 'noreferrer';
    link.textContent = 'فتح صفحة ' + candidate.server + ' الرسمية';
    errorBox.append(link);
  }

  let failedGeneration = -1;
  async function fail(message) {
    clearTimeout(watchdog);
    if (!alive()) return;
    // حدث واحد يكفي لكل محاولة تشغيل: أخطاء متأخرة أو مكررة لا تبدّل السيرفر والمحاولة التالية تعمل.
    if (failedGeneration === candidateGeneration) return;
    failedGeneration = candidateGeneration;
    const failing = currentCandidate;
    if (failing && isCloudServer(failing)) {
      const generation = candidateGeneration;
      const mode = currentMode;
      const shown = currentUrl;
      // سبب الفشل الفعلي: من استجابة الوسيط نفسها إن كان البث عبره.
      let note = mode === 'worker' ? 'Cloudflare: ' + message : 'الجهاز: ' + message;
      if (mode === 'worker' && shown.includes('/v1/episode-servers/stream')) {
        note = 'Cloudflare: ' + await describeStream(shown);
        if (!alive() || generation !== candidateGeneration) return;
      }
      attemptNotes.push(note);
      // نفس السيرفر بالطريقة الأخرى (الجهاز ↔ Cloudflare) قبل أي حديث عن سيرفر غيره.
      const alternate = mode === 'worker' ? 'device' : 'worker';
      if (!deviceTried.has(failing.url + '|' + alternate)) {
        toast(`تعذر ${failing.server} ${mode === 'worker' ? 'عبر Cloudflare' : 'من الجهاز'}، نجرب الطريقة الأخرى`);
        playCandidate(failing, video.currentTime, alternate);
        return;
      }
      message = `${message}\n[${attemptNotes.join(' | ')}]`;
      // مؤقتاً: لا ننتقل إلى سيرفر آخر تلقائياً.
      if (holdCloud()) {
        errorBox.querySelector('span').textContent = message;
        offerOfficialPage(failing);
        errorBox.classList.remove('hidden');
        return;
      }
    }
    if (currentUrl) failedSources.add(currentUrl);
    if (currentCandidateUrl) failedSources.add(currentCandidateUrl);
    const next = nextCandidate(autoCandidates(), failedSources, preferred);
    if (next) {
      toast('المصدر لا يعمل، ننتقل إلى ' + (next.key === 'library' ? 'رابط المكتبة' : next.provider));
      playCandidate(next, video.currentTime);
      return;
    }
    currentUrl = '';
    if (!searched) { discover(true); return; }
    errorBox.querySelector('span').textContent = message;
    errorBox.classList.remove('hidden');
  }

  let currentReferer = DEFAULT_REFERER;

  // الجودات المتاحة في البث. نحفظ الارتفاع المختار ونطبقه على أقرب جودة في كل حلقة.
  const qualitySelect = $('#quality-select');
  function showQualities(levels) {
    qualitySelect.length = 1;
    const usable = levels.map((level, index) => ({ index, height: level.height || 0, bitrate: level.bitrate || 0 })).sort((x, y) => y.height - x.height || y.bitrate - x.bitrate);
    qualitySelect.disabled = usable.length < 2;
    qualitySelect.options[0].textContent = usable.length < 2 ? 'الجودة: ثابتة' : 'الجودة: تلقائي';
    if (usable.length < 2) return;
    for (const level of usable) qualitySelect.add(new Option(level.height ? level.height + 'p' : Math.round(level.bitrate / 1000) + ' kbps', String(level.index)));
    let wanted = 0;
    try { wanted = Number(localStorage.getItem('animehub:quality')) || 0; } catch {}
    if (!wanted) return;
    const best = usable.reduce((a, b) => Math.abs(b.height - wanted) < Math.abs(a.height - wanted) ? b : a);
    qualitySelect.value = String(best.index);
    state.hls.nextLevel = best.index;
  }
  qualitySelect.addEventListener('change', () => {
    if (!state.hls) return;
    const index = Number(qualitySelect.value);
    state.hls.nextLevel = index;
    try { localStorage.setItem('animehub:quality', String(index < 0 ? 0 : state.hls.levels[index].height)); } catch {}
  });

  // الوسيط الأصلي الذي يضيف الترويسات لروابط الملفات؛ غير متوفر في المتصفح أو قبل تثبيت الإضافة.
  const headerProxy = Capacitor.isNativePlatform() && Capacitor.isPluginAvailable('HeaderProxy') ? registerPlugin('HeaderProxy') : null;
  let deliveryToken = 0;
  let deliverySession = null;
  let deliveredSrc = ''; // العنوان الذي وُضع فعلاً في <video> (قد يكون عنوان الوسيط المحلي)

  // delivery: نص Referer قديم (أفضل جهد)، أو { headers, strict } قادم من Resolver (إلزامي).
  function playSource(source, resumeAt = 0, referer = currentReferer) {
    currentUrl = source;
    currentReferer = referer;
    const delivery = referer && typeof referer === 'object' && referer.headers
      ? { headers: sanitizeHeaders(referer.headers), strict: referer.strict !== false }
      : { headers: referer ? (typeof referer === 'string' ? { Referer: referer } : sanitizeHeaders(referer)) : {}, strict: false };
    errorBox.classList.add('hidden');
    errorBox.querySelector('.official-page')?.remove();
    if (state.hls) { state.hls.destroy(); state.hls = null; }
    deliverySession?.close();
    deliverySession = null;
    deliveredSrc = '';
    showQualities([]);
    if (resumeAt > 0) video.addEventListener('loadedmetadata', () => { video.currentTime = resumeAt; }, { once: true });
    const startHls = link => {
      // مخزن مسبق أكبر حتى لا يتقطع العرض على الشبكات المتذبذبة.
      const hls = new Hls({ maxBufferLength: 60, ...(Capacitor.isNativePlatform() ? { loader: createNativeLoader(CapacitorHttp, link.headers) } : {}) });
      let networkRetries = 0;
      let mediaRecovered = false;
      hls.on(Hls.Events.ERROR, (_, data) => {
        if (!data.fatal) return;
        if (data.type === Hls.ErrorTypes.NETWORK_ERROR && data.details !== 'manifestLoadError' && networkRetries++ < 2) hls.startLoad();
        else if (data.type === Hls.ErrorTypes.MEDIA_ERROR && !mediaRecovered) { mediaRecovered = true; hls.recoverMediaError(); }
        else fail(`تعذر تشغيل هذا المصدر (${data.details}${data.response?.code ? ' · HTTP ' + data.response.code : ''}). اختر مصدراً آخر.`);
      });
      hls.on(Hls.Events.SUBTITLE_TRACKS_UPDATED, (_, data) => {
        const found = data.subtitleTracks.findIndex(isEmbeddedArabic);
        if (found < 0 || userPicked || !alive()) return;
        embedded = arabicLoaded = true;
        session.dispose();
        hls.subtitleTrack = found;
        hls.subtitleDisplay = enabled.checked;
        select.value = '';
        status.textContent = 'الترجمة: العربية المضمنة في الفيديو';
      });
      hls.on(Hls.Events.MANIFEST_PARSED, () => showQualities(hls.levels));
      hls.loadSource(link.url);
      hls.attachMedia(video);
      state.hls = hls;
    };
    nativePlaybackHeaders = delivery.headers;
    const link = { url: source, kind: source.includes('.m3u8') && Hls.isSupported() ? 'hls' : 'direct', headers: delivery.headers };
    const token = ++deliveryToken;
    // التسليم الفعلي للمشغّل: HLS عبر المحمّل الأصلي، الملفات عبر الوسيط الأصلي إن لزمت ترويسات.
    // إن لم توجد طبقة تمرر الترويسات يفشل التشغيل بسبب صريح بدل طلب بلا ترويسات.
    deliverToPlayer(link, { video, proxy: headerProxy, startHls, strict: delivery.strict }).then(result => {
      if (token !== deliveryToken) { result.close(); return; }
      deliverySession = result;
      deliveredSrc = result.playUrl;
      video.play().catch(() => {});
    }).catch(error => {
      if (token === deliveryToken) fail(error.message || 'تعذر تسليم الرابط للمشغّل');
    });
    video.play().catch(() => {});
    clearTimeout(watchdog);
    const startedAt = Date.now();
    const arm = wait => { watchdog = setTimeout(() => {
      if (!alive() || video.readyState >= 1) return;
      if (holdCloud()) return; // لا نقطع مصدراً بطيئاً بينما التبديل التلقائي متوقف
      // ملفات PD/MF كبيرة: نمهل المصدر ما دام يحمّل بيانات، حتى 90 ثانية.
      const loading = currentCandidate && isCloudServer(currentCandidate) && video.networkState === 2 && Date.now() - startedAt < 90000;
      if (loading) arm(10000); else fail('المصدر لم يستجب. اختر مصدراً آخر.');
    }, wait); };
    arm(25000);
  }

  video.addEventListener('error', () => {
    if (!alive() || state.hls) return;
    // خطأ متأخر من مصدر سبق استبداله لا يخص التشغيل الحالي.
    const attribute = video.getAttribute('src');
    if (attribute && currentUrl && attribute !== currentUrl && attribute !== deliveredSrc) return;
    const detail = String(video.error?.message || '').slice(0, 120);
    fail(`تعذر تشغيل هذا المصدر (video ${video.error?.code || '?'}${detail ? ': ' + detail : ''}). اختر مصدراً آخر.`);
  });
  $('#video-retry').addEventListener('click', () => {
    if (cloudChosen() && !currentUrl) { selectCloudServer(currentCandidate); return; }
    failedSources.clear();
    const next = nextCandidate(autoCandidates(), failedSources, preferred);
    if (next) playCandidate(next, video.currentTime);
  });
  $('#stage-full').addEventListener('click', () => {
    // نكبّر الحاوية لا الفيديو حتى تبقى ترجمة ASS ظاهرة.
    if (document.fullscreenElement) document.exitFullscreen();
    else stage.requestFullscreen?.().catch(() => toast('تعذر ملء الشاشة'));
  });
  $('#stage-rotate').addEventListener('click', () => {
    // خارج ملء الشاشة: ندخله (بالعرض). داخله: نبدّل بين العرض والطول.
    if (document.fullscreenElement) rotate();
    else stage.requestFullscreen?.().catch(() => toast('تعذر ملء الشاشة'));
  });
  enabled.addEventListener('change', () => {
    session.setEnabled(enabled.checked);
    if (embedded && state.hls) state.hls.subtitleDisplay = enabled.checked;
  });

  // ضبط التوقيت يُحفظ لكل حلقة على الهاتف.
  const offsetKey = 'animehub:sub-offset:' + cacheKey;
  let offset = 0;
  try { offset = Number(localStorage.getItem(offsetKey)) || 0; } catch {}
  function applyOffset(value) {
    offset = Math.round(value * 2) / 2;
    session.setOffset(offset);
    $('#sub-offset').textContent = offset ? `${offset > 0 ? 'متأخرة' : 'متقدمة'} ${Math.abs(offset)} ث` : 'التوقيت الأصلي';
    try { localStorage.setItem(offsetKey, String(offset)); } catch {}
  }
  applyOffset(offset);
  $('#sub-earlier').addEventListener('click', () => applyOffset(offset - 0.5));
  $('#sub-later').addEventListener('click', () => applyOffset(offset + 0.5));

  async function useTrack(track) {
    status.textContent = 'جارٍ تحميل ' + track.label + '...';
    if (embedded && state.hls) { embedded = false; state.hls.subtitleTrack = -1; }
    if (!await session.load(track)) return false;
    nativeSubtitleTrack = track;
    session.setEnabled(enabled.checked);
    status.textContent = `الترجمة: ${track.label} · ${track.provider} (قد يختلف التوقيت بين المصادر)`;
    return true;
  }

  select.addEventListener('change', async () => {
    userPicked = true;
    if (select.value === '') {
      nativeSubtitleTrack = null;
      session.dispose();
      status.textContent = 'الترجمة متوقفة';
      return;
    }
    try {
      const track = tracks[Number(select.value)];
      // اختيارك اليدوي لترجمة عربية يصبح هو المحفوظ لهذه الحلقة.
      if (await useTrack(track) && isArabicTrack(track)) fetchSubtitle(track)
        .then(content => saveSubtitle(cacheKey, { ...track, url: undefined, content }))
        .catch(() => {});
    } catch (error) {
      status.textContent = error.message || 'تعذر تشغيل الترجمة';
      toast('تعذر تحميل ملف الترجمة');
    }
  });

  // يوقف المصدر السابق قبل تحميل مصدر جديد في المشغّل القديم.
  function unloadWebPlayer() {
    clearTimeout(watchdog);
    deliveryToken += 1;
    if (state.hls) { state.hls.destroy(); state.hls = null; }
    deliverySession?.close();
    deliverySession = null;
    deliveredSrc = '';
    currentUrl = '';
    nativePlaybackHeaders = {};
    showQualities([]);
    video.pause();
    video.removeAttribute('src');
    video.load();
    errorBox.classList.add('hidden');
    errorBox.querySelector('.official-page')?.remove();
  }

  let cloudLaunchPending = false;
  async function selectCloudServer(candidate) {
    // Ignore rapid repeated taps while a provider resolver/session request is active.
    if (cloudLaunchPending) return;
    cloudLaunchPending = true;
    try {
      const seconds = video.currentTime || episodeState(a.id, number)?.time || 0;
      candidateGeneration += 1;
      unloadWebPlayer();
      currentCandidate = candidate;
      currentCandidateUrl = candidate.url;
      nativePlaybackHeaders = {};
      // ترجمة ASS لا يدعمها Media3: يبقى هذا السيرفر على المشغّل القديم.
      if (await openNative(seconds) === 'ass') playCandidate(candidate, seconds);
    } finally {
      cloudLaunchPending = false;
    }
  }

  sourceSelect.addEventListener('change', () => {
    if (sourceSelect.value === '') return;
    const stream = sourceSelect.value === 'library' ? null : streams[Number(sourceSelect.value)];
    preferred = sourceSelect.value === 'library' ? 'library'
      : stream ? (stream.server ? `animehub:${stream.server}:${stream.quality || ''}` : stream.provider) : '';
    try { localStorage.setItem(preferenceKey, preferred); } catch {}
    failedSources.clear();
    deviceTried.clear();
    const chosen = sourceSelect.value === 'library'
      ? candidates().find(candidate => candidate.key === 'library')
      : stream ? candidates().find(candidate => candidate.url === stream.url) : null;
    if (!chosen) return;
    if (isCloudServer(chosen)) selectCloudServer(chosen);
    else playCandidate(chosen, video.currentTime);
  });

  async function tryArabic() {
    if (arabicLoaded || userPicked) return;
    arabicLoaded = true;
    for (let index = 0; index < tracks.length && !userPicked && alive(); index += 1) {
      if (!isArabicTrack(tracks[index])) continue;
      select.value = String(index);
      try {
        await useTrack(tracks[index]);
        const track = tracks[index];
        fetchSubtitle(track).then(content => saveSubtitle(cacheKey, { ...track, url: undefined, content, label: 'العربية', language: 'ar' })).catch(() => {});
        return;
      }
      catch (error) { status.textContent = error.message; }
    }
    arabicLoaded = false;
  }

  function showResult(result, results) {
    if (!alive()) return;
    $('#provider-status').innerHTML = results.map(r =>
      `<li class="${r.state}"><b>${escapeHtml(r.provider)}</b> ${escapeHtml(r.message || (r.state === 'loading' ? 'جارٍ الفحص...' : ''))}</li>`).join('');
    if (result.state !== 'done') return;
    for (const stream of result.streams) {
      if (!streams.some(existing => existing.url === stream.url)) streams.push(stream);
    }
    renderSourceOptions();
    // لا يوجد مصدر يعمل حالياً: نبدأ بأول مصدر وصل.
    // لا نشغّل أي مصدر تلقائياً عند فتح الحلقة؛ ينتظر التطبيق اختيار المستخدم للسيرفر.
    if (result.tracks.length) {
      if (!tracks.length) select.options[0].textContent = 'بدون ترجمة';
      translateButton.disabled = translating;
      for (const track of result.tracks) {
        const index = tracks.push(track) - 1;
        const option = new Option(`${isArabicTrack(track) ? '★ ' : ''}${track.label} (${track.provider})`, String(index));
        select.add(option);
      }
      select.disabled = false;
      // لا ننتظر هنا، لكن نحتفظ بالوعد حتى ينتهي قبل قرار البحث في SubDL.
      if (!arabicLoaded) arabicAttempt = tryArabic();
      if (result.tracks.some(isArabicTrack)) notifyArabic();
    }
  }

  async function discover(forceSearch = false) {
    state.discovery?.abort();
    const controller = new AbortController();
    state.discovery = controller;
    retry.classList.add('hidden');
    tracks.length = 0;
    streams.length = 0;
    userPicked = false;
    arabicLoaded = false;
    arabicAttempt = null;
    subdlMessage = '';
    embedded = false;
    session.dispose();
    select.innerHTML = '<option value="">جارٍ البحث...</option>';
    select.disabled = true;
    sourceSelect.length = 1;
    $('#provider-status').innerHTML = '';
    translateButton.disabled = true;
    $('#request-box').classList.add('hidden');
    try {
      try { anilistId = await resolveAniListId(a, { signal: controller.signal }); } catch {}
      if (!alive() || controller.signal.aborted) return;
      const reportWitcherStatus = message => {
        const list = $('#witcher-status');
        const item = document.createElement('li');
        item.className = 'error';
        const name = document.createElement('b');
        name.textContent = 'سيرفرات الحلقة';
        item.append(name, document.createTextNode(' ' + message));
        list.appendChild(item);
      };
      const cacheWorkerUrl = String(import.meta.env?.VITE_CACHE_WORKER_URL || '').replace(/\/+$/, '');
      if (anilistId && cacheWorkerUrl) {
        const witcherTitles = [...new Set([a.title, a.titleJa, ...(Array.isArray(a.names) ? a.names : []), ...String(a.keywords || '').split(/[،,|;]/)]
          .map(value => String(value || '').trim()).filter(Boolean))].slice(0, 8);
        const witcherQuery = '?titles=' + encodeURIComponent(JSON.stringify(witcherTitles));
        Promise.resolve(addShieldIdentityToUrl(cacheWorkerUrl + '/v1/episode-servers/' + anilistId + '/' + encodeURIComponent(number) + witcherQuery)).then(url => fetch(url, { signal: controller.signal }))
          .then(async response => {
            const data = await response.json().catch(() => ({}));
            if (!response.ok) throw new Error(data.error || 'تعذر جلب سيرفرات الحلقة');
            return data;
          })
          .then(data => {
            if (!alive() || controller.signal.aborted) return;
            for (const item of data.items || []) {
              const server = String(item.serverType || '').toUpperCase();
              if (!CLOUD_SERVER_TYPES.includes(server)) continue;
              const originalUrl = item.originalUrl;
              const url = server === 'PD' ? (item.resolvedUrl || originalUrl) : originalUrl;
              if (!url || streams.some(existing => existing.server === server && existing.quality === (item.quality || '') && existing.originalUrl === originalUrl)) continue;
              streams.push({ url, originalUrl, quality: item.quality || '', type: server === 'PD' ? 'mp4' : (server === 'MF' || server === 'MF2' ? 'mediafire' : 'external'), server, provider: 'animehub' });
            }
            renderSourceOptions();
            if (data.sourceUnavailable) reportWitcherStatus(data.error || 'تعذر الوصول إلى خدمة السيرفرات السحابية.');
            else if (data.code === 'D1_FAILED') reportWitcherStatus('تم العثور على السيرفرات لكن تعذر حفظها في كاش D1؛ قد يفشل حل GoFile حتى تُصلح قاعدة البيانات.');
            else if (!(data.items || []).length) reportWitcherStatus('لم تُعثر سيرفرات خارجية مدعومة لهذه الحلقة.');
          })
          .catch(error => {
            if (!alive() || controller.signal.aborted) return;
            reportWitcherStatus(error.message || 'تعذر الاتصال بخادم AnimeHub.');
          });
      } else if (!anilistId) {
        reportWitcherStatus('تعذر تحديد معرّف AniList لهذا الأنمي.');
      } else {
        reportWitcherStatus('عنوان Cloudflare Worker غير مضبوط في إعدادات بناء التطبيق.');
      }
      // Witanime is independent from AnimeWitcher: find the matching Witanime episode,
      // unlock its server list, and publish recognized external providers to the external-server group.
      const reportWitanimeStatus = message => {
        const list = $('#witanime-status');
        if (!list) return;
        const diagnostic = String(message).includes('[تشخيص Witanime]');
        const item = document.createElement('li');
        item.className = diagnostic ? 'info' : 'error';
        const name = document.createElement('b');
        name.textContent = diagnostic ? 'Witanime · التشخيص' : 'Witanime · السيرفرات الخارجية';
        item.append(name, document.createTextNode(' ' + message));
        if (diagnostic) {
          const copy = document.createElement('button');
          copy.type = 'button';
          copy.textContent = 'نسخ التشخيص';
          copy.addEventListener('click', async () => {
            try {
              await navigator.clipboard.writeText(String(message));
              copy.textContent = 'تم النسخ';
            } catch (_) {
              const area = document.createElement('textarea');
              area.value = String(message);
              area.setAttribute('readonly', '');
              area.style.position = 'fixed';
              area.style.opacity = '0';
              document.body.append(area);
              area.select();
              try { document.execCommand('copy'); copy.textContent = 'تم النسخ'; }
              catch (_) { copy.textContent = 'تعذر النسخ'; }
              area.remove();
            }
          });
          item.append(document.createTextNode(' '), copy);
        }
        list.replaceChildren(item);
      };
      const witanimeTitles = [...new Set([a.title, a.titleJa, ...(Array.isArray(a.names) ? a.names : [])]
        .map(value => String(value || '').trim()).filter(Boolean))].slice(0, 5);
      reportWitanimeStatus('موقوف مؤقتًا بناءً على طلبك. لم يتم حذف الكود أو تغيير بقية المصادر.');
      if (false) witanimeMegaSource.findEpisodeUrl(witanimeTitles, number)
        .then(async watchUrl => {
          if (!alive() || controller.signal.aborted) return;
          if (!watchUrl) {
            reportWitanimeStatus('لم نعثر على الحلقة المطابقة في Witanime.');
            return;
          }
          const result = await witanimeMegaSource.links(watchUrl);
          if (!alive() || controller.signal.aborted) return;
          witanimeDiscovered = Array.isArray(result.discovered) ? result.discovered : [];
          const supported = new Set(['PD', 'MF', 'MF2', 'GOFILE', 'STREAMWISH', 'VIDHIDE', 'MEGA', 'WITANIME_MEGA', 'WITANIME_YONAPLAY', 'WITANIME_GOOGLE', 'WITANIME_HGCLOUD', 'WITANIME_4SHARED']);
          const externalLinks = (result.links || []).filter(link => supported.has(String(link.serverCode || '').toUpperCase()));
          let added = 0;
          for (const link of externalLinks) {
            const serverCode = String(link.serverCode).toUpperCase();
            const server = serverCode === 'WITANIME_MEGA' ? 'MEGA' : serverCode;
            if (streams.some(existing => existing.provider === 'animehub' && existing.server === server && existing.originalUrl === link.url)) continue;
            streams.push({
              url: link.url, originalUrl: link.url,
              quality: link.quality ? String(link.quality) + 'p' : '',
              type: 'external', server, provider: 'animehub',
              headers: link.headers || {}, referer: link.headers?.Referer || ''
            });
            added += 1;
          }
          renderSourceOptions();
          const diagnostics = (result.notes || []).filter(note => String(note).includes('[تشخيص Witanime]'));
          const failures = (result.notes || []).filter(note => !String(note).includes('[تشخيص Witanime]'));
          const statusNotes = [...failures, ...diagnostics];
          // Keep real per-server failures ahead of the verbose page-code diagnostic so
          // the 5000-character UI limit cannot hide why each source failed.
          if (statusNotes.length) reportWitanimeStatus(statusNotes.join(' ').slice(0, 5000));
          if (!added && !statusNotes.length) reportWitanimeStatus('لم يظهر أي سيرفر خارجي مدعوم لهذه الحلقة.');
        })
        .catch(error => {
          if (!alive() || controller.signal.aborted) return;
          reportWitanimeStatus(error.message || 'تعذر جلب سيرفرات Witanime.');
        });
      // Anime4up is an independent provider; its failure never blocks the other sources.
      const reportAnime4upStatus = message => {
        const list = $('#anime4up-status');
        if (!list) return;
        const item = document.createElement('li');
        item.className = 'error';
        const name = document.createElement('b');
        name.textContent = 'Anime4up';
        item.append(name, document.createTextNode(' ' + message));
        list.replaceChildren(item);
      };
      const anime4upTitles = [...new Set([a.title, a.titleJa, ...(Array.isArray(a.names) ? a.names : [])]
        .map(value => String(value || '').trim()).filter(Boolean))].slice(0, 6);
      const anime4upWorkerUrl = String(import.meta.env?.VITE_CACHE_WORKER_URL || '').replace(/\/+$/, '');
      const anime4upCacheUrl = anilistId && anime4upWorkerUrl
        ? `${anime4upWorkerUrl}/v1/anime4up-servers/${anilistId}/${encodeURIComponent(number)}` : '';
      const addAnime4upLink = (link, fromCache = false) => {
        if (!alive() || controller.signal.aborted || !link?.url || link.kind === 'embed') return;
        const label = String(link.label || '');
        const inferred = /megamax|share4max/i.test(label) ? 'MEGA'
          : /(^|\\b)voe(?:\\.sx)?\\b/i.test(label) || /(^|\\.)voe\\.[a-z]+$/i.test((() => { try { return new URL(link.url).hostname; } catch { return ''; } })()) ? 'VOE'
          : /streamwish/i.test(label) ? 'STREAMWISH'
          : /vidhide|vid\\.hide/i.test(label) ? 'VIDHIDE'
          : /pixeldrain/i.test(label) ? 'PD'
          : /mediafire/i.test(label) ? 'MF'
          : /gofile/i.test(label) ? 'GOFILE' : 'ANIME4UP';
        const requestedCode = String(link.serverCode || inferred).toUpperCase();
        const server = ['MEGA', 'VOE', 'STREAMWISH', 'VIDHIDE', 'PD', 'MF', 'GOFILE'].includes(requestedCode) ? requestedCode : inferred;
        if (streams.some(existing => existing.provider === 'animehub' && existing.server === server && existing.originalUrl === link.url)) return;
        const quality = link.quality ? String(link.quality) + 'p' : (/\\bauto\\b/i.test(label) ? 'Auto' : (label || 'سيرفر'));
        streams.push({
          url: link.url, originalUrl: link.url,
          quality,
          type: 'external', server, provider: 'animehub',
          headers: link.headers || {}, referer: link.headers?.Referer || ''
        });
        renderSourceOptions();
      };
      (async () => {
        if (!anime4upCacheUrl) throw new Error('رابط Worker غير مضبوط؛ تعذر استخدام كاش Anime4up المركزي.');
        const requestUrl = await addShieldIdentityToUrl(anime4upCacheUrl + '?titles=' + encodeURIComponent(anime4upTitles.join('|')));
        const cached = await fetchJson(requestUrl, { headers: await shieldHeaders(), signal: controller.signal, timeoutMs: 25000 });
        if (!alive() || controller.signal.aborted) return;
        const notes = [];
        const outcomes = await Promise.all((cached?.items || []).slice(0, 20).map(async item => {
          const target = String(item.resolvedUrl || item.originalUrl || '');
          const label = String(item.label || item.quality || 'Anime4up');
          const referer = String(item.referer || item.sourceEpisodeUrl || '');
          if (!target) return { links: [], notes: [label + ': رابط فارغ في الكاش.'] };
          // Keep resolved playback links on-device for 24 hours. D1 caches the
          // provider's server targets; this second layer avoids re-resolving them
          // every time the same episode is reopened.
          const resolvedCacheKey = 'animehub:anime4up:resolved:' + target;
          try {
            const saved = JSON.parse(localStorage.getItem(resolvedCacheKey) || 'null');
            if (saved && saved.expiresAt > Date.now() && Array.isArray(saved.links) && saved.links.length) {
              return { links: saved.links, notes: [], resolvedCache: true };
            }
          } catch {}
          try {
            const result = await anime4upSource.resolveServer(target, { label, referer });
            if (result.links?.length) {
              try {
                localStorage.setItem(resolvedCacheKey, JSON.stringify({
                  expiresAt: Date.now() + 24 * 60 * 60 * 1000,
                  links: result.links
                }));
              } catch {}
            }
            return result;
          } catch (error) {
            return { links: [], notes: [label + ': ' + (error.message || 'تعذر استخراج رابط التشغيل.')] };
          }
        }));
        for (const result of outcomes) {
          for (const link of result.links || []) addAnime4upLink(link, Boolean(cached.cached));
          notes.push(...(result.notes || []));
        }
        renderSourceOptions();
        const added = outcomes.reduce((sum, result) => sum + (result.links || []).filter(link => link.kind !== 'embed').length, 0);
        const summary = added ? 'تم العثور على ' + added + ' رابط تشغيل من ' + (cached.cached ? 'كاش D1' : 'Anime4up وحُفظت النتائج في D1') + '.' : '';
        if (notes.length) reportAnime4upStatus([summary, ...notes].filter(Boolean).join(' ').slice(0, 2500));
        else if (!added) reportAnime4upStatus(cached?.items?.length ? 'وجدنا السيرفرات لكن لم نستطع استخراج روابط تشغيل مباشرة.' : 'لا توجد سيرفرات متاحة لهذه الحلقة في Anime4up.');
        else reportAnime4upStatus(summary);
      })().catch(async error => {
        if (!alive() || controller.signal.aborted) return;
        // A Shield rejection is authoritative: never fall back to direct Anime4up
        // requests, because that would bypass the Worker policy for revoked releases.
        if (Number(error?.status) === 426) {
          reportAnime4upStatus('هذا الإصدار لم يعد مسموحاً. حدّث AnimeZenKora للمتابعة.');
          return;
        }
        // For network/availability failures, retain the existing provider fallback.
        try {
          const episodeUrl = await anime4upSource.findEpisodeUrl(anime4upTitles, Number(number));
          if (!episodeUrl) throw error;
          const local = await anime4upSource.links(episodeUrl, { onLink: link => addAnime4upLink(link, false) });
          if (!alive() || controller.signal.aborted) return;
          for (const link of local.links || []) addAnime4upLink(link, false);
          renderSourceOptions();
          const notes = local.notes || [];
          if (notes.length) reportAnime4upStatus('تعذر استخدام كاش Worker؛ تم الرجوع إلى البحث المباشر. ' + notes.join(' ').slice(0, 2200));
          else if (!(local.links || []).some(link => link.kind !== 'embed')) reportAnime4upStatus('تم البحث مباشرة في Anime4up، لكن لم نجد روابط تشغيل مباشرة.');
          else reportAnime4upStatus('تم جلب سيرفرات Anime4up مباشرة بعد تعذر Worker.');
        } catch (fallbackError) {
          if (!alive() || controller.signal.aborted) return;
          reportAnime4upStatus((fallbackError?.message || error?.message || 'تعذر جلب سيرفرات Anime4up.') + ' (فشل Worker والبحث المباشر.)');
        }
      });

      // الكاش ثم المكتبة المركزية. أي فشل هنا لا يمنع المزودات ثم SubDL ثم Gemini.
      const stored = await resolveStored({
        readCache: () => readSubtitle(cacheKey),
        writeCache: track => saveSubtitle(cacheKey, track),
        dropCache: () => deleteSubtitle(cacheKey),
        lookup: async have => {
          if (!anilistId) return { status: 'offline' };
          // ترجمة محفوظة من SubDL أو Gemini: نسأل المكتبة مرة في اليوم على الأكثر.
          if (!have && await readSubtitle(cacheKey)) {
            const checkKey = 'animehub:checked:' + cacheKey;
            if (Date.now() - Number(localStorage.getItem(checkKey) || 0) < 86400000) return { status: 'offline' };
            localStorage.setItem(checkKey, String(Date.now()));
          }
          const result = await centralTranslation(anilistId, number, controller.signal, have);
          return result.status === 'found' ? { status: 'found', track: centralTrack(result.data) } : result;
        }
      });
      if (!alive() || controller.signal.aborted) return;
      if (stored.track && !embedded && !userPicked) {
        select.innerHTML = '<option value="">بدون ترجمة</option>';
        arabicLoaded = true;
        select.value = String(addTrack(stored.track, '★ ' + stored.track.label + (stored.from === 'cache' ? ' · محفوظة' : ' · من المكتبة')));
        try { await useTrack(stored.track); }
        catch (error) {
          arabicLoaded = false;
          tracks.length = 0;
          select.length = 1;
          select.value = '';
          await deleteSubtitle(cacheKey).catch(() => {});
          status.textContent = error.message || 'تعذر تشغيل الترجمة المحفوظة';
        }
      }
      if (!alive() || controller.signal.aborted) return;
      // الترجمة موجودة والفيديو من المكتبة: لا حاجة لأي بحث. زر السيرفرات يبحث عند الطلب.
      if (arabicLoaded && url && !forceSearch) {
        retry.textContent = 'بحث عن سيرفرات أخرى';
        retry.classList.remove('hidden');
        return;
      }
      searched = true;
      // المزودات أولاً: ننتظر انتهاءها أو وصول ترجمة عربية. السقف 30 ثانية حتى لا يعلق SubDL على مزود بطيء.
      const arabicArrived = new Promise(resolve => { notifyArabic = resolve; });
      const providers = discoverSources(a, number, {
        signal: controller.signal,
        onStatus: message => { if (alive() && !arabicLoaded && !translating) status.textContent = message; },
        onUpdate: showResult
      }).then(() => null, error => error);
      await waitForProviders(Promise.race([providers, arabicArrived]), 30000);
      await arabicAttempt;
      if (!alive() || controller.signal.aborted) return;
      if (!arabicLoaded && !userPicked) {
        status.textContent = 'جارٍ البحث عن ترجمة عربية في SubDL...';
        const outcome = await applySubDL({
          // معرف AniList يتيح للخادم البحث في الكاش المركزي وحفظ النتيجة للجميع.
          query: { ...subdlQuery(a, number), ...(anilistId ? { anilistId } : {}) },
          search: query => searchSubDL(query, controller.signal),
          cancelled: () => !alive() || controller.signal.aborted,
          canSelect: () => !arabicLoaded && !userPicked,
          add: (track, select_) => {
            select.options[0].textContent = 'بدون ترجمة';
            const index = addTrack(track, '★ العربية · SubDL');
            if (select_) { arabicLoaded = true; select.value = String(index); }
          },
          use: useTrack,
          save: track => saveSubtitle(cacheKey, track)
        });
        subdlMessage = outcome.message;
      }
      const discoveryError = await providers;
      await arabicAttempt;
      if (!alive() || controller.signal.aborted) return;
      if (discoveryError && !embedded && !tracks.some(isArabicTrack)) {
        throw new Error([discoveryError.message, subdlMessage && 'SubDL: ' + subdlMessage].filter(Boolean).join(' · '));
      }
      if (!embedded && !tracks.some(isArabicTrack)) {
        select.options[0].textContent = tracks.length ? 'بدون ترجمة' : 'لا توجد ترجمة';
        status.textContent = (subdlMessage ? 'SubDL: ' + subdlMessage + '. ' : '')
          + (tracks.length ? 'يمكنك اختيار ترجمة أخرى.' : 'لم نعثر على ملفات ترجمة لهذه الحلقة.');
        retry.classList.remove('hidden');
        showRequest(controller.signal);
        if (tracks.length) await translate();
      }
    } catch (error) {
      if (!alive() || controller.signal.aborted) return;
      status.textContent = error.message || 'تعذر الاتصال بخدمة الترجمات';
      select.options[0].textContent = 'لا توجد ترجمة';
      retry.classList.remove('hidden');
    }
  }
  retry.addEventListener('click', () => discover(true));

  async function showRequest(signal) {
    if (!anilistId) return;
    const info = await requestInfo(anilistId, number, signal);
    if (!alive() || signal.aborted) return;
    $('#request-box').classList.remove('hidden');
    renderRequest(info);
  }
  function renderRequest(info) {
    const button = $('#request-btn');
    button.disabled = Boolean(info?.mine);
    button.textContent = info?.mine ? 'تم طلب الترجمة ✓' : 'طلب ترجمة';
    const labels = { rejected: 'رُفض الطلب', pending: 'في الانتظار', processing: 'قيد الترجمة', completed: 'اكتملت، أعد البحث', failed: 'فشلت الترجمة', no_subtitle: 'لا توجد ترجمة مصدرية' };
    $('#request-status').textContent = !info ? 'خادم الترجمة غير متصل' : [info.count ? info.count + ' طلبوا هذه الحلقة' : '', labels[info.status] || ''].filter(Boolean).join(' · ');
  }
  $('#request-btn').addEventListener('click', async () => {
    try {
      const episodeId = Object.values(allRecords()[a.id]?.providers || {}).flat().find(e => e.number === Number(number))?.id || '';
      const info = await sendRequest({ anime: { anilistId, title: a.title, poster: posterOf(a) }, episode: Number(number), episodeId });
      if (alive()) renderRequest(info);
    } catch { toast('تعذر إرسال الطلب. تأكد من تشغيل خادم الترجمة'); }
  });
  $('#server-save').addEventListener('click', () => {
    setServerUrl($('#server-url').value.trim());
    $('#server-url').value = getServerUrl();
    toast('تم حفظ عنوان الخادم');
  });

  discover();
}
function destroyPlayer() {
  state.remember?.();
  state.remember = null;
  state.stopPlayer?.();
  state.discovery?.abort();
  state.discovery = null;
  if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
  if (state.subtitleSession) { state.subtitleSession.dispose(); state.subtitleSession = null; }
  if (state.hls) { state.hls.destroy(); state.hls = null; }
}
let toastTimer = 0;
function toast(msg) { const el=$('#toast'); el.textContent=msg; el.classList.remove('hidden'); clearTimeout(toastTimer); toastTimer=setTimeout(()=>el.classList.add('hidden'),2200); }

function closeModal() {
  if ($('#modal').classList.contains('hidden')) return;
  clearInterval(state.watchTimer); state.watchTimer = null;
  destroyPlayer(); state.listing?.abort(); $('#modal').classList.add('hidden'); $('#modal-body').innerHTML = '';
  renderHome();
  if (Number.isFinite(state.modalScrollY)) window.scrollTo(0, state.modalScrollY);
}
// زر الرجوع في Android يغلق صفحة الأنمي بدلاً من التطبيق.
window.addEventListener('popstate', closeModal);
$('#modal-close').onclick = () => { if (history.state?.modal) history.back(); else closeModal(); };
$('#modal').addEventListener('click', e => { if (e.target.id === 'modal') $('#modal-close').click(); });
$('#search-input').addEventListener('input', e => {
  state.query = e.target.value.trim().toLowerCase();
  if (state.page !== 'discover' && state.page !== 'saved') showAppPage('anime');
  const matches = a => `${a.title||''} ${a.titleJa||''} ${(a.names||[]).join(' ')} ${a.keywords||''} ${a.genres||''}`.toLowerCase().includes(state.query);
  const library = [...state.anime, ...state.discover].filter(matches);
  // الأنميات المكتشفة سابقاً تظهر من السجل المحفوظ دون تكرار.
  const discovered = state.query ? preferLocal(Object.values(allRecords()).map(r => r.anime).filter(a => a.names && matches(a)), state.anime).filter(a => a.external) : [];
  state.filtered = [...library, ...discovered];
  renderGrid();
  cancelRemoteSearch();
  if (state.query.length < 3) return;
  if (!state.filtered.length) return searchRemote(600);
  const more = document.createElement('button');
  more.className = 'secondary-btn search-more';
  more.textContent = 'ابحث في AniList أيضاً';
  more.onclick = () => searchRemote(0);
  $('#anime-grid').appendChild(more);
});
function searchRemote(delay) {
  const controller = new AbortController();
  state.searchAbort = controller;
  const shown = state.filtered;
  $('#anime-grid').insertAdjacentHTML('afterbegin', '<div class="loading">جارٍ البحث في AniList...</div>');
  if (!shown.length) $('#anime-grid').innerHTML = '<div class="loading">غير موجود في المكتبة. جارٍ البحث في AniList...</div>';
  state.searchTimer = setTimeout(async () => {
    try {
      const results = preferLocal(await searchAniList(state.query, { signal: controller.signal }), state.anime);
      if (controller.signal.aborted) return;
      for (const anime of results) if (anime.external) state.external.set(anime.id, anime);
      const ids = new Set(shown.map(a => a.id));
      state.filtered = [...shown, ...results.filter(a => !ids.has(a.id))];
      renderGrid();
    } catch {
      if (controller.signal.aborted) return;
      renderGrid();
      toast('تعذر البحث في AniList. تحقق من الاتصال.');
    }
  }, delay);
}
function cancelRemoteSearch() {
  clearTimeout(state.searchTimer);
  state.searchAbort?.abort();
}
async function showSchedule() {
  $('#catalog-panel').classList.add('hidden');
  $('#home-rows').classList.add('hidden');
  $('#continue').classList.add('hidden');
  $('#schedule-panel').classList.remove('hidden');
  $('#schedule-list').innerHTML = '<div class="loading">جارٍ تحميل مواعيد الحلقات...</div>';
  try {
    const items = await browseAiringSchedule();
    $('#schedule-list').innerHTML = items.length ? items.map(item => {
      const date = new Date(item.airingAt * 1000);
      const time = date.toLocaleString('ar-DZ', { weekday:'short', day:'numeric', month:'short', hour:'2-digit', minute:'2-digit' });
      return `<button class="schedule-item" data-id="${escapeHtml(item.anime.id)}">${item.anime.poster ? `<img src="${escapeHtml(item.anime.poster)}" alt="">` : ''}<span><b>${escapeHtml(item.anime.title)}</b><small>الحلقة ${item.episode} · ${escapeHtml(time)}</small></span></button>`;
    }).join('') : '<div class="empty">لا توجد مواعيد قادمة حالياً.</div>';
    document.querySelectorAll('.schedule-item').forEach(button => button.addEventListener('click', () => openAnime(button.dataset.id)));
  } catch (error) { $('#schedule-list').innerHTML = `<div class="empty">تعذّر تحميل المواعيد: ${escapeHtml(error.message)}</div>`; }
}
function closeDrawer() {
  $('#side-drawer').classList.remove('open');
  $('#side-drawer').setAttribute('aria-hidden','true');
  $('#menu-toggle').setAttribute('aria-expanded','false');
  $('#drawer-backdrop').classList.add('hidden');
}
function openDrawer() {
  $('#side-drawer').classList.add('open');
  $('#side-drawer').setAttribute('aria-hidden','false');
  $('#menu-toggle').setAttribute('aria-expanded','true');
  $('#drawer-backdrop').classList.remove('hidden');
}
$('#menu-toggle').addEventListener('click', () => $('#side-drawer').classList.contains('open') ? closeDrawer() : openDrawer());
$('#drawer-backdrop').addEventListener('click', closeDrawer);
function formatWatchTime(seconds=0) { const total=Math.max(0,Math.floor(Number(seconds)||0)),h=Math.floor(total/3600),m=Math.floor((total%3600)/60);return h?h+' ساعة '+m+' دقيقة':m+' دقيقة'; }
async function compressAvatarImage(file) {
 if (!file || !/^image\/(jpeg|png|webp)$/.test(file.type)) throw new Error('اختر صورة JPG أو PNG أو WebP');
 if (file.size > 12 * 1024 * 1024) throw new Error('حجم الصورة الأصلية كبير؛ الحد 12MB');
 if (typeof createImageBitmap !== 'function') throw new Error('هذا الجهاز لا يدعم ضغط الصور؛ حدّث التطبيق');
 const bitmap = await createImageBitmap(file);
 try {
  const scale = Math.min(1, 512 / Math.max(bitmap.width, bitmap.height));
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(bitmap.width * scale));
  canvas.height = Math.max(1, Math.round(bitmap.height * scale));
  const context = canvas.getContext('2d');
  if (!context) throw new Error('تعذر تجهيز الصورة للضغط');
  context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  const toWebp = quality => new Promise((resolve, reject) => canvas.toBlob(blob => {
   if (!blob || blob.type !== 'image/webp') reject(new Error('تعذر تحويل الصورة إلى WebP'));
   else resolve(blob);
  }, 'image/webp', quality));
  let blob = await toWebp(0.80);
  if (blob.size > 1_800_000) blob = await toWebp(0.65);
  if (blob.size > 1_900_000) throw new Error('تعذر ضغط الصورة إلى الحجم المسموح');
  return new File([blob], 'avatar.webp', { type: 'image/webp', lastModified: Date.now() });
 } finally {
  bitmap.close?.();
 }
}
function renderAccountPage() {
 const user=getCurrentUser(),host=$('#extra-content');
 if(!user){
  host.innerHTML='<section class="account-panel" dir="rtl"><div class="account-heading"><span>ANIMEZENKORA ACCOUNT</span><h3>حسابك في AnimeZenKora</h3><p>سجّل الدخول لمزامنة ملفك الشخصي ومدة مشاهدتك.</p></div><div class="account-tabs"><button class="active" data-auth-tab="login">تسجيل الدخول</button><button data-auth-tab="register">إنشاء حساب</button></div><form id="account-form" class="account-form"><label class="auth-name hidden">الاسم<input name="name" maxlength="60" autocomplete="name" placeholder="اسمك"></label><label class="auth-username hidden">Username<input name="username" maxlength="24" autocomplete="username" placeholder="username" dir="ltr"></label><label>البريد الإلكتروني<input name="email" type="email" autocomplete="email" required placeholder="name@example.com" dir="ltr"></label><label>كلمة المرور<input name="password" type="password" minlength="8" maxlength="128" autocomplete="current-password" required placeholder="8 أحرف على الأقل"></label><button class="primary-btn" type="submit">تسجيل الدخول</button><p id="account-status" role="status"></p></form><button id="google-signin" class="google-auth-btn" type="button"><span class="google-g">G</span><span>المتابعة باستخدام Google</span></button><div class="google-auth-note">تسجيل آمن عبر Google. حسابك ومزامنتك سيعملان على أجهزتك.</div></section>';
  let mode='login';const form=$('#account-form'),status=$('#account-status');
  const setMode=next=>{mode=next;host.querySelectorAll('[data-auth-tab]').forEach(b=>b.classList.toggle('active',b.dataset.authTab===mode));form.querySelector('.auth-name').classList.toggle('hidden',mode!=='register');form.querySelector('.auth-username').classList.toggle('hidden',mode!=='register');form.querySelector('button[type=submit]').textContent=mode==='register'?'إنشاء الحساب':'تسجيل الدخول';form.elements.password.autocomplete=mode==='register'?'new-password':'current-password';};
  host.querySelectorAll('[data-auth-tab]').forEach(b=>b.addEventListener('click',()=>setMode(b.dataset.authTab)));
  form.addEventListener('submit',async e=>{e.preventDefault();const button=form.querySelector('button[type=submit]');button.disabled=true;status.textContent='جارٍ الاتصال...';try{const d=Object.fromEntries(new FormData(form));if(mode==='register')await registerAccount(d);else await loginAccount(d.email,d.password);await syncAccountSocial();toast('تم تسجيل الدخول بنجاح');renderAccountPage();}catch(error){status.textContent=error.message||'تعذر تسجيل الدخول';}finally{button.disabled=false;}});
  $('#google-signin').addEventListener('click',async()=>{const button=$('#google-signin');button.disabled=true;status.textContent='جارٍ فتح تسجيل Google...';try{await initializeGoogleAuth();const response=await SocialLogin.login({provider:'google',options:{}});const credential=response?.result?.idToken;if(!credential)throw new Error('لم يُرجع Google رمز تحقق صالحاً.');await googleLogin(credential);await syncAccountSocial();toast('تم تسجيل الدخول باستخدام Google');renderAccountPage();}catch(error){status.textContent=error?.message||'تعذر تسجيل الدخول باستخدام Google';}finally{if(button.isConnected)button.disabled=false;}});
  return;
 }
 const avatar=user.avatar?'<img src="'+escapeHtml(user.avatar)+'" alt="">':'<span>'+escapeHtml((user.name||user.username||'A').slice(0,1).toUpperCase())+'</span>';
 host.innerHTML='<section class="account-panel" dir="rtl"><div class="profile-hero"><div class="profile-avatar">'+avatar+'</div><div><h3>'+escapeHtml(user.name)+'</h3><p>@'+escapeHtml(user.username)+'</p><small>'+escapeHtml(user.id)+'</small></div></div><div class="profile-stat-grid"><div class="watchtime-card"><span>مدة المشاهدة</span><strong>'+escapeHtml(formatWatchTime(user.watchSeconds))+'</strong></div><div class="watchtime-card"><span>حلقات مكتملة</span><strong id="completed-count">—</strong></div></div><form id="profile-form" class="account-form"><label>الاسم<input name="name" maxlength="60" required value="'+escapeHtml(user.name)+'"></label><label>Username<input name="username" maxlength="24" required dir="ltr" value="'+escapeHtml(user.username)+'"></label><button class="primary-btn" type="submit">حفظ التعديلات</button><p id="profile-status" role="status"></p></form><div class="avatar-upload"><label for="avatar-file">صورة الحساب (JPG / PNG / WebP؛ تُضغط تلقائيًا إلى WebP)</label><input id="avatar-file" type="file" accept="image/jpeg,image/png,image/webp"><p id="avatar-status" role="status"></p></div><section class="profile-collection"><h3>♥ المفضلة</h3><div id="profile-favorites" class="profile-anime-list"><div class="loading">جارٍ التحميل...</div></div></section><button id="account-logout" class="secondary-btn account-logout">تسجيل الخروج</button></section>';
 window.addEventListener('animehub:watchtime',event=>{const el=$('#watch-seconds');if(el)el.textContent=formatWatchTime(event.detail?.watchSeconds||0);});
 $('#profile-form').addEventListener('submit',async e=>{e.preventDefault();const f=e.currentTarget,b=f.querySelector('button');b.disabled=true;$('#profile-status').textContent='جارٍ الحفظ...';try{await updateAccountProfile(Object.fromEntries(new FormData(f)));toast('تم تحديث الملف الشخصي');renderAccountPage();}catch(error){$('#profile-status').textContent=error.message;}finally{b.disabled=false;}});
 $('#avatar-file').addEventListener('change',async e=>{const file=e.target.files?.[0];if(!file)return;const status=$('#avatar-status');status.textContent='جارٍ رفع الصورة...';e.target.disabled=true;try{const compressed=await compressAvatarImage(file);status.textContent='تم ضغط الصورة؛ جارٍ رفعها...';const result=await uploadAccountAvatar(compressed);await updateAccountProfile({avatar:result.avatar});toast('تم تحديث صورة الحساب');renderAccountPage();}catch(error){status.textContent=error.message;}finally{e.target.disabled=false;}});
 $('#account-logout').addEventListener('click',async()=>{await logoutAccount();state.favorites.clear();toast('تم تسجيل الخروج');renderAccountPage();});
 getSocialProfile(user.id).then(data=>{
   if(!$('#completed-count'))return;
   $('#completed-count').textContent=Number(data.completedEpisodes||0).toLocaleString('ar');
   const draw=(selector,items)=>{const el=$(selector);if(!el)return;el.innerHTML=items.length?items.map(a=>'<button class="profile-anime-card" data-profile-anime="'+escapeHtml(a.id)+'">'+(a.poster?'<img src="'+escapeHtml(posterOf(a))+'" alt="">':'<span class="poster-placeholder">ANIME</span>')+'<span>'+escapeHtml(a.title||'أنمي')+'</span></button>').join(''):'<p class="page-empty">لا توجد أعمال هنا بعد.</p>';el.querySelectorAll('[data-profile-anime]').forEach(b=>b.addEventListener('click',()=>{const anime=items.find(x=>String(x.id)===b.dataset.profileAnime);if(anime){state.external.set(String(anime.id),anime);openAnime(anime.id);}}));};
   state.favorites=new Set((data.favorites||[]).map(a=>String(a.id)));state.saved=new Set(state.favorites);try{localStorage.setItem('animehub:saved',JSON.stringify([...state.saved]));}catch{} draw('#profile-favorites',data.favorites||[]);
 }).catch(error=>{const el=$('#completed-count');if(el)el.textContent='—';});
}
async function loadEpisodeComments(anime,episode) {
 const host=$('#episode-comments-list');if(!host)return;
 host.innerHTML='<div class="loading">جارٍ تحميل التعليقات...</div>';
 try {
  const data=await getEpisodeComments(anime.id,episode),items=data.items||[];
  const renderReply=reply=>'<article class="episode-comment-reply"><button class="comment-author" data-profile-user="'+escapeHtml(reply.user.id)+'"><span class="comment-avatar">'+(reply.user.avatar?'<img src="'+escapeHtml(reply.user.avatar)+'" alt="">':escapeHtml((reply.user.name||'م').slice(0,1)))+'</span><b>'+escapeHtml(reply.user.name)+'</b><small>@'+escapeHtml(reply.user.username)+'</small></button><p>'+escapeHtml(reply.text)+'</p><time>'+escapeHtml(new Date(reply.createdAt).toLocaleString('ar'))+'</time></article>';
  host.innerHTML=items.length?items.map(item=>'<article class="episode-comment" data-comment-id="'+Number(item.id)+'"><button class="comment-author" data-profile-user="'+escapeHtml(item.user.id)+'"><span class="comment-avatar">'+(item.user.avatar?'<img src="'+escapeHtml(item.user.avatar)+'" alt="">':escapeHtml((item.user.name||'م').slice(0,1)))+'</span><b>'+escapeHtml(item.user.name)+'</b><small>@'+escapeHtml(item.user.username)+'</small></button>'+(item.isSpoiler?'<button class="spoiler-reveal" type="button">⚠ التعليق يحتوي على حرق — اضغط لإظهار التعليق</button><p class="spoiler-text hidden">'+escapeHtml(item.text)+'</p>':'<p>'+escapeHtml(item.text)+'</p>')+'<time>'+escapeHtml(new Date(item.createdAt).toLocaleString('ar'))+'</time><button class="comment-reply-btn" data-reply-id="'+Number(item.id)+'" data-reply-name="'+escapeHtml(item.user.name||item.user.username||'مستخدم')+'">رد</button>'+(item.replies?.length?'<div class="comment-replies">'+item.replies.map(renderReply).join('')+'</div>':'')+'</article>').join(''):'<p class="page-empty">لا توجد تعليقات بعد. كن أول من يعلّق!</p>';
  host.querySelectorAll('[data-profile-user]').forEach(button=>button.addEventListener('click',()=>openPublicProfile(button.dataset.profileUser)));host.querySelectorAll('.spoiler-reveal').forEach(button=>button.addEventListener('click',()=>{button.classList.add('hidden');button.nextElementSibling?.classList.remove('hidden');}));
  host.querySelectorAll('[data-reply-id]').forEach(button=>button.addEventListener('click',()=>{
   const form=$('#episode-comment-form'),context=$('#comment-reply-context'),textarea=form?.elements.text;
   if(!form||!context||!textarea)return;
   form.dataset.replyTo=button.dataset.replyId;
   form.classList.remove('hidden');$('#comment-compose-open')?.classList.add('hidden');
   if(form.elements.isSpoiler){form.elements.isSpoiler.checked=false;form.elements.isSpoiler.disabled=true;}
   context.textContent='الرد على '+button.dataset.replyName;
   context.classList.remove('hidden');
   textarea.placeholder='اكتب ردك...';
   textarea.focus();
  }));
 } catch(error) {host.innerHTML='<p class="page-empty">تعذر تحميل التعليقات: '+escapeHtml(error.message)+'</p>';}
}
async function openPublicProfile(userId) {
 const anime=state.activeAnime,episode=state.currentEpisode;
 destroyPlayer();
 $('#modal-body').innerHTML='<div class="public-profile-page"><button id="public-profile-back" class="secondary-btn">العودة للحلقة</button><div class="loading">جارٍ تحميل الملف الشخصي...</div></div>';
 $('#public-profile-back').onclick=()=>{if(anime)playEpisode(anime,episode);};
 try {
  const data=await getSocialProfile(userId),p=data.profile;
  const host=$('#modal-body .public-profile-page');if(!host)return;
  host.innerHTML='<button id="public-profile-back" class="secondary-btn">العودة للحلقة</button><div class="profile-hero"><div class="profile-avatar">'+(p.avatar?'<img src="'+escapeHtml(p.avatar)+'" alt="">':escapeHtml((p.name||'A').slice(0,1)))+'</div><div><h3>'+escapeHtml(p.name)+'</h3><p>@'+escapeHtml(p.username)+'</p></div></div><div class="profile-stat-grid"><div class="watchtime-card"><span>مدة المشاهدة</span><strong>'+escapeHtml(formatWatchTime(p.watchSeconds))+'</strong></div><div class="watchtime-card"><span>حلقات مكتملة</span><strong>'+Number(data.completedEpisodes||0).toLocaleString('ar')+'</strong></div></div><section class="profile-collection"><h3>♥ المفضلة</h3><div class="profile-anime-list">'+(data.favorites||[]).map(a=>'<span>'+escapeHtml(a.title||'أنمي')+'</span>').join('')+'</div></section>';
  $('#public-profile-back').onclick=()=>{if(anime)playEpisode(anime,episode);};
 } catch(error) {$('#modal-body .public-profile-page').innerHTML='<button id="public-profile-back" class="secondary-btn">العودة للحلقة</button><p class="page-empty">'+escapeHtml(error.message)+'</p>';$('#public-profile-back').onclick=()=>{if(anime)playEpisode(anime,episode);};}
}

function renderRecentPage() {
  const items = recentlyWatched(50).map(item => ({...item, anime:findAnime(item.id)})).filter(item=>item.anime);
  $('#extra-content').innerHTML = items.length ? '<div class="recent-page-list">'+items.map(item=>`<button class="recent-page-card" data-id="${escapeHtml(item.id)}"><img src="${escapeHtml(posterOf(item.anime)||'')}" alt=""><span><b>${escapeHtml(item.anime.title||'')}</b><small>آخر حلقة: ${escapeHtml(item.episode||'—')}</small></span><span class="recent-arrow">‹</span></button>`).join('')+'</div>' : '<div class="page-empty">لا توجد مشاهدات سابقة على هذا الجهاز حتى الآن.</div>';
  document.querySelectorAll('.recent-page-card').forEach(button=>button.addEventListener('click',()=>openAnime(button.dataset.id)));
}
const MAL_TOP_CATEGORIES = {
  all: { label: 'أفضل الأنميات', type: 'tv' },
  airing: { label: 'أفضل الأنميات المستمرة', type: 'tv', filter: 'airing' },
  movie: { label: 'أفضل الأفلام', type: 'movie' },
  ova: { label: 'أفضل الأوفا', type: 'ova' },
  ona: { label: 'أفضل الأونا', type: 'ona' }
};
const malTopCache = new Map();
let malTopRequest = null;
let malTopTimeout = null;
async function loadMalTop(category = 'all') {
  const host = $('#mal-top-list');
  if (!host) return;
  malTopRequest?.abort();
  clearTimeout(malTopTimeout);
  malTopRequest = new AbortController();
  const request = malTopRequest;
  let timedOut = false;
  malTopTimeout = setTimeout(() => { timedOut = true; request.abort(); }, 12000);
  const config = MAL_TOP_CATEGORIES[category] || MAL_TOP_CATEGORIES.all;
  document.querySelectorAll('.mal-top-tab').forEach(button => button.classList.toggle('active', button.dataset.malCategory === category));
  host.innerHTML = '<div class="loading">جارٍ تحميل الترتيب العالمي من MyAnimeList...</div>';
  try {
    let items = malTopCache.get(category);
    if (!items) {
      const cacheKey = 'animehub:mal-top:v2:' + category;
      try {
        const cached = JSON.parse(localStorage.getItem(cacheKey) || 'null');
        if (cached?.at && Date.now() - cached.at < 30 * 60 * 1000 && Array.isArray(cached.items)) items = cached.items;
      } catch {}
      if (!items) {
        const params = new URLSearchParams({ limit: '25', page: '1', 'sfw-strict': '' });
        if (config.type) params.set('type', config.type);
        if (config.filter) params.set('filter', config.filter);
        const response = await fetch('https://api.tenrai.org/v1/top/anime?' + params.toString(), {
          headers: { Accept: 'application/json' },
          signal: request.signal,
          cache: 'no-store'
        });
        if (!response.ok) throw new Error('HTTP ' + response.status);
        const data = await response.json();
        items = Array.isArray(data.data) ? data.data : [];
        try { localStorage.setItem(cacheKey, JSON.stringify({ at: Date.now(), items })); } catch {}
      }
      malTopCache.set(category, items);
    }
    if (request.signal.aborted || $('#mal-top-list') !== host || !host.isConnected) return;
    if (!items.length) throw new Error('لا توجد نتائج متاحة حالياً');
    host.innerHTML = items.map((anime, index) => {
      const title = anime.title_english || anime.title || anime.title_japanese || 'بدون عنوان';
      const poster = anime.images?.webp?.large_image_url || anime.images?.jpg?.large_image_url || '';
      const score = Number(anime.score) ? Number(anime.score).toFixed(2) : '—';
      const kind = anime.type || config.type?.toUpperCase() || 'ANIME';
      const year = anime.year || anime.aired?.prop?.from?.year || '—';
      const rank = Number(anime.rank) || index + 1;
      return `<a class="mal-top-card" href="${escapeHtml(anime.url || ('https://myanimelist.net/anime/' + anime.mal_id))}" target="_blank" rel="noopener noreferrer">
        <span class="mal-top-rank">#${rank}</span>
        ${poster ? `<img src="${escapeHtml(poster)}" alt="" loading="lazy">` : '<div class="mal-top-placeholder">MAL</div>'}
        <span class="mal-top-copy"><b dir="auto">${escapeHtml(title)}</b><small>${escapeHtml(kind)} · ${escapeHtml(String(year))}</small><strong>★ ${score}</strong><small>${Number(anime.members || 0).toLocaleString('en-US')} عضو</small></span>
      </a>`;
    }).join('');
  } catch (error) {
    if ((error.name === 'AbortError' || request.signal.aborted) && !timedOut) return;
    if ($('#mal-top-list') !== host || !host.isConnected) return;
    const message = timedOut ? 'انتهت مهلة الاتصال بمصدر الترتيب، أعد المحاولة.' : (error.message || 'تحقق من الاتصال ثم أعد المحاولة');
    host.innerHTML = `<div class="page-empty">تعذّر تحميل ترتيب MyAnimeList حالياً.<br><small>${escapeHtml(message)}</small><br><button class="secondary-btn" id="mal-top-retry">إعادة المحاولة</button></div>`;
    $('#mal-top-retry')?.addEventListener('click', () => loadMalTop(category));
  } finally {
    clearTimeout(malTopTimeout);
    if (malTopRequest === request) malTopTimeout = null;
  }
}
function renderMalStatsPage() {
  $('#extra-content').innerHTML = `
    <section class="mal-stats-page" dir="rtl">
      <div class="mal-stats-heading"><span>MYANIMELIST GLOBAL RANKING</span><p>أفضل الأعمال حسب تقييم وترتيب MyAnimeList.</p></div>
      <div class="mal-top-tabs">
        ${Object.entries(MAL_TOP_CATEGORIES).map(([key, value]) => `<button type="button" class="mal-top-tab${key === 'all' ? ' active' : ''}" data-mal-category="${key}">${value.label}</button>`).join('')}
      </div>
      <div id="mal-top-list" class="mal-top-list"></div>
      <div class="mal-stats-footnote">المصدر: بيانات MyAnimeList عبر Tenrai API · يتم تحديث النتائج تلقائياً مع تخزين مؤقت محلي لمدة 30 دقيقة.</div>
    </section>`;
  document.querySelectorAll('.mal-top-tab').forEach(button => button.addEventListener('click', () => loadMalTop(button.dataset.malCategory)));
  loadMalTop('all');
}

let upcomingRequest = 0;
let upcomingItems = [];
let upcomingFilter = 'ALL';
function upcomingDate(item) {
  const d = item.startDate || {};
  if (!d.year) return 'موعد الإصدار غير محدد';
  const date = new Date(d.year, Math.max(0,(d.month || 1)-1), d.day || 1);
  return new Intl.DateTimeFormat('ar', { year:'numeric', month:'long', ...(d.day ? {day:'numeric'} : {}) }).format(date);
}
function renderUpcomingList() {
  const host = $('#upcoming-list');
  if (!host) return;
  const formats = {TV:'مسلسل',TV_SHORT:'مسلسل قصير',MOVIE:'فيلم',OVA:'OVA',ONA:'ONA',SPECIAL:'خاص',MUSIC:'موسيقى'};
  const list = upcomingItems.filter(item => upcomingFilter === 'ALL' || item.format === upcomingFilter);
  host.innerHTML = list.length ? list.map(item => `
    <article class="upcoming-card">
      ${item.poster ? '<img loading="lazy" src="'+escapeHtml(item.poster)+'" alt="">' : '<div class="upcoming-no-poster">✦</div>'}
      <div class="upcoming-copy">
        <b>${escapeHtml(item.title)}</b>
        ${item.titleNative && item.titleNative !== item.title ? '<small>'+escapeHtml(item.titleNative)+'</small>' : ''}
        <span class="upcoming-type">${escapeHtml(formats[item.format] || item.format)}</span>
        <strong>موعد الإصدار: ${escapeHtml(upcomingDate(item))}</strong>
        <small>${item.episodes ? escapeHtml(item.episodes+' حلقة')+' · ' : ''}${item.score ? '★ '+escapeHtml(item.score+'%') : 'لم يحدد التقييم'}</small>
      </div>
    </article>`).join('') : '<div class="page-empty">لا توجد أعمال ضمن هذا التصنيف حالياً.</div>';
}
async function renderUpcomingPage() {
  const host = $('#extra-content');
  const request = ++upcomingRequest;
  upcomingFilter = 'ALL';
  host.innerHTML = `
    <section class="upcoming-page" dir="rtl">
      <div class="upcoming-intro"><span>UPCOMING ANIME</span><p>تابع الأنميات والأفلام القادمة ومواعيد عرضها.</p></div>
      <div class="upcoming-tabs">
        <button data-format="TV">مسلسلات</button>
        <button data-format="MOVIE">أفلام</button>
        <button data-format="OVA">OVA</button>
        <button data-format="ONA">ONA</button>
        <button data-format="SPECIAL">خاصة</button>
      </div>
      <div id="upcoming-list"><div class="page-empty">جارٍ تحميل الأعمال المنتظرة...</div></div>
      <p class="upcoming-source">المصدر: AniList · يتم تحديث البيانات تلقائياً.</p>
    </section>`;
  host.querySelectorAll('[data-format]').forEach(button => button.addEventListener('click', () => {
    upcomingFilter = button.dataset.format;
    host.querySelectorAll('[data-format]').forEach(tab => tab.classList.toggle('active', tab === button));
    renderUpcomingList();
  }));
  try {
    upcomingItems = await browseUpcomingAnime();
    if (request !== upcomingRequest || state.page !== 'upcoming') return;
    renderUpcomingList();
  } catch (error) {
    if (request !== upcomingRequest) return;
    $('#upcoming-list').innerHTML = '<div class="page-empty">تعذر تحميل الأنميات المنتظرة حالياً.<br><small>'+escapeHtml(error.message || 'تحقق من الاتصال ثم أعد المحاولة.')+'</small><br><button class="secondary-btn" id="upcoming-retry">إعادة المحاولة</button></div>';
    $('#upcoming-retry')?.addEventListener('click', renderUpcomingPage);
  }
}

function showExtraPage(page) {
  const pages = {
    account: ['حسابي',''],
    stats: ['الإحصائيات العالمية',''],
    upcoming: ['قادم قريباً','سنضيف هنا قائمة الأنميات المنتظرة ومواعيد صدورها قريباً.'],
    characters: ['الشخصيات','صفحة الشخصيات قادمة قريباً.'],
    news: ['الأخبار','أخبار الأنمي والتحديثات ستتوفر هنا قريباً.']
  };
  $('#extra-title').textContent = pages[page]?.[0] || '';
  if (page === 'account') { renderAccountPage(); return; }
  if (page === 'stats') { renderMalStatsPage(); return; }
  if (page === 'upcoming') { renderUpcomingPage(); return; }
  $('#extra-content').innerHTML = '<div class="coming-soon-panel"><span class="coming-soon-icon">✦</span><h3>'+escapeHtml(pages[page]?.[0]||'')+'</h3><p>'+escapeHtml(pages[page]?.[1]||'قريباً')+'</p><span class="coming-soon-label">قريباً</span></div>';
}
function showAppPage(page) {
  state.page = page;
  cancelRemoteSearch();
  if (page !== 'anime' && page !== 'discover') $('#search-panel').classList.add('hidden');
  $('#schedule-panel').classList.add('hidden');
  $('#extra-page').classList.toggle('hidden', !['account','stats','upcoming','recent','characters','news'].includes(page));
  $('#continue').classList.toggle('hidden', page !== 'home');
  $('#home-rows').classList.toggle('hidden', !['anime','popular','top','discover'].includes(page));
  $('#popular').classList.toggle('hidden', !['anime','popular'].includes(page));
  $('#top').classList.toggle('hidden', !['anime','top'].includes(page));
  $('#catalog-panel').classList.toggle('hidden', !['home','anime','popular','top','discover','saved'].includes(page));
  if (page === 'home') {
    $('#catalog-title').textContent = 'استكشف الآن';
    $('#genres').classList.add('hidden');
    state.filtered = [...state.discover];
    renderGrid();
    renderHome();
  } else if (['anime','discover','popular','top'].includes(page)) {
    $('#genres').classList.toggle('hidden', page !== 'anime' && page !== 'discover');
    $('#catalog-title').textContent = page === 'popular' ? 'الأكثر شهرة' : page === 'top' ? 'الأعلى تقييماً' : 'اكتشف الأنمي';
    const list = page === 'top' ? [...state.discover].sort((a,b)=>(Number(b.averageScore)||0)-(Number(a.averageScore)||0)) : [...state.discover];
    state.filtered = list;
    renderGrid();
    if (page === 'popular') $('#catalog-title').textContent = 'الأكثر شهرة';
  } else if (page === 'saved') {
    $('#catalog-title').textContent = 'المفضلة';
    $('#genres').classList.add('hidden');
    const all = [...state.anime, ...state.discover, ...[...state.external.values()].filter(a => !state.anime.some(x => x.id === a.id) && !state.discover.some(y => y.id === a.id))];
    state.filtered = all.filter(a => state.favorites.has(String(a.id)));
    renderGrid();
  } else if (page === 'schedule') {
    $('#catalog-panel').classList.add('hidden');
    $('#home-rows').classList.add('hidden');
    $('#continue').classList.add('hidden');
    showSchedule();
  } else if (page === 'recent') {
    $('#catalog-panel').classList.add('hidden'); $('#home-rows').classList.add('hidden'); $('#continue').classList.add('hidden');
    $('#extra-title').textContent = 'آخر المشاهدات'; renderRecentPage();
  } else if (['account','stats','upcoming','characters','news'].includes(page)) {
    $('#catalog-panel').classList.add('hidden'); $('#home-rows').classList.add('hidden'); $('#continue').classList.add('hidden');
    showExtraPage(page);
  }
  document.querySelectorAll('.drawer-item').forEach(item => item.classList.toggle('active', item.dataset.page === page));
  window.scrollTo({top:0,behavior:'smooth'});
}
document.querySelectorAll('.drawer-item').forEach(button => button.addEventListener('click', () => {
  closeDrawer();
  showAppPage(button.dataset.page);
}));
$('#search-toggle').addEventListener('click', () => {
  closeDrawer();
  showAppPage('anime');
  $('#search-panel').classList.remove('hidden');
  $('#search-input').focus();
});
let touchStartX = 0, touchStartY = 0;
document.addEventListener('touchstart', event => { const touch=event.changedTouches[0]; touchStartX=touch.clientX; touchStartY=touch.clientY; }, {passive:true});
document.addEventListener('touchend', event => {
  const touch=event.changedTouches[0], dx=touch.clientX-touchStartX, dy=Math.abs(touch.clientY-touchStartY);
  if (dy>90) return;
  if (touchStartX<35 && dx>90) openDrawer();
  else if ($('#side-drawer').classList.contains('open') && dx < -70) closeDrawer();
}, {passive:true});

// Push watch progress to the account after a short debounce; local playback remains usable offline.
let watchSyncTimer = 0;
window.addEventListener('animehub:progress', () => {
  if (!getCurrentUser()) return;
  clearTimeout(watchSyncTimer);
  watchSyncTimer = setTimeout(() => saveWatchHistory(readHistory()).catch(error => console.warn('[AnimeZenKora] watch sync:', error)), 5000);
});

watchFullscreen();
restoreSession().then(async user => { if(user){await syncAccountSocial();if(state.page==='account')renderAccountPage();} }).catch(() => {});
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible') return;
  restoreSession().then(user => { if (user && state.page === 'account') renderAccountPage(); }).catch(() => {});
});
state.page = 'home';
showAppPage('home');
loadLibrary();

