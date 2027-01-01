// sources/anime4up.js — independent Anime4up episode and stream resolver.
// Reimplemented from the public re-3arabi Anime4up provider; CloudflareSolver and all
// challenge-bypass behavior are intentionally excluded (a challenge is reported, never solved).
import { createHttp, SourceError, SourceBlockedError, SourceRateLimitedError } from './http.js';
import { classifyUrl } from '../playback.js';
import { createPlayerResolver } from './anime4up-extractors.js';

const BASE = 'https://animee4up.com';
const UA = 'Mozilla/5.0 (Linux; Android 14; Mobile) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Mobile Safari/537.36';
const decode = s => String(s || '').replace(/&amp;/gi, '&').replace(/&quot;/gi, '"').replace(/&#39;|&apos;/gi, "'").replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16))).replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)));
const text = s => decode(String(s || '').replace(/<script\b[\s\S]*?<\/script>/gi, ' ').replace(/<style\b[\s\S]*?<\/style>/gi, ' ').replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
const norm = s => text(s).normalize('NFKC').toLocaleLowerCase().replace(/[\u064B-\u065F\u0670]/g, '').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
// Markers of the site's own pages; a redirect target is only adopted as the site when one is present.
const SITE_MARKER = /anime-card-themex|anime-details-title|episodesList|all-episodes-list|episode-servers|ep-comments|a4sl_media/i;
const NON_ANIME_PATH = /\/(?:episode|watch|tag|tags|category|categories|genre|anime-genre|anime-season|anime-type|anime-status|page|author|feed|wp-[a-z]+|cdn-cgi)(?:\/|$)/i;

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
const slugOf = href => { try { const last = new URL(href, 'https://x.invalid').pathname.split('/').filter(Boolean).pop() || ''; try { return decodeURIComponent(last); } catch { return last; } } catch { return ''; } };

// Episode number from (in order): "الحلقة N" / "Episode N" in the title, the same words in the slug,
// a purely numeric or "-N" trailing slug, then the last number of the title. Season digits elsewhere
// in the title or URL are not used.
export function episodeNumber(title, href) {
  const words = /(?<![\p{L}])(?:الحلقة|حلقة|episode|ep)[\s#:_-]*(\d{1,4})(?!\d)/iu;
  const t = text(title);
  const named = t.match(words);
  if (named) return Number(named[1]);
  const slug = slugOf(href || '');
  const inSlug = slug.match(words);
  if (inSlug) return Number(inSlug[1]);
  const trailing = slug.match(/(?:^|-)(\d{1,4})$/);
  if (trailing) return Number(trailing[1]);
  const numbers = t.match(/\d{1,4}/g);
  return numbers?.length ? Number(numbers[numbers.length - 1]) : null;
}

const ORDINALS = { second: 2, third: 3, fourth: 4, fifth: 5, 'الثاني': 2, 'الثالث': 3, 'الرابع': 4, 'الخامس': 5, 'السادس': 6 };
const ROMAN = { ii: 2, iii: 3, iv: 4, v: 5 };
// Season number written in a title or slug (1 when none is written).
export function seasonOf(value) {
  const t = norm(value);
  let m = t.match(/(?:season|saison|الموسم|موسم)\s*(\d{1,2})(?!\d)/u) || t.match(/(\d{1,2})(?:st|nd|rd|th)\s+season/u);
  if (m) return Number(m[1]);
  m = t.match(/(second|third|fourth|fifth)\s+season/u) || t.match(/(?:الموسم|موسم)\s*(الثاني|الثالث|الرابع|الخامس|السادس)/u);
  if (m) return ORDINALS[m[1]];
  m = t.match(/(?:^|\s)(ii|iii|iv|v)$/u);
  if (m) return ROMAN[m[1]];
  m = t.match(/[\p{L}] (\d)$/u);
  if (m && Number(m[1]) >= 2) return Number(m[1]);
  return 1;
}

function mediaKind(url) { return classifyUrl(url); }
function safeUrl(value, base, isAllowedHost) {
  try {
    const u = new URL(decode(value).replace(/\\\//g, '/'), base);
    if (u.protocol !== 'https:' || u.username || u.password) return '';
    if (isAllowedHost && !isAllowedHost(u.hostname.toLowerCase())) return '';
    return u.href;
  } catch { return ''; }
}
async function mapLimit(items, limit, fn, onItem) {
  const out = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      const value = await fn(items[i], i);
      out[i] = value;
      try { onItem?.(value, i); } catch {}
    }
  }));
  return out;
}

export function createAnime4up({ request, baseUrl = BASE }) {
  const http = createHttp(request, { userAgent: UA, finalUrlFromTransport: true });
  const players = createPlayerResolver({ http });
  const seed = new URL(baseUrl);
  // The site's live host. It starts from the configured one and follows the redirect the site itself
  // performs (the reference implementation does the same), so a domain change no longer makes every
  // link look foreign and the episode endpoint is called on the host that actually serves the page.
  const site = { origin: seed.origin, host: seed.hostname.toLowerCase() };
  const knownHosts = new Set([site.host]);
  const isSiteHost = h => [...knownHosts].some(k => h === k || h.endsWith('.' + k));
  const docHeaders = referer => ({ Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8', 'Upgrade-Insecure-Requests': '1', ...(referer ? { Referer: referer } : {}) });
  const cache = new Map();

  function adopt(reply, requested) {
    try {
      const final = new URL(reply.url || requested);
      const host = final.hostname.toLowerCase();
      if (final.protocol !== 'https:' || final.username || final.password || host === site.host) return;
      if (reply.status >= 200 && reply.status < 300 && SITE_MARKER.test(String(reply.data || '').slice(0, 400000))) {
        site.origin = final.origin; site.host = host; knownHosts.add(host);
      }
    } catch {}
  }
  async function page(url, what, referer) {
    const reply = http.requireOk(await http.get(url, { headers: docHeaders(referer || site.origin + '/') }), what);
    adopt(reply, url);
    return reply;
  }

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

  // Title without its season marker ("X 2nd Season" / "X الموسم الثاني" / "X II" -> "X"): names are
  // compared on the core title, and the season is compared separately in titleScore.
  const core = value => norm(value)
    .replace(/(?:season|saison|الموسم|موسم)\s*(?:\d{1,2}|second|third|fourth|fifth|الثاني|الثالث|الرابع|الخامس|السادس)(?![\p{L}\p{N}])/gu, ' ')
    .replace(/\d{1,2}(?:st|nd|rd|th)\s+season/gu, ' ')
    .replace(/(?:second|third|fourth|fifth)\s+season/gu, ' ')
    .replace(/\s(?:ii|iii|iv|v)$/u, ' ')
    .replace(/(\p{L})\s[2-9]$/u, '$1')
    .replace(/\s+/g, ' ').trim();
  const tokens = value => [...new Set(core(value).split(' ').filter(t => t.length > 1))];
  function baseScore(wanted, candidate, slug) {
    const a = core(wanted), b = core(candidate), c = core(String(slug || '').replace(/[-_]/g, ' '));
    if (!a) return 0;
    if (a === b || a === c) return 100;
    if (b && (b.includes(a) || a.includes(b))) return 82;
    if (c && (c.includes(a) || a.includes(c))) return 76;
    const left = tokens(wanted), right = new Set([...tokens(candidate), ...tokens(String(slug || '').replace(/[-_]/g, ' '))]);
    if (!left.length || !right.size) return 0;
    const overlap = left.filter(token => right.has(token)).length;
    const recall = overlap / left.length, precision = overlap / right.size;
    const f1 = precision + recall ? 2 * precision * recall / (precision + recall) : 0;
    return Math.round(f1 * 70 + recall * 18);
  }
  // Best score over every known title of the anime (romaji / English / native / synonyms), with a
  // penalty when the season written in the titles differs, so "X 2nd Season" never lands on "X".
  function titleScore(wantedTitles, candidate, slug) {
    let best = 0;
    for (const wanted of wantedTitles) {
      let score = baseScore(wanted, candidate, slug);
      if (score && seasonOf(wanted) !== Math.max(seasonOf(candidate), seasonOf(slug))) score -= 60;
      if (score > best) best = score;
    }
    return best;
  }

  // Search-result cards: the reference reads `div.anime-card-themex .anime-card-title h3 a`. Anchors
  // that follow an `anime-card-title` container are used first; only when the layout has no such
  // cards, every non-episode anchor is considered.
  function candidatesFrom(html, pageUrl) {
    const all = anchors(html);
    const cards = all.filter(a => String(html).slice(Math.max(0, a.index - 260), a.index).includes('anime-card-title'));
    const list = cards.length ? cards : all;
    const out = [];
    for (const a of list) {
      const href = safeUrl(a.href, pageUrl, isSiteHost);
      if (!href) continue;
      const parsed = new URL(href);
      if (parsed.pathname === '/' || NON_ANIME_PATH.test(parsed.pathname) || /\.(?:jpg|jpeg|png|webp|svg|gif)$/i.test(parsed.pathname)) continue;
      out.push({ href, title: a.title || slugOf(href).replace(/[-_]+/g, ' '), slug: slugOf(href) });
    }
    return out;
  }

  const MIN_SCORE = 50;
  async function searchAnime(titles) {
    const wanted = [...new Set((Array.isArray(titles) ? titles : [titles]).map(x => String(x || '').trim()).filter(Boolean))];
    const queries = [...new Set([...wanted, ...wanted.flatMap(searchVariants)])].slice(0, 8);
    const ranked = new Map();
    let answered = 0, lastError = null;
    for (const query of queries) {
      const url = new URL('/', site.origin);
      url.searchParams.set('s', query);
      let res;
      try { res = await page(url.href, 'بحث Anime4up'); } catch (error) {
        if (error instanceof SourceBlockedError || error instanceof SourceRateLimitedError) throw error;
        lastError = error; continue;
      }
      answered += 1;
      for (const c of candidatesFrom(String(res.data || ''), res.url || url.href)) {
        const score = titleScore(wanted, c.title, c.slug);
        if (score < MIN_SCORE) continue;
        const previous = ranked.get(c.href);
        if (!previous || score > previous.score) ranked.set(c.href, { href: c.href, score });
      }
      // A near-exact hit needs no further queries (fewer requests, less rate limiting).
      if ([...ranked.values()].some(r => r.score >= 95)) break;
    }
    if (!answered && lastError) throw lastError;
    return [...ranked.values()].sort((a, b) => b.score - a.score).slice(0, 3).map(r => r.href);
  }

  function pickEpisode(list, baseHref, ep) {
    return list.map(a => ({ ...a, url: safeUrl(a.href, baseHref, isSiteHost), number: episodeNumber(a.title, a.href) })).find(a => a.url && a.number === ep);
  }

  async function episodeFromAnimePage(animeUrl, ep) {
    const anime = await page(animeUrl, 'صفحة الأنمي');
    const animeHtml = String(anime.data || '');
    const here = anime.url || animeUrl;
    const listStart = animeHtml.search(/id=["']episodesList["']/i);
    const region = listStart >= 0 ? animeHtml.slice(listStart, listStart + 50000) : animeHtml;
    const episodeLinks = anchors(region).filter(a => /\/episode\//i.test(a.href));
    const first = animeHtml.match(/class=["'][^"']*anime-first-ep[^"']*["'][^>]*href=["']([^"']+)["']/i)?.[1]
      || animeHtml.match(/<a\b[^>]*href=["']([^"']+)["'][^>]*class=["'][^"']*anime-first-ep/i)?.[1]
      || episodeLinks[0]?.href;
    let match = pickEpisode(episodeLinks, here, ep);
    // Anime4up stores the complete episode sidebar on the first episode page.
    if (!match && first) {
      const epPage = safeUrl(first, here, isSiteHost);
      if (epPage) {
        const res = await page(epPage, 'قائمة الحلقات', here);
        const html = String(res.data || '');
        const sidebarStart = html.search(/class=["'][^"']*all-episodes-list/i);
        const sidebar = sidebarStart >= 0 ? html.slice(sidebarStart, sidebarStart + 50000) : html;
        match = pickEpisode(anchors(sidebar).filter(a => /\/episode\//i.test(a.href)), res.url || epPage, ep)
          || pickEpisode(anchors(html).filter(a => /\/episode\//i.test(a.href)), res.url || epPage, ep);
      }
    }
    return match?.url || '';
  }

  async function findEpisodeUrl(titles, episode) {
    const names = [...new Set((Array.isArray(titles) ? titles : [titles]).map(x => String(x || '').trim()).filter(Boolean))].slice(0, 6);
    const ep = Number(episode);
    if (!names.length || !Number.isInteger(ep) || ep < 1) return '';
    const key = names.map(norm).join('|') + ':' + ep;
    if (cache.has(key)) return cache.get(key);
    // The best matches are tried in order: a split-cour or duplicate entry without the episode does
    // not end the search while another candidate has it.
    for (const animeUrl of await searchAnime(names)) {
      const found = await episodeFromAnimePage(animeUrl, ep);
      if (found) { cache.set(key, found); return found; }
    }
    return '';
  }

  function requireSiteUrl(value) {
    let u;
    try { u = new URL(String(value || '').trim()); } catch { throw new SourceError('رابط غير صالح'); }
    if (u.protocol !== 'https:' || u.username || u.password || !isSiteHost(u.hostname.toLowerCase())) throw new SourceError('الرابط لا يتبع مصدر Anime4up.');
    return u.href;
  }

  async function links(episodeUrl, { onLink } = {}) {
    const start = requireSiteUrl(episodeUrl);
    const res = await page(start, 'صفحة حلقة Anime4up');
    const html = String(res.data || '');
    const finalUrl = res.url || start;
    const origin = new URL(finalUrl).origin;
    const episodeId = html.match(/id=["']ep-comments["'][^>]*data-ep=["'](\d+)["']/i)?.[1]
      || html.match(/data-ep=["'](\d+)["'][^>]*id=["']ep-comments["']/i)?.[1]
      || html.match(/\bepisodeId\s*=\s*["']?(\d+)/i)?.[1];
    const serverItems = [...html.matchAll(/<li\b([^>]*\bdata-watch[^>]*)>([\s\S]*?)<\/li>/gi)];
    if (!serverItems.length) return { links: [], notes: ['لم تظهر قائمة سيرفرات المشاهدة في صفحة الحلقة.'] };
    // Same rule as the reference: keep the URL when it already has a query, otherwise trim the trailing
    // slash first (the previous code produced ".../episode/x//?a4sl_media=1").
    const endpoint = finalUrl.includes('?') ? finalUrl.split('?')[0] + '?a4sl_media=1' : finalUrl.replace(/\/+$/, '') + '/?a4sl_media=1';
    let halted = false;

    const liveSeen = new Set();
    const outcomes = await mapLimit(serverItems.slice(0, 20), 8, async match => {
      const out = { links: [], notes: [] };
      const a = attrs(match[1]);
      const raw = (a['data-watch'] || '').trim();
      const label = text(match[2].match(/class=["'][^"']*watch-server-name[^"']*["'][^>]*>([\s\S]*?)<\//i)?.[1]) || 'Anime4up';
      if (!raw || halted) return out;
      try {
        let target = '';
        if (/^https?:\/\//i.test(raw) || raw.startsWith('//')) {
          target = safeUrl(raw, finalUrl);
          if (!target) out.notes.push(label + ': رابط السيرفر غير مشفّر (HTTP) فتم تجاهله.');
        } else {
          if (!episodeId) { out.notes.push(label + ': لم أجد رقم الحلقة اللازم لحل السيرفر.'); return out; }
          const body = new URLSearchParams({ ep: episodeId, kind: 'watch', id: raw }).toString();
          const response = await http.post(endpoint, {
            headers: { Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8', 'X-Requested-With': 'XMLHttpRequest', Origin: origin, Referer: finalUrl },
            body
          });
          if (response.status === 429) { halted = true; out.notes.push('Anime4up يحدّ الطلبات حاليًا (HTTP 429).'); return out; }
          if (response.status < 200 || response.status > 299) { out.notes.push(label + ': تعذر حل السيرفر (HTTP ' + response.status + ').'); return out; }
          let play = '';
          try { const json = typeof response.data === 'object' && response.data ? response.data : JSON.parse(response.data); play = json?.play || ''; } catch {}
          target = play ? safeUrl(play, finalUrl) : '';
          if (!target) { out.notes.push(label + (play ? ': رابط السيرفر غير مشفّر (HTTP) فتم تجاهله.' : ': لم يُرجع الموقع رابط تشغيل لهذا السيرفر.')); return out; }
        }
        if (!target) return out;
        if (/(^|\.)mega\.(nz|co\.nz)$/.test(new URL(target).hostname.toLowerCase())) {
          out.links.push({ label, url: target, kind: 'embed', quality: null, headers: { Referer: finalUrl }, serverCode: 'MEGA' });
          return out;
        }
        const resolved = await players.resolve(target, { label, referer: finalUrl });
        for (const link of resolved.links) out.links.push({ ...link, kind: link.kind === 'embed' ? mediaKind(link.url) : link.kind });
        out.notes.push(...resolved.notes);
      } catch (error) {
        if (error instanceof SourceBlockedError || error instanceof SourceRateLimitedError) halted = halted || error instanceof SourceRateLimitedError;
        out.notes.push(label + ': ' + (error.message || 'تعذر استخراج رابط التشغيل.'));
      }
      return out;
    }, outcome => {
      for (const link of outcome.links) {
        if (liveSeen.has(link.url)) continue;
        liveSeen.add(link.url);
        try { onLink?.(link); } catch {}
      }
    });

    const found = [], notes = [], seen = new Set();
    for (const o of outcomes) {
      for (const link of o.links) { if (seen.has(link.url)) continue; seen.add(link.url); found.push(link); }
      notes.push(...o.notes);
    }
    return { links: found, notes };
  }

  async function resolveServer(target, { label = 'Anime4up', referer = '' } = {}) {
    const safe = safeUrl(target, referer || site.origin);
    if (!safe) return { links: [], notes: [label + ': رابط السيرفر غير صالح أو غير مشفّر.'] };
    let host = '';
    try { host = new URL(safe).hostname.toLowerCase(); } catch {}
    if (/(^|\\.)mega\\.(nz|co\\.nz)$/.test(host)) {
      return { links: [{ label, url: safe, kind: 'embed', quality: null, headers: referer ? { Referer: referer } : {}, serverCode: 'MEGA' }], notes: [] };
    }
    return players.resolve(safe, { label, referer });
  }

  return { id: 'anime4up', findEpisodeUrl, links, resolveServer };
}
