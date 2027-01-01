// sources/http.js — small HTTPS client shared by the independent source resolvers.
//
// `request` is injected so the same resolvers run on the phone (CapacitorHttp) and in tests.
// Contract: request({ method, url, headers, body, followRedirects }) -> { status, headers, data, url }
//
// Bot protection is never solved or evaded: a Cloudflare-style challenge throws SourceBlockedError and
// the resolver reports that source as unavailable. Premium-only entries are never unlocked.
export class SourceError extends Error {
  constructor(message, options) { super(message, options); this.name = 'SourceError'; }
}
export class SourceBlockedError extends SourceError {
  constructor(host) {
    super(`${host} يعرض تحدّي حماية (Cloudflare). التطبيق لا يتجاوز هذه الحماية عمدًا، لذلك لا يتوفر هذا المصدر الآن من هذه الشبكة.`);
    this.name = 'SourceBlockedError';
  }
}
export class SourceRateLimitedError extends SourceError {
  constructor(host) { super(`${host} يحدّ عدد الطلبات حاليًا (HTTP 429). أعد المحاولة لاحقًا.`); this.name = 'SourceRateLimitedError'; }
}

const MAX_REDIRECTS = 5;
const lower = headers => Object.fromEntries(Object.entries(headers || {}).map(([k, v]) => [k.toLowerCase(), Array.isArray(v) ? v[0] : v]));

export function requireHost(value, ...domains) {
  let url;
  try { url = new URL(String(value || '').trim()); } catch { throw new SourceError('رابط غير صالح'); }
  const host = url.hostname.toLowerCase();
  if (url.protocol !== 'https:' || url.username || url.password || !domains.some(d => host === d || host.endsWith('.' + d))) {
    throw new SourceError('الرابط لا يتبع هذا المصدر: ' + domains.join(' / '));
  }
  return url.href;
}

function looksLikeChallenge(reply) {
  if (reply.status !== 403 && reply.status !== 503) return false;
  if (/challenge/i.test(reply.headers['cf-mitigated'] || '')) return true;
  const body = typeof reply.data === 'string' ? reply.data : '';
  return /Just a moment/i.test(body) || body.includes('challenge-platform') || body.includes('cf-chl');
}

// `finalUrlFromTransport`: the injected `request` follows redirects itself and reports the final URL
// (Anime4up). Off by default, so every other source keeps its exact previous behaviour.
export function createHttp(request, { userAgent, finalUrlFromTransport = false }) {
  const jars = new Map();
  const cookieFor = host => [...(jars.get(host)?.entries() || [])].map(([k, v]) => `${k}=${v}`).join('; ');
  const remember = (host, setCookie) => {
    if (!setCookie) return;
    const jar = jars.get(host) || new Map();
    for (const line of String(setCookie).split(/,(?=\s*[^;,\s]+=)/)) {
      const pair = line.split(';')[0];
      const at = pair.indexOf('=');
      if (at < 1) continue;
      const name = pair.slice(0, at).trim(), value = pair.slice(at + 1).trim();
      if (value) jar.set(name, value); else jar.delete(name);
    }
    jars.set(host, jar);
  };

  async function send(method, url, { headers = {}, body, followRedirects = true } = {}) {
    let current = url, verb = method, payload = body;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      const target = new URL(current);
      if (target.protocol !== 'https:' || target.username || target.password) throw new SourceError('تم رفض رابط غير مشفّر أو يحمل بيانات دخول: ' + target.host);
      const sent = { 'User-Agent': userAgent, 'Accept-Language': 'ar,en-US;q=0.9,en;q=0.8', ...headers };
      if (!Object.keys(sent).some(k => k.toLowerCase() === 'cookie')) { const cookie = cookieFor(target.hostname); if (cookie) sent.Cookie = cookie; }
      const raw = await request({ method: verb, url: current, headers: sent, body: payload, followRedirects: false });
      const reply = { status: raw.status, headers: lower(raw.headers), data: raw.data, url: raw.url || current };
      remember(target.hostname, reply.headers['set-cookie']);
      if (looksLikeChallenge(reply)) throw new SourceBlockedError(target.hostname);
      if ([301, 302, 303, 307, 308].includes(reply.status) && followRedirects && reply.headers.location) {
        current = new URL(reply.headers.location, current).href;
        if (reply.status !== 307 && reply.status !== 308) { verb = 'GET'; payload = undefined; }
        continue;
      }
      reply.url = finalUrlFromTransport && raw.url ? raw.url : current;
      return reply;
    }
    throw new SourceError(`عدد التحويلات أكبر من الحد المسموح (${MAX_REDIRECTS}).`);
  }

  return {
    get: (url, options) => send('GET', url, options),
    post: (url, options) => send('POST', url, options),
    requireOk(reply, what) {
      if (reply.status === 429) throw new SourceRateLimitedError(new URL(reply.url).hostname);
      if (reply.status < 200 || reply.status > 299) throw new SourceError(`${what}: ردّ الموقع بـ HTTP ${reply.status}.`);
      return reply;
    }
  };
}
