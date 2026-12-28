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

function findDirectLink(html, pageUrl) {
  const links = [];
  // MediaFire may encode the actual download URL in base64.
  for (const match of html.matchAll(/data-scrambled-url\s*=\s*["']([^"']+)["']/gi)) {
    try { links.push(atob(match[1].trim())); } catch { /* ignore invalid base64 */ }
  }
  const anchorPattern = /<a\b[^>]*?href\s*=\s*(["'])(.*?)\1[^>]*>/gis;
  for (const match of html.matchAll(anchorPattern)) links.push(match[2]);
  // MediaFire may place the same download URL in a script/config attribute.
  const fallbackPattern = /(?:https?:)?\/\/download\d+\.mediafire\.com\/[^\s"'<>\\]+/gi;
  for (const match of html.matchAll(fallbackPattern)) links.push(match[0]);

  for (const raw of links) {
    const candidate = parseTrustedUrl(decodeHtml(raw), pageUrl);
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
    throw new Error('لم يُعثر على رابط تنزيل مباشر في صفحة MediaFire');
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
