import './style.css';
import Hls from 'hls.js';
import { Capacitor, CapacitorHttp } from '@capacitor/core';
import { createNativeLoader } from './native-hls.js';
import { discoverSources, isArabicTrack } from './anivexa.js';
import { createSubtitleSession, fetchSubtitle } from './subtitles.js';
import { getApiKey, setApiKey, pickSourceTrack, translateSubtitle } from './translate.js';
import { readSubtitle, saveSubtitle } from './cache.js';

// روابط المكتبة من شبكة AniZone، وخوادمها قد تشترط هذا الـReferer.
const DEFAULT_REFERER = 'https://anizone.to/';
const DEFAULT_REFERERS = { anizone: DEFAULT_REFERER };
const LIBRARY_URL = 'https://raw.githubusercontent.com/amineopt78-code/Amine./main/library.json';
const readSaved = () => { try { const value = JSON.parse(localStorage.getItem('animehub:saved') || '[]'); return new Set(Array.isArray(value) ? value : []); } catch { return new Set(); } };
const state = { anime: [], filtered: [], saved: readSaved(), query: '', activeAnime: null, hls: null, subtitleSession: null, discovery: null };

const $ = (s) => document.querySelector(s);
const escapeHtml = (v='') => String(v).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const posterOf = a => { const poster = String(a?.poster || '').trim(); if (!poster) return ''; if (/^(https?:|data:|blob:)/i.test(poster)) return poster; const relativePath = poster.startsWith('/') ? poster.slice(1) : poster; return `https://raw.githubusercontent.com/amineopt78-code/Amine./main/${relativePath}`; };
const episodesOf = a => a.links && typeof a.links === 'object' ? Object.entries(a.links).filter(([,url]) => typeof url === 'string' && url.trim()) : [];

async function loadLibrary() {
  try {
    const res = await fetch(`${LIBRARY_URL}?t=${Date.now()}`, { cache: 'no-store' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    if (!Array.isArray(data)) throw new Error('صيغة library.json غير متوقعة');
    state.anime = data;
    state.filtered = data;
    renderGrid();
    const featured = data.find(a => a.poster) || data[0];
    if (featured) {
      $('#hero-title').textContent = featured.title || 'اكتشف أنميك القادم';
      $('#hero-desc').textContent = featured.story || 'اكتشف عالم الأنمي.';
      $('#hero-action').onclick = () => openAnime(featured.id);
    }
  } catch (err) {
    $('#anime-grid').innerHTML = `<div class="error">تعذّر تحميل المكتبة. تحقق من اتصال الإنترنت ثم أعد المحاولة.<small>${escapeHtml(err.message)}</small><button class="secondary-btn" id="retry">إعادة المحاولة</button></div>`;
    $('#retry')?.addEventListener('click', loadLibrary);
  }
}

function renderGrid() {
  const list = state.filtered;
  $('#count').textContent = `${list.length} أنمي`;
  if (!list.length) { $('#anime-grid').innerHTML = '<div class="empty">لا توجد نتائج مطابقة.</div>'; return; }
  $('#anime-grid').innerHTML = list.map(a => `
    <button class="anime-card" data-id="${escapeHtml(a.id)}">
      <div class="poster-wrap">${a.poster ? `<img src="${escapeHtml(posterOf(a))}" loading="lazy" alt="">` : '<div class="poster-placeholder">ANIME</div>'}
        <span class="card-tag">${escapeHtml(a.year || 'Anime')}</span>
        <span class="save-mark">${state.saved.has(a.id) ? '♥' : '♡'}</span>
      </div>
      <span class="card-title">${escapeHtml(a.title || 'بدون عنوان')}</span>
      <span class="card-meta">${escapeHtml(a.status || a.genres || '')}</span>
    </button>`).join('');
  document.querySelectorAll('.anime-card').forEach(card => card.addEventListener('click', () => openAnime(card.dataset.id)));
}

function openAnime(id) {
  const a = state.anime.find(x => String(x.id) === String(id));
  if (!a) return;
  state.activeAnime = a;
  const eps = episodesOf(a);
  $('#modal-body').innerHTML = `
    <div class="detail-layout">
      ${posterOf(a) ? `<img class="detail-poster" src="${escapeHtml(posterOf(a))}" alt="">` : ''}
      <div class="detail-info"><span class="eyebrow">${escapeHtml(a.year || 'Anime')}</span><h2>${escapeHtml(a.title || '')}</h2>
      <p>${escapeHtml(a.story || 'لا توجد قصة متاحة حالياً.')}</p>
      <div class="detail-meta">${escapeHtml(a.genres || '')}</div>
      <button id="save-toggle" class="secondary-btn">${state.saved.has(a.id) ? 'إزالة من مكتبتي' : 'أضف إلى مكتبتي'}</button></div>
    </div>
    <h3 class="episode-heading">الحلقات <small>${eps.length}</small></h3>
    <div class="episode-list">${eps.length ? eps.map(([n]) => `<button class="episode-btn" data-episode="${escapeHtml(n)}">الحلقة ${escapeHtml(n)} <span>▶</span></button>`).join('') : '<p class="muted">لا توجد روابط حلقات متاحة لهذا العنوان حالياً.</p>'}</div>
    <div id="player-area"></div>`;
  $('#save-toggle').onclick = () => toggleSaved(a.id);
  document.querySelectorAll('.episode-btn').forEach(btn => btn.addEventListener('click', () => playEpisode(a, btn.dataset.episode)));
  $('#modal').classList.remove('hidden');
}
function toggleSaved(id) {
  state.saved.has(id) ? state.saved.delete(id) : state.saved.add(id);
  localStorage.setItem('animehub:saved', JSON.stringify([...state.saved]));
  renderGrid();
  if (state.activeAnime?.id === id) $('#save-toggle').textContent = state.saved.has(id) ? 'إزالة من مكتبتي' : 'أضف إلى مكتبتي';
  toast(state.saved.has(id) ? 'أضيف إلى مكتبتك' : 'أزيل من مكتبتك');
}
function playEpisode(a, number) {
  const url = a.links?.[number];
  if (!url) return;
  destroyPlayer();
  $('#player-area').innerHTML = `
    <div class="player-wrap">
      <div class="video-stage">
        <video id="video" controls controlslist="nofullscreen" playsinline autoplay></video>
        <button id="stage-full" class="stage-full" aria-label="ملء الشاشة">⛶</button>
      </div>
      <div id="video-error" class="video-error hidden" role="alert"><span></span><button id="video-retry" class="secondary-btn">إعادة المحاولة</button></div>
      <div class="subtitle-controls">
        <label class="subtitle-toggle"><input id="subtitle-enabled" type="checkbox" checked> الترجمة</label>
        <select id="subtitle-select" disabled><option value="">جارٍ البحث عن ترجمة عربية...</option></select>
        <span id="subtitle-status" role="status">يتم البحث عن الترجمات المتاحة...</span>
      </div>
      <details class="ai-settings">
        <summary>الترجمة الآلية (Gemini)</summary>
        <div class="subtitle-controls">
          <input id="api-key" type="password" autocomplete="off" placeholder="${getApiKey() ? 'المفتاح محفوظ ✓' : 'الصق مفتاح Gemini API'}">
          <button id="api-key-save" class="secondary-btn">حفظ</button>
          <button id="translate-now" class="secondary-btn" disabled>ترجم الآن</button>
          <span>يُحفظ المفتاح على هاتفك فقط. ترسل نصوص الترجمة إلى Google.</span>
        </div>
      </details>
      <div class="subtitle-controls">
        <select id="source-select"><option value="">رابط المكتبة</option></select>
        <button id="discover-retry" class="secondary-btn hidden">إعادة البحث</button>
      </div>
      <ul id="provider-status" class="provider-status"></ul>
      <p class="muted">الحلقة ${escapeHtml(number)}</p>
    </div>`;
  const video = $('#video');
  const stage = video.parentElement;
  const select = $('#subtitle-select');
  const sourceSelect = $('#source-select');
  const enabled = $('#subtitle-enabled');
  const status = $('#subtitle-status');
  const errorBox = $('#video-error');
  const retry = $('#discover-retry');
  const session = createSubtitleSession(video);
  state.subtitleSession = session;
  const tracks = [];
  const streams = [];
  let currentUrl = url;
  let userPicked = false;
  let arabicLoaded = false;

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
    const source = pickSourceTrack(tracks.filter(track => !track.machine));
    if (translating || !source) return;
    if (!getApiKey()) {
      status.textContent = 'لا توجد ترجمة عربية. أضف مفتاح Gemini لترجمتها آلياً.';
      $('.ai-settings').open = true;
      return;
    }
    translating = true;
    translateButton.disabled = true;
    const signal = state.discovery.signal;
    try {
      status.textContent = 'جارٍ تنزيل الترجمة للترجمة الآلية...';
      const partKey = cacheKey + ':part';
      const result = await translateSubtitle(await fetchSubtitle(source), {
        partial: await readSubtitle(partKey) || {},
        onBatch: done => saveSubtitle(partKey, done).catch(() => {}),
        apiKey: getApiKey(), title: a.title, signal,
        onProgress: percent => { if (alive()) status.textContent = `جارٍ الترجمة إلى العربية... ${percent}%`; }
      });
      const track = { ...result, label: 'العربية (ترجمة آلية)', language: 'ar', provider: source.provider, machine: true };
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

  function fail(message) {
    errorBox.querySelector('span').textContent = message;
    errorBox.classList.remove('hidden');
  }

  let currentReferer = DEFAULT_REFERER;

  function playSource(source, resumeAt = 0, referer = currentReferer) {
    currentUrl = source;
    currentReferer = referer;
    errorBox.classList.add('hidden');
    if (state.hls) { state.hls.destroy(); state.hls = null; }
    if (resumeAt > 0) video.addEventListener('loadedmetadata', () => { video.currentTime = resumeAt; }, { once: true });
    if (source.includes('.m3u8') && Hls.isSupported()) {
      const hls = new Hls(Capacitor.isNativePlatform() ? { loader: createNativeLoader(CapacitorHttp, referer) } : {});
      let networkRetries = 0;
      let mediaRecovered = false;
      hls.on(Hls.Events.ERROR, (_, data) => {
        if (!data.fatal) return;
        if (data.type === Hls.ErrorTypes.NETWORK_ERROR && data.details !== 'manifestLoadError' && networkRetries++ < 2) hls.startLoad();
        else if (data.type === Hls.ErrorTypes.MEDIA_ERROR && !mediaRecovered) { mediaRecovered = true; hls.recoverMediaError(); }
        else fail(`تعذر تشغيل هذا المصدر (${data.details}${data.response?.code ? ' · HTTP ' + data.response.code : ''}). اختر مصدراً آخر.`);
      });
      hls.loadSource(source);
      hls.attachMedia(video);
      state.hls = hls;
    } else {
      video.src = source;
    }
    video.play().catch(() => {});
  }

  video.addEventListener('error', () => { if (alive() && !state.hls) fail(`تعذر تشغيل هذا المصدر (video ${video.error?.code || '?'}). اختر مصدراً آخر.`); });
  $('#video-retry').addEventListener('click', () => playSource(currentUrl, video.currentTime));
  $('#stage-full').addEventListener('click', () => {
    // نكبّر الحاوية لا الفيديو حتى تبقى ترجمة ASS ظاهرة.
    if (document.fullscreenElement) document.exitFullscreen();
    else stage.requestFullscreen?.().catch(() => toast('تعذر ملء الشاشة'));
  });
  enabled.addEventListener('change', () => session.setEnabled(enabled.checked));

  async function useTrack(track) {
    status.textContent = 'جارٍ تحميل ' + track.label + '...';
    if (!await session.load(track)) return false;
    session.setEnabled(enabled.checked);
    status.textContent = `الترجمة: ${track.label} · ${track.provider} (قد يختلف التوقيت بين المصادر)`;
    return true;
  }

  select.addEventListener('change', async () => {
    userPicked = true;
    if (select.value === '') {
      session.dispose();
      status.textContent = 'الترجمة متوقفة';
      return;
    }
    try {
      await useTrack(tracks[Number(select.value)]);
    } catch (error) {
      status.textContent = error.message || 'تعذر تشغيل الترجمة';
      toast('تعذر تحميل ملف الترجمة');
    }
  });

  sourceSelect.addEventListener('change', () => {
    const stream = streams[Number(sourceSelect.value)];
    if (sourceSelect.value === '') playSource(url, video.currentTime, DEFAULT_REFERER);
    else playSource(stream.url, video.currentTime, stream.referer || DEFAULT_REFERERS[stream.provider] || '');
  });

  async function tryArabic() {
    if (arabicLoaded || userPicked) return;
    arabicLoaded = true;
    for (let index = 0; index < tracks.length && !userPicked && alive(); index += 1) {
      if (!isArabicTrack(tracks[index])) continue;
      select.value = String(index);
      try { await useTrack(tracks[index]); return; }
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
      const index = streams.push(stream) - 1;
      sourceSelect.add(new Option(`${stream.provider} · ${stream.server}`, String(index)));
    }
    if (result.tracks.length) {
      if (!tracks.length) select.options[0].textContent = 'بدون ترجمة';
      translateButton.disabled = translating;
      for (const track of result.tracks) {
        const index = tracks.push(track) - 1;
        const option = new Option(`${isArabicTrack(track) ? '★ ' : ''}${track.label} (${track.provider})`, String(index));
        select.add(option);
      }
      select.disabled = false;
      tryArabic();
    }
  }

  async function discover() {
    state.discovery?.abort();
    const controller = new AbortController();
    state.discovery = controller;
    retry.classList.add('hidden');
    tracks.length = 0;
    streams.length = 0;
    userPicked = false;
    arabicLoaded = false;
    session.dispose();
    select.innerHTML = '<option value="">جارٍ البحث...</option>';
    select.disabled = true;
    sourceSelect.length = 1;
    $('#provider-status').innerHTML = '';
    translateButton.disabled = true;
    try {
      const cached = await readSubtitle(cacheKey);
      if (!alive() || controller.signal.aborted) return;
      if (cached) {
        select.innerHTML = '<option value="">بدون ترجمة</option>';
        arabicLoaded = true;
        select.value = String(addTrack(cached, '★ ' + cached.label + ' · محفوظة'));
        await useTrack(cached);
      }
      await discoverSources(a, number, {
        signal: controller.signal,
        onStatus: message => { if (alive() && !tracks.some(t => t.machine) && !translating) status.textContent = message; },
        onUpdate: showResult
      });
      if (!alive() || controller.signal.aborted) return;
      if (!tracks.some(isArabicTrack)) {
        select.options[0].textContent = tracks.length ? 'بدون ترجمة' : 'لا توجد ترجمة';
        status.textContent = tracks.length ? 'لم نجد العربية. يمكنك اختيار ترجمة أخرى.' : 'لم نعثر على ملفات ترجمة لهذه الحلقة.';
        retry.classList.remove('hidden');
        if (tracks.length) await translate();
      }
    } catch (error) {
      if (!alive() || controller.signal.aborted) return;
      status.textContent = error.message || 'تعذر الاتصال بخدمة الترجمات';
      select.options[0].textContent = 'لا توجد ترجمة';
      retry.classList.remove('hidden');
    }
  }
  retry.addEventListener('click', discover);

  playSource(url);
  discover();
}
function destroyPlayer() {
  state.discovery?.abort();
  state.discovery = null;
  if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
  if (state.subtitleSession) { state.subtitleSession.dispose(); state.subtitleSession = null; }
  if (state.hls) { state.hls.destroy(); state.hls = null; }
}
function toast(msg) { const el=$('#toast'); el.textContent=msg; el.classList.remove('hidden'); setTimeout(()=>el.classList.add('hidden'),2200); }

$('#modal-close').onclick = () => { destroyPlayer(); $('#modal').classList.add('hidden'); $('#modal-body').innerHTML=''; };
$('#modal').addEventListener('click', e => { if (e.target.id === 'modal') $('#modal-close').click(); });
$('#search-toggle').onclick = () => { $('#search-panel').classList.toggle('hidden'); $('#search-input').focus(); };
$('#search-input').addEventListener('input', e => { state.query=e.target.value.trim().toLowerCase(); state.filtered=state.anime.filter(a => `${a.title||''} ${a.keywords||''} ${a.genres||''}`.toLowerCase().includes(state.query)); renderGrid(); });
document.querySelectorAll('.nav-item').forEach(btn => btn.addEventListener('click', () => {
  document.querySelectorAll('.nav-item').forEach(x=>x.classList.remove('active')); btn.classList.add('active');
  if (btn.dataset.tab === 'saved') { state.filtered=state.anime.filter(a=>state.saved.has(a.id)); $('#search-panel').classList.add('hidden'); }
  else if (btn.dataset.tab === 'search') { $('#search-panel').classList.remove('hidden'); $('#search-input').focus(); }
  else { state.filtered=state.anime; state.query=''; $('#search-input').value=''; $('#search-panel').classList.add('hidden'); }
  renderGrid();
}));
loadLibrary();
