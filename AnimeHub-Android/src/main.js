import './style.css';
import Hls from 'hls.js';
import { discoverEpisodeSubtitles } from './anivexa.js';
import { createSubtitleSession } from './subtitles.js';

const LIBRARY_URL = 'https://raw.githubusercontent.com/amineopt78-code/Amine./main/library.json';
const readSaved = () => { try { const value = JSON.parse(localStorage.getItem('animehub:saved') || '[]'); return new Set(Array.isArray(value) ? value : []); } catch { return new Set(); } };
const state = { anime: [], filtered: [], saved: readSaved(), query: '', activeAnime: null, hls: null, subtitleSession: null, subtitleTracks: [] };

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
        <video id="video" controls playsinline autoplay></video>
        <canvas id="ass-canvas" class="ass-canvas" aria-hidden="true"></canvas>
      </div>
      <div class="subtitle-controls">
        <label class="subtitle-toggle"><input id="subtitle-enabled" type="checkbox" checked> الترجمة</label>
        <select id="subtitle-select" disabled><option value="">جارٍ البحث عن ترجمة عربية...</option></select>
        <span id="subtitle-status" role="status">يتم البحث عن الترجمات المتاحة...</span>
      </div>
      <p class="muted">الحلقة ${escapeHtml(number)}</p>
    </div>`;
  const video = $('#video');
  const canvas = $('#ass-canvas');
  const select = $('#subtitle-select');
  const enabled = $('#subtitle-enabled');
  const status = $('#subtitle-status');
  const session = createSubtitleSession(video, canvas);
  state.subtitleSession = session;
  state.subtitleTracks = [];

  enabled.addEventListener('change', () => session.setEnabled(enabled.checked));
  select.addEventListener('change', async () => {
    if (select.value === '') {
      session.dispose();
      status.textContent = 'الترجمة متوقفة';
      return;
    }
    const track = state.subtitleTracks[Number(select.value)];
    if (!track) return;
    status.textContent = 'جارٍ تحميل ' + track.label + '...';
    try {
      await session.load(track);
      session.setEnabled(enabled.checked);
      status.textContent = 'الترجمة: ' + track.label + ' · ' + track.format.toUpperCase();
    } catch (error) {
      status.textContent = error.message || 'تعذر تشغيل الترجمة';
      toast('تعذر تحميل ملف الترجمة');
    }
  });

  if (url.includes('.m3u8')) {
    if (video.canPlayType('application/vnd.apple.mpegurl')) {
      video.src = url;
    } else if (Hls.isSupported()) {
      state.hls = new Hls();
      state.hls.loadSource(url);
      state.hls.attachMedia(video);
    } else {
      toast('هذا الجهاز لا يدعم تشغيل مصدر الفيديو.');
    }
  } else {
    video.src = url;
  }
  video.play().catch(() => {});

  discoverEpisodeSubtitles(a, number, url, message => {
    if (state.activeAnime?.id === a.id && $('#video') === video && $('#subtitle-status')) {
      status.textContent = message;
    }
  }).then(async result => {
    if (state.activeAnime?.id !== a.id || $('#video') !== video) return;
    state.subtitleTracks = result.tracks || [];
    select.innerHTML = '<option value="">بدون ترجمة</option>' +
      state.subtitleTracks.map((track, index) =>
        `<option value="${index}">${escapeHtml(track.label)} (${escapeHtml(track.provider)} · ${escapeHtml(track.format)})</option>`
      ).join('');
    select.disabled = !state.subtitleTracks.length;
    const chosen = result.selected;
    if (chosen) {
      const index = state.subtitleTracks.indexOf(chosen);
      select.value = String(index);
      try {
        await session.load(chosen);
        session.setEnabled(enabled.checked);
        status.textContent = 'تم اختيار الترجمة العربية تلقائياً · ' + chosen.provider;
      } catch (error) {
        status.textContent = error.message || 'تعذر تشغيل الترجمة العربية';
      }
    } else if (state.subtitleTracks.length) {
      status.textContent = 'لم نجد العربية. يمكنك اختيار ترجمة أخرى يدوياً.';
    } else {
      status.textContent = 'لم نعثر على ملفات ترجمة لهذا المصدر.';
    }
  }).catch(error => {
    if (state.activeAnime?.id === a.id && $('#video') === video && $('#subtitle-status')) {
      status.textContent = error.message || 'تعذر الاتصال بخدمة الترجمات';
    }
  });
}
function destroyPlayer() {
  if (state.subtitleSession) { state.subtitleSession.dispose(); state.subtitleSession = null; }
  state.subtitleTracks = [];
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
