// sources/anime4up.js — independent Anime4up episode and stream resolver.
// Reimplemented from the public re-3arabi Anime4up provider; CloudflareSolver and all
// challenge-bypass behavior are intentionally excluded.
import { createHttp, requireHost, SourceError } from './http.js';
import { classifyUrl } from '../playback.js';

const BASE = 'https://w1.anime4up.rest';
const UA = 'Mozilla/5.0 (Linux; Android 14; Mobile) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Mobile Safari/537.36';
const decode = s => String(s || '').replace(/&amp;/gi, '&').replace(/&quot;/gi, '"').replace(/&#39;|&apos;/gi, "'").replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16))).replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)));
const text = s => decode(String(s || '').replace(/<script\b[\s\S]*?<\/script>/gi, ' ').replace(/<style\b[\s\S]*?<\/style>/gi, ' ').replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
const norm = s => text(s).normalize('NFKC').toLocaleLowerCase().replace(/[\u064B-\u065F\u0670]/g, '').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
function attrs(s) {
  const out = {};
  for (const m of String(s || '').matchAll(/([a-zA-Z_:][-a-zA-Z0-9_:.]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/g)) out[m[1].toLowerCase()] = decode(m[2] ?? m[3] ?? m[4] ?? '');
  return out;
}
function anchors(html) {
  const out = [];
  for (const m of String(html || '').matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a>/gi)) {
    const a = attrs(m[1]);
    if (a.href) out.push({ href: a.href, title: text(m[2]) || a.title || a.alt || '', className: a.class || '', index: m.index });
  }
  return out;
}
function episodeNumber(value) {
  const s = text(value);
  const named = s.match(/(?:الحلقة|episode|ep)\s*#?\s*(\d{1,4})/i);
  if (named) return Number(named[1]);
  try {
    const pathParts = new URL(s).pathname.split('/').filter(Boolean);
    const last = pathParts[pathParts.length - 1];
    if (/^\d{1,4}$/.test(last || '')) return Number(last);
  } catch {}
  const numbers = s.match(/\d{1,4}/g);
  return numbers?.length ? Number(numbers[numbers.length - 1]) : null;
}
function mediaKind(url) {
  const kind = classifyUrl(url);
  return kind === 'embed' ? 'embed' : kind;
}
function safeUrl(value, base, allowedHosts) {
  try {
    const u = new URL(decode(value).replace(/\\\//g, '/'), base);
    if (u.protocol !== 'https:' || u.username || u.password) return '';
    if (allowedHosts && !allowedHosts.some(h => u.hostname === h || u.hostname.endsWith('.' + h))) return '';
    return u.href;
  } catch { return ''; }
}

export function createAnime4up({ request, baseUrl = BASE }) {
  const http = createHttp(request, { userAgent: UA });
  const base = new URL(baseUrl).origin;
  const baseHost = 'anime4up.rest';
  const docHeaders = referer => ({ Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8', 'Upgrade-Insecure-Requests': '1', ...(referer ? { Referer: referer } : {}) });
  const cache = new Map();

  function searchVariants(value) {
    const original = String(value || '').trim();
    if (!original) return [];
    const variants = [original];
    // AniList titles often include a subtitle or season suffix that Anime4up omits.
    const withoutSubtitle = original.split(/\s*[:：|]\s*/)[0].trim();
    if (withoutSubtitle.length >= 4 && withoutSubtitle !== original) variants.push(withoutSubtitle);
    const withoutSeason = original
      .replace(/\s*[-:：]?\s*(?:season|saison|الموسم)\s*(?:[0-9一二三四五六七八九]+|ii|iii|iv|v)?\s*$/i, '')
      .replace(/\s+(?:2nd|3rd|4th|5th)\s+season\s*$/i, '').trim();
    if (withoutSeason.length >= 4 && withoutSeason !== original) variants.push(withoutSeason);
    return [...new Set(variants)];
  }

  function titleScore(wanted, candidate, slug) {
    const a = norm(wanted), b = norm(candidate), c = norm(String(slug || '').replace(/[-_]/g, ' '));
    if (!a) return 0;
    if (a === b || a === c) return 100;
    if (b.includes(a) || a.includes(b)) return 82;
    if (c.includes(a) || a.includes(c)) return 76;
    const tokens = value => [...new Set(norm(value).split(' ').filter(t => t.length > 1))];
    const left = tokens(wanted), right = new Set([...tokens(candidate), ...tokens(String(slug || '').replace(/[-_]/g, ' '))]);
    if (!left.length || !right.size) return 0;
    const overlap = left.filter(token => right.has(token)).length;
    const recall = overlap / left.length;
    const precision = overlap / right.size;
    const f1 = precision + recall ? 2 * precision * recall / (precision + recall) : 0;
    return Math.round(f1 * 70 + recall * 18);
  }

  async function searchAnime(titles) {
    const queries = [...new Set((Array.isArray(titles) ? titles : [titles])
      .flatMap(searchVariants).filter(Boolean))].slice(0, 18);
    const ranked = new Map();
    for (const query of queries) {
      const url = new URL('/', base);
      url.searchParams.set('s', query);
      const res = http.requireOk(await http.get(url.href, { headers: docHeaders(base + '/') }), 'بحث Anime4up');
      const html = String(res.data || '');
      for (const a of anchors(html)) {
        const href = safeUrl(a.href, res.url || url.href, [baseHost]);
        if (!href) continue;
        const parsed = new URL(href);
        const path = parsed.pathname.toLowerCase();
        if (/\/(?:episode|watch)\//.test(path) || path === '/' || /\.(?:jpg|jpeg|png|webp|svg)$/i.test(path)) continue;
        // Anime4up changes its card markup between theme versions. Treat card
        // classes as a ranking hint, never as a hard requirement.
        const context = html.slice(Math.max(0, a.index - 2200), Math.min(html.length, a.index + 900));
        const cardTitle = context.match(/class=["'][^"']*anime-card-title[^"']*["'][^>]*>[\\s\\S]{0,900}?<h3[^>]*>\\s*<a[^>]*>([\\s\\S]*?)<\\/a>/i)?.[1];
        const candidateTitle = text(cardTitle) || a.title || parsed.pathname.split('/').filter(Boolean).pop().replace(/[-_]+/g, ' ');
        const score = Math.max(titleScore(query, candidateTitle, parsed.pathname), titleScore(query, a.title, parsed.pathname));
        if (score < 35) continue;
        const previous = ranked.get(href);
        const adjusted = score + (/anime-card-themex|anime-card-title/i.test(context) ? 8 : 0);
      }
    }
    return [...ranked.values()].sort((a, b) => b.score - a.score)[0]?.href || '';
  }

  async function findEpisodeUrl(titles, episode) {
    const names = [...new Set((Array.isArray(titles) ? titles : [titles]).map(x => String(x || '').trim()).filter(Boolean))].slice(0, 6);
    const ep = Number(episode);
    if (!names.length || !Number.isInteger(ep) || ep < 1) return '';
    const key = names.map(norm).join('|') + ':' + ep;
    if (cache.has(key)) return cache.get(key);
    const animeUrl = await searchAnime(names);
    if (!animeUrl) { cache.set(key, ''); return ''; }
    const anime = http.requireOk(await http.get(animeUrl, { headers: docHeaders(base + '/') }), 'صفحة الأنمي');
    const animeHtml = String(anime.data || '');
    const listStart = animeHtml.search(/id=["']episodesList["']/i);
    const episodeRegion = listStart >= 0 ? animeHtml.slice(listStart, listStart + 50000) : animeHtml;
    let episodeLinks = anchors(episodeRegion).filter(a => /\\/episode\\//i.test(a.href));
    const first = animeHtml.match(/class=["'][^"']*anime-first-ep[^"']*["'][^>]*href=["']([^"']+)["']/i)?.[1]
      || animeHtml.match(/<a\\b[^>]*href=["']([^"']+)["'][^>]*class=["'][^"']*anime-first-ep/i)?.[1]
      || episodeLinks[0]?.href;
    const pickEpisode = list => list.map(a => ({
      ...a, url: safeUrl(a.href, animeUrl, [baseHost]), number: episodeNumber(a.title + ' ' + a.href)
    })).find(a => a.url && a.number === ep);
    let match = pickEpisode(episodeLinks);
    // Anime4up stores the complete episode sidebar on the first episode page.
    // Use it when the anime detail page only exposes a first/featured episode link.
    if (!match && first) {
      const epPage = safeUrl(first, animeUrl, [baseHost]);
      if (epPage) {
        const page = http.requireOk(await http.get(epPage, { headers: docHeaders(animeUrl) }), 'قائمة الحلقات');
        const pageHtml = String(page.data || '');
        const sidebarStart = pageHtml.search(/class=["'][^"']*all-episodes-list/i);
        const sidebarRegion = sidebarStart >= 0 ? pageHtml.slice(sidebarStart, sidebarStart + 50000) : pageHtml;
        const listed = anchors(sidebarRegion).filter(a => /\\/episode\\//i.test(a.href));
        match = pickEpisode(listed);
        if (!match) match = pickEpisode(anchors(pageHtml).filter(a => /\\/episode\\//i.test(a.href)));
      }
    }
    const result = match?.url || '';
    cache.set(key, result);
    return result;
  }

  async function links(episodeUrl) {
    const start = requireHost(episodeUrl, baseHost);
    const page = http.requireOk(await http.get(start, { headers: docHeaders(base + '/') }), 'صفحة حلقة Anime4up');
    const finalUrl = page.url || start;
    const origin = new URL(finalUrl).origin;
    const episodeId = page.data.match(/id=["']ep-comments["'][^>]*data-ep=["'](\d+)["']/i)?.[1]
      || page.data.match(/data-ep=["'](\d+)["'][^>]*id=["']ep-comments["']/i)?.[1]
      || page.data.match(/\bepisodeId\s*=\s*["']?(\d+)/i)?.[1];
    if (!episodeId) throw new SourceError('لم أجد رقم الحلقة في صفحة Anime4up.');
    const serverItems = [...String(page.data).matchAll(/<li\b([^>]*\bdata-watch[^>]*)>([\s\S]*?)<\/li>/gi)];
    if (!serverItems.length) return { links: [], notes: ['لم تظهر قائمة سيرفرات المشاهدة في صفحة الحلقة.'] };
    const endpoint = finalUrl.split('?')[0] + (finalUrl.includes('?') ? '?a4sl_media=1' : '/?a4sl_media=1');
    const links = [], notes = [], seen = new Set();
    for (const match of serverItems.slice(0, 12)) {
      const a = attrs(match[1]);
      const raw = a['data-watch'] || '';
      const label = text(match[2].match(/class=["'][^"']*watch-server-name[^"']*["'][^>]*>([\s\S]*?)<\//i)?.[1]) || 'Anime4up';
      if (!raw) continue;
      let target = safeUrl(raw, finalUrl);
      if (!/^https?:\/\//i.test(raw)) {
        const body = new URLSearchParams({ ep: episodeId, kind: 'watch', id: raw }).toString();
        const response = await http.post(endpoint, {
          headers: { Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8', 'X-Requested-With': 'XMLHttpRequest', Origin: origin, Referer: finalUrl },
          body
        });
        if (response.status === 429) { notes.push('Anime4up يحدّ الطلبات حاليًا (HTTP 429).'); break; }
        if (response.status < 200 || response.status > 299) { notes.push(label + ': تعذر حل السيرفر (HTTP ' + response.status + ').'); continue; }
        try { target = safeUrl(JSON.parse(response.data)?.play, finalUrl); } catch {}
      }
      if (!target || seen.has(target)) continue;
      seen.add(target);
      const host = new URL(target).hostname.toLowerCase();
      if (/mega\.(nz|co\.nz)$/.test(host)) {
        links.push({ label, url: target, kind: 'embed', quality: null, headers: { Referer: finalUrl }, serverCode: 'MEGA' });
        continue;
      }
      const path = new URL(target).pathname.toLowerCase();
      if (/\.(m3u8|mp4|webm|m4v)(?:$|\/)/.test(path)) {
        links.push({ label, url: target, kind: mediaKind(target), quality: null, headers: { Referer: finalUrl }, serverCode: 'ANIME4UP' });
        continue;
      }
      // The source's VnxPlayer variant exposes its actual HLS URL in the page script.
      try {
        const embed = http.requireOk(await http.get(target, { headers: docHeaders(finalUrl) }), 'صفحة مشغّل ' + label);
        const stream = String(embed.data).match(/\blet\s+streamUrl\s*=\s*["']([^"']+)["']/i)?.[1]
          || String(embed.data).match(/["'](?:file|src)["']\s*:\s*["']([^"']+\.m3u8[^"']*)["']/i)?.[1];
        const resolved = stream ? safeUrl(stream, target) : '';
        if (resolved && /\.(m3u8|mp4|webm)(?:$|[?#])/i.test(resolved)) {
          const playerOrigin = new URL(target).origin;
          links.push({ label, url: resolved, kind: mediaKind(resolved), quality: null, headers: { Referer: playerOrigin + '/', Origin: playerOrigin, 'User-Agent': UA }, serverCode: 'ANIME4UP' });
        } else notes.push(label + ': رابط مشغّل خارجي يحتاج مستخرجًا غير متوفر بعد.');
      } catch (error) { notes.push(label + ': ' + (error.message || 'تعذر استخراج رابط التشغيل.')); }
    }
    return { links, notes };
  }

  return { id: 'anime4up', findEpisodeUrl, links };
}
