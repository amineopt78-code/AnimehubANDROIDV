import './characters.css';
import { fetchCharacters, sortCharactersByFavorites } from './characters-api.js';

const $ = selector => document.querySelector(selector);
const FAVORITES_KEY = 'animezenkora:favorite-characters:v1';
const CACHE_TTL = 30 * 60 * 1000;
const state = {
  items: [],
  page: 1,
  hasNext: false,
  query: '',
  favoritesOnly: false,
  favorites: readFavorites(),
  request: null,
  debounce: 0,
  cache: new Map()
};

function readFavorites() {
  try {
    const value = JSON.parse(localStorage.getItem(FAVORITES_KEY) || '[]');
    return new Set(Array.isArray(value) ? value.map(String) : []);
  } catch { return new Set(); }
}
function saveFavorites() {
  try { localStorage.setItem(FAVORITES_KEY, JSON.stringify([...state.favorites])); }
  catch { showMessage('تعذر حفظ المفضلة على هذا الجهاز.'); }
}
function escapeHtml(value = '') {
  return String(value).replace(/[&<>"']/g, char => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  })[char]);
}
function characterId(character) { return String(character?.mal_id || ''); }
function characterImage(character) {
  return character?.images?.webp?.image_url || character?.images?.jpg?.image_url || '';
}
function favoritesCount(character) {
  return Math.max(0, Number(character?.favorites) || 0);
}
function showMessage(message, kind = 'info') {
  const box = $('#characters-message');
  if (!box) return;
  box.textContent = message;
  box.className = 'characters-message ' + kind;
  box.classList.remove('hidden');
}
function hideMessage() {
  const box = $('#characters-message');
  if (box) box.classList.add('hidden');
}
function visibleItems() {
  const sorted = sortCharactersByFavorites(state.items);
  return state.favoritesOnly
    ? sorted.filter(character => state.favorites.has(characterId(character)))
    : sorted;
}
function render() {
  const list = visibleItems();
  const grid = $('#characters-grid');
  if (!grid) return;
  if (!list.length) {
    grid.innerHTML = state.favoritesOnly
      ? '<div class="characters-empty">لم تضف أي شخصية إلى مفضلتك بعد.</div>'
      : '<div class="characters-empty">لم يتم العثور على شخصيات.</div>';
  } else {
    grid.innerHTML = list.map(character => {
      const id = characterId(character);
      const image = characterImage(character);
      const anime = (character?.anime || []).slice(0, 2).map(item => item?.anime?.title).filter(Boolean);
      const favorite = state.favorites.has(id);
      return `<article class="character-card">
        <div class="character-picture">
          ${image ? `<img src="${escapeHtml(image)}" alt="" loading="lazy">` : '<div class="character-placeholder">AZ</div>'}
        </div>
        <div class="character-info">
          <h3 dir="auto">${escapeHtml(character?.name || 'شخصية بدون اسم')}</h3>
          ${character?.name_kanji ? `<p class="character-kanji" dir="auto">${escapeHtml(character.name_kanji)}</p>` : ''}
          ${anime.length ? `<p class="character-anime" dir="auto">${escapeHtml(anime.join(' · '))}</p>` : ''}
          <span class="character-mal-count">♥ ${favoritesCount(character).toLocaleString('en-US')} <small>مفضلة على MyAnimeList</small></span>
        </div>
        <button class="character-heart${favorite ? ' active' : ''}" type="button"
          data-favorite-id="${escapeHtml(id)}" aria-label="${favorite ? 'إزالة من المفضلة' : 'إضافة إلى المفضلة'}"
          aria-pressed="${favorite ? 'true' : 'false'}">${favorite ? '♥' : '♡'}</button>
        ${character?.url ? `<a class="character-mal-link" href="${escapeHtml(character.url)}" target="_blank" rel="noopener noreferrer">MyAnimeList ↗</a>` : ''}
      </article>`;
    }).join('');
  }
  const count = $('#characters-count');
  if (count) count.textContent = state.favoritesOnly
    ? state.favorites.size.toLocaleString('en-US') + ' مفضلة'
    : (state.items.length ? state.items.length.toLocaleString('en-US') + ' شخصية' : '');
  const more = $('#characters-more');
  if (more) more.classList.toggle('hidden', state.favoritesOnly || !state.hasNext || !state.items.length);
  document.querySelectorAll('[data-favorite-id]').forEach(button => {
    button.addEventListener('click', () => toggleFavorite(button.dataset.favoriteId));
  });
}
function toggleFavorite(id) {
  if (!id) return;
  if (state.favorites.has(id)) state.favorites.delete(id);
  else state.favorites.add(id);
  saveFavorites();
  render();
}
function setMode(favoritesOnly) {
  state.favoritesOnly = favoritesOnly;
  $('#characters-all')?.classList.toggle('active', !favoritesOnly);
  $('#characters-favorites')?.classList.toggle('active', favoritesOnly);
  render();
}
function cacheKey(query, page) { return String(query).toLowerCase() + '|' + page; }
async function loadCharacters({ reset = true } = {}) {
  if (state.favoritesOnly) return;
  if (reset) {
    state.page = 1;
    state.items = [];
    state.hasNext = false;
  }
  state.request?.abort();
  const controller = new AbortController();
  state.request = controller;
  const page = reset ? 1 : state.page + 1;
  const key = cacheKey(state.query, page);
  const cached = state.cache.get(key);
  if (cached && Date.now() - cached.at < CACHE_TTL) {
    state.items = reset ? cached.items : [...state.items, ...cached.items];
    state.page = page;
    state.hasNext = Boolean(cached.hasNext);
    hideMessage();
    render();
    return;
  }
  showMessage(reset ? 'جارٍ تحميل الشخصيات من MyAnimeList...' : 'جارٍ تحميل المزيد...', 'loading');
  try {
    const result = await fetchCharacters(state.query, { page, signal: controller.signal });
    if (controller.signal.aborted || state.request !== controller) return;
    const fresh = result.items.filter(item => item && characterId(item));
    state.items = reset ? fresh : sortCharactersByFavorites([
      ...state.items,
      ...fresh.filter(item => !state.items.some(old => characterId(old) === characterId(item)))
    ]);
    state.page = page;
    state.hasNext = Boolean(result.pagination?.has_next_page);
    state.cache.set(key, { at: Date.now(), items: fresh, hasNext: state.hasNext });
    hideMessage();
    render();
    if (!fresh.length && reset) showMessage('لم نجد نتائج. جرّب اسماً آخر.', 'empty');
  } catch (error) {
    if (controller.signal.aborted || state.request !== controller) return;
    showMessage('تعذر تحميل الشخصيات من MyAnimeList. تحقق من الاتصال ثم أعد المحاولة.', 'error');
    const retry = document.createElement('button');
    retry.type = 'button';
    retry.className = 'characters-retry';
    retry.textContent = 'إعادة المحاولة';
    retry.addEventListener('click', () => loadCharacters({ reset: true }));
    $('#characters-message')?.append(retry);
  }
}
function renderCharactersPage() {
  const content = $('#extra-content');
  if (!content) return;
  content.innerHTML = `
    <section class="characters-page" dir="rtl">
      <div class="characters-intro">
        <span>MYANIMELIST CHARACTERS</span>
        <h3>اكتشف شخصيات الأنمي</h3>
        <p>ابحث عن شخصيتك المفضلة، واحفظها بقلب لتجدها لاحقاً.</p>
      </div>
      <label class="characters-search-wrap">
        <span aria-hidden="true">⌕</span>
        <input id="characters-search" type="search" placeholder="ابحث عن أي شخصية..." autocomplete="off">
      </label>
      <div class="characters-toolbar">
        <div class="characters-tabs">
          <button id="characters-all" class="characters-tab active" type="button">الأكثر شعبية</button>
          <button id="characters-favorites" class="characters-tab" type="button">♥ مفضلتي</button>
        </div>
        <span id="characters-count"></span>
      </div>
      <div id="characters-message" class="characters-message hidden" role="status"></div>
      <div id="characters-grid" class="characters-grid"></div>
      <button id="characters-more" class="characters-more hidden" type="button">تحميل المزيد</button>
      <p class="characters-attribution">البيانات والصور من MyAnimeList عبر Jikan API.</p>
    </section>`;
  $('#characters-search').value = state.query;
  $('#characters-search').addEventListener('input', event => {
    state.query = event.target.value.trim();
    clearTimeout(state.debounce);
    state.debounce = setTimeout(() => {
      setMode(false);
      loadCharacters({ reset: true });
    }, 600);
  });
  $('#characters-all').addEventListener('click', () => setMode(false));
  $('#characters-favorites').addEventListener('click', () => setMode(true));
  $('#characters-more').addEventListener('click', () => loadCharacters({ reset: false }));
  setMode(state.favoritesOnly);
  if (!state.items.length && !state.favoritesOnly) loadCharacters({ reset: true });
  else render();
}
function openCharactersPage() {
  $('#side-drawer')?.classList.remove('open');
  $('#side-drawer')?.setAttribute('aria-hidden', 'true');
  $('#menu-toggle')?.setAttribute('aria-expanded', 'false');
  $('#drawer-backdrop')?.classList.add('hidden');
  document.querySelectorAll('.drawer-item').forEach(item =>
    item.classList.toggle('active', item.dataset.page === 'characters'));
  $('#schedule-panel')?.classList.add('hidden');
  $('#catalog-panel')?.classList.add('hidden');
  $('#home-rows')?.classList.add('hidden');
  $('#continue')?.classList.add('hidden');
  $('#search-panel')?.classList.add('hidden');
  $('#extra-page')?.classList.remove('hidden');
  $('#extra-title').textContent = 'الشخصيات';
  renderCharactersPage();
  window.scrollTo({ top: 0, behavior: 'smooth' });
}

// Capture this destination before the app's generic drawer handler displays its placeholder.
document.addEventListener('click', event => {
  const item = event.target.closest?.('.drawer-item[data-page="characters"]');
  if (!item) return;
  event.preventDefault();
  event.stopPropagation();
  event.stopImmediatePropagation();
  openCharactersPage();
}, true);
