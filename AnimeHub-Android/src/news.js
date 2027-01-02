import './news.css';

const API = 'https://animehub-cache.amineopt12.workers.dev/v1/news';
const $ = selector => document.querySelector(selector);
let request = null;
let lastItems = [];

function escapeHtml(value = '') {
  return String(value).replace(/[&<>"']/g, char => ({ '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;' }[char]));
}
function formatDate(value) {
  const date = new Date(value);
  if (!value || Number.isNaN(date.getTime())) return 'تاريخ النشر غير متاح';
  return new Intl.DateTimeFormat('ar-DZ', { dateStyle: 'medium', timeStyle: 'short' }).format(date);
}
function render(items) {
  lastItems = [...items].sort((a,b) => (Date.parse(b.publishedAt)||0) - (Date.parse(a.publishedAt)||0));
  const list = $('#crunchy-news-list');
  if (!list) return;
  list.innerHTML = lastItems.map(item => `
    <article class="crunchy-news-card">
      <a class="crunchy-news-image" href="${escapeHtml(item.url)}" target="_blank" rel="noopener noreferrer">
        ${item.image ? `<img src="${escapeHtml(item.image)}" alt="" loading="lazy" referrerpolicy="no-referrer">` : '<span>CRUNCHYROLL NEWS</span>'}
      </a>
      <div class="crunchy-news-copy">
        <span class="crunchy-news-source">CRUNCHYROLL NEWS</span>
        <h3><a href="${escapeHtml(item.url)}" target="_blank" rel="noopener noreferrer">${escapeHtml(item.titleAr || item.title)}</a></h3>
        <time>${escapeHtml(formatDate(item.publishedAt))}</time>
        <a class="crunchy-news-read" href="${escapeHtml(item.url)}" target="_blank" rel="noopener noreferrer">اقرأ الخبر من المصدر ↗</a>
      </div>
    </article>`).join('');
  $('#crunchy-news-count').textContent = lastItems.length + ' خبر';
  $('#crunchy-news-status').textContent = 'مرتبة من الأحدث إلى الأقدم';
}
async function loadNews() {
  request?.abort();
  request = new AbortController();
  const list = $('#crunchy-news-list');
  if (!list) return;
  $('#crunchy-news-status').textContent = 'جارٍ جلب آخر أخبار Crunchyroll...';
  if (!lastItems.length) list.innerHTML = '<div class="news-loading">جارٍ تحميل الأخبار...</div>';
  try {
    const response = await fetch(API, { headers: { Accept: 'application/json' }, signal: request.signal, cache: 'no-store' });
    const data = await response.json().catch(() => ({}));
    if (!response.ok || !Array.isArray(data.items)) throw new Error(data.error || 'تعذر تحميل الأخبار');
    render(data.items);
  } catch (error) {
    if (error.name === 'AbortError') return;
    $('#crunchy-news-status').textContent = 'تعذر تحديث الأخبار';
    if (!lastItems.length) list.innerHTML = `<div class="news-error">${escapeHtml(error.message || 'تعذر الاتصال بمصدر الأخبار')}<button id="crunchy-news-retry" type="button">إعادة المحاولة</button></div>`;
    $('#crunchy-news-retry')?.addEventListener('click', loadNews);
  }
}
function openNewsPage() {
  $('#side-drawer')?.classList.remove('open');
  $('#side-drawer')?.setAttribute('aria-hidden', 'true');
  $('#menu-toggle')?.setAttribute('aria-expanded', 'false');
  $('#drawer-backdrop')?.classList.add('hidden');
  document.querySelectorAll('.drawer-item').forEach(item => item.classList.toggle('active', item.dataset.page === 'news'));
  ['schedule-panel','catalog-panel','home-rows','continue','search-panel'].forEach(id => $('#'+id)?.classList.add('hidden'));
  $('#extra-page')?.classList.remove('hidden');
  $('#extra-title').textContent = 'أخبار الأنمي';
  $('#extra-content').innerHTML = `
    <section class="crunchy-news-page" dir="rtl">
      <header class="crunchy-news-header">
        <div><span>OFFICIAL SOURCE</span><h2>آخر أخبار Crunchyroll</h2><p>أخبار وإعلانات الأنمي مرتبة من الأحدث إلى الأقدم.</p></div>
        <button id="crunchy-news-refresh" type="button">تحديث ↻</button>
      </header>
      <div class="crunchy-news-toolbar"><span id="crunchy-news-status">جارٍ التحميل...</span><span id="crunchy-news-count"></span></div>
      <div id="crunchy-news-list" class="crunchy-news-list"></div>
      <a class="crunchy-news-official" href="https://www.crunchyroll.com/news/" target="_blank" rel="noopener noreferrer">زيارة Crunchyroll News الرسمي ↗</a>
    </section>`;
  $('#crunchy-news-refresh').addEventListener('click', loadNews);
  loadNews();
  window.scrollTo({ top: 0, behavior: 'smooth' });
}
document.addEventListener('click', event => {
  const item = event.target.closest?.('.drawer-item[data-page="news"]');
  if (!item) return;
  event.preventDefault();
  event.stopPropagation();
  event.stopImmediatePropagation();
  openNewsPage();
}, true);
