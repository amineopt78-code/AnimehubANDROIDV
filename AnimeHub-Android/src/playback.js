// playback.js — the single place that decides how a resolved link reaches the player.
//
// Why this exists: a resolver can end with a perfectly good direct URL and still lose the request
// headers it needs (Referer, Origin, User-Agent). An HTML5 <video src> cannot send custom headers,
// so a link that needs them has to travel through a layer that can: the native HLS loader for
// playlists, or the native header proxy for progressive files. If neither exists the link must be
// reported as unplayable here, never handed to <video> with its headers silently dropped.

const BLOCKED_HEADERS = /^(host|content-length|connection|accept-encoding|range|transfer-encoding|upgrade)$/i;
const IDENTITY_HEADERS = /^(referer|origin|user-agent|authorization|cookie)$/i;

export function classifyUrl(url) {
  let path = '';
  try { path = new URL(url).pathname.toLowerCase(); } catch { return 'embed'; }
  if (path.endsWith('.m3u8')) return 'hls';
  if (/\.(mp4|mkv|webm|m4v|mov)$/.test(path)) return 'direct';
  return 'embed';
}

// Keeps only plain string headers; drops the ones the HTTP stack must own.
export function sanitizeHeaders(headers) {
  const out = {};
  if (!headers || typeof headers !== 'object') return out;
  for (const [name, value] of Object.entries(headers)) {
    if (typeof value !== 'string' || !value || !/^[A-Za-z0-9-]+$/.test(name) || BLOCKED_HEADERS.test(name)) continue;
    if (/[\r\n]/.test(value)) continue;
    out[name] = value;
  }
  return out;
}

// A legacy `referer` string and a `headers` map both end up as one headers map.
export function normalizePlayLink(input) {
  const raw = input || {};
  let url;
  try { url = new URL(String(raw.url || '').trim()); } catch { throw new Error('رابط التشغيل غير صالح'); }
  if (url.protocol !== 'https:' || url.username || url.password) throw new Error('رابط التشغيل يجب أن يكون HTTPS بلا بيانات دخول');
  const headers = sanitizeHeaders(raw.headers);
  if (raw.referer && !Object.keys(headers).some(name => /^referer$/i.test(name))) headers.Referer = String(raw.referer);
  const kind = ['direct', 'hls', 'embed'].includes(raw.kind) ? raw.kind : classifyUrl(url.href);
  return { url: url.href, kind, headers, label: String(raw.label || ''), quality: raw.quality ?? null, serverCode: raw.serverCode || '' };
}

export const needsHeaders = link => Object.keys(link.headers || {}).some(name => IDENTITY_HEADERS.test(name));

// route: 'hls' | 'plain' | 'proxy' | 'embed' | 'unsupported'
export function chooseRoute(link, { headerProxy = false, strict = true } = {}) {
  if (link.kind === 'embed') return { route: 'embed', reason: 'الرابط صفحة مشغّل مضمّن وليس ملف وسائط' };
  if (link.kind === 'hls') return { route: 'hls', reason: '' };
  if (!needsHeaders(link)) return { route: 'plain', reason: '' };
  if (headerProxy) return { route: 'proxy', reason: '' };
  if (!strict) return { route: 'plain', reason: '' };
  return { route: 'unsupported', reason: 'المصدر يشترط ترويسات طلب ولا توجد طبقة أصلية تمررها إلى المشغّل' };
}

// Opens the native proxy for a link and returns the loopback URL <video> should use.
export async function openThroughProxy(proxy, link) {
  const session = await proxy.open({ url: link.url, headers: sanitizeHeaders(link.headers) });
  if (!session?.playUrl || !/^http:\/\/127\.0\.0\.1:\d+\//.test(session.playUrl)) throw new Error('فشل تجهيز الوسيط المحلي');
  return { playUrl: session.playUrl, close: () => proxy.close({ id: session.id }).catch(() => {}) };
}

// Hands a validated link to the player and reports which route it took.
//   hls         -> startHls(link): the caller builds hls.js with the native loader and link.headers
//   plain       -> video.src = link.url
//   proxy       -> native header proxy, then video.src = loopback URL
//   unsupported -> throws, so the failure is visible instead of a silent header-less request
// `strict:false` is for legacy links that only carried a best-effort Referer.
export async function deliverToPlayer(link, { video, proxy = null, startHls, strict = true } = {}) {
  const decision = chooseRoute(link, { headerProxy: Boolean(proxy), strict });
  if (decision.route === 'embed' || decision.route === 'unsupported') throw new Error(decision.reason);
  if (decision.route === 'hls') { startHls(link); return { route: 'hls', playUrl: link.url, close() {} }; }
  if (decision.route === 'proxy') {
    const session = await openThroughProxy(proxy, link);
    video.src = session.playUrl;
    return { route: 'proxy', ...session };
  }
  video.src = link.url;
  return { route: 'plain', playUrl: link.url, close() {} };
}
