const MEDIAFIRE_PAGE_HOSTS = new Set(['mediafire.com', 'www.mediafire.com', 'm.mediafire.com']);
const DIRECT_HOST = /^download\d+\.mediafire\.com$/i;

function parseTrustedUrl(value, base) {
  if (typeof value !== 'string' || !value.trim()) return null;
  const raw = value.trim();
  try {
    const url = new URL(raw.startsWith('//') ? 'https:' + raw : raw, base);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return null;
    return url;
  } catch { return null; }
}

function trustedPage(url) {
  return MEDIAFIRE_PAGE_HOSTS.has(url.hostname.toLowerCase());
}

function directDownload(url) {
  return DIRECT_HOST.test(url.hostname.toLowerCase()) && Boolean(url.pathname && url.pathname !== '/');
}

function decodeHtml(value) {
  return value
    .replace(/&amp;/gi, '&')
    .replace(/&#0*38;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#0*39;|&apos;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>');
}

function decodeBase64Url(value) {
  try {
    const normalized = value.trim().replace(/-/g, '+').replace(/_/g, '/');
    const padded = normalized + '='.repeat((4 - normalized.length % 4) % 4);
    return atob(padded);
  } catch { return ''; }
}

function normalizeSerializedText(value) {
  return value
    .replace(/\\u002f/gi, '/')
    .replace(/\\u003a/gi, ':')
    .replace(/\\\//g, '/');
}

function findDirectLink(html, pageUrl) {
  const links = [];
  const original = String(html || '');
  const normalized = normalizeSerializedText(original);

  // The page may store the URL in a standard or URL-safe Base64 data attribute.
  for (const match of original.matchAll(/data-scrambled-url\s*=\s*["']([^"']+)["']/gi)) {
    const decoded = decodeBase64Url(match[1]);
    if (decoded) links.push(decoded);
  }

  // Read ordinary anchors, including attributes that moved away from the old button id.
  const anchorPattern = /<a\b[^>]*?href\s*=\s*(["'])(.*?)\1[^>]*>/gis;
  for (const match of original.matchAll(anchorPattern)) links.push(match[2]);

  // Newer page variants serialize the direct URL in scripts or JSON.
  const directPattern = /(?:https?:)?\/\/download\d+\.mediafire\.com\/[^\s"'<>\\]+/gi;
  for (const match of normalized.matchAll(directPattern)) links.push(match[0]);

  // Some responses percent-encode the entire URL inside serialized state.
  const encodedPattern = /https?(?::|%3a)(?:\/|%2f){2}download\d+(?:\.|%2e)mediafire(?:\.|%2e)com(?:\/|%2f)[^\s"'<>\\]+/gi;
  for (const match of original.matchAll(encodedPattern)) {
    try { links.push(decodeURIComponent(match[0])); } catch { /* ignore malformed encoding */ }
  }

  for (const raw of links) {
    const decoded = decodeHtml(String(raw || '').trim());
    const candidate = parseTrustedUrl(decoded, pageUrl);
    if (candidate && directDownload(candidate)) return candidate.href;
  }
  return '';
}

/** Resolve a public MediaFire page to its direct download URL. */
export async function resolveMediaFireUrl(input, {
  request = defaultRequest,
  timeoutMs = 10000,
  maxRequests = 6
} = {}) {
  const initial = parseTrustedUrl(input);
  if (!initial) throw new Error('رابط MediaFire غير صالح');
  if (directDownload(initial)) return initial.href;
  if (!trustedPage(initial)) throw new Error('رابط MediaFire غير صالح');
  let current = initial;

  for (let requestCount = 0; requestCount < maxRequests; requestCount += 1) {
    const response = await request(current.href, { timeoutMs });
    const finalUrl = parseTrustedUrl(response.url || current.href, current.href);
    if (!finalUrl || (!trustedPage(finalUrl) && !directDownload(finalUrl))) {
      throw new Error('تحويل MediaFire إلى نطاق غير موثوق');
    }
    if (directDownload(finalUrl)) return finalUrl.href;

    if (response.status >= 300 && response.status < 400) {
      const location = response.headers?.get?.('location') || response.headers?.location || '';
      const next = parseTrustedUrl(location, finalUrl.href);
      if (!next || (!trustedPage(next) && !directDownload(next))) throw new Error('تحويل MediaFire غير صالح');
      if (directDownload(next)) return next.href;
      if (requestCount === maxRequests - 1) throw new Error('تجاوز MediaFire عدد التحويلات المسموح');
      current = next;
      continue;
    }

    if (response.status === 403 || response.status === 503) {
      throw new Error('MediaFire يرفض الطلب أو يعرض تحدي حماية (HTTP ' + response.status + ')');
    }
    if (response.status < 200 || response.status >= 300) {
      throw new Error('تعذر فتح صفحة MediaFire (HTTP ' + response.status + ')');
    }
    const direct = findDirectLink(String(response.data ?? ''), finalUrl.href);
    if (direct) return direct;
    const body = String(response.data ?? '');
    const contentType = response.headers?.['content-type'] || response.headers?.get?.('content-type') || 'unknown';
    const markers = [...body.matchAll(/mediafire|download|scrambled|button|captcha|challenge|error/gi)]
      .slice(0, 8)
      .map(match => body.slice(Math.max(0, match.index - 100), Math.min(body.length, match.index + 220)).replace(/\s+/g, ' '))
      .join(' || ');
    const excerpt = (markers || body.slice(0, 500)).slice(0, 1400);
    console.error('[AnimeHub MediaFireResolver] direct URL not found', {
      status: response.status,
      finalUrl: finalUrl.href,
      contentType,
      bodyLength: body.length,
      excerpt
    });
    throw new Error('لم يُعثر على رابط تنزيل مباشر في صفحة MediaFire (HTTP ' + response.status + ', type=' + contentType + ', bytes=' + body.length + ', sample=' + excerpt.slice(0, 350) + ')');
  }
  throw new Error('تعذر حل رابط MediaFire');
}

async function defaultRequest(url, { timeoutMs }) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, { redirect: 'follow', signal: controller.signal });
    return {
      status: response.status,
      data: await response.text(),
      url: response.url || url,
      headers: response.headers
    };
  } finally {
    clearTimeout(timer);
  }
}

export function isMediaFireUrl(value) {
  const url = parseTrustedUrl(value);
  return Boolean(url && (trustedPage(url) || directDownload(url)));
}
