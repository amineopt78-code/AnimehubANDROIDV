// Google ID-token verification and per-user cloud sync for AnimeHub.
const enc = new TextEncoder();
const b64url = value => {
  const normalized = String(value).replace(/-/g, '+').replace(/_/g, '/');
  const padded = normalized + '='.repeat((4 - normalized.length % 4) % 4);
  return Uint8Array.from(atob(padded), c => c.charCodeAt(0));
};
const decodePart = value => JSON.parse(new TextDecoder().decode(b64url(value)));
const sha256 = async value => {
  const digest = await crypto.subtle.digest('SHA-256', enc.encode(value));
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
};
const randomToken = () => {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
};
const fail = (status, message) => Object.assign(new Error(message), { status });
let cachedKeys = null;
let keysUntil = 0;

async function googleKeys() {
  if (cachedKeys && Date.now() < keysUntil) return cachedKeys;
  const response = await fetch('https://www.googleapis.com/oauth2/v3/certs', { headers: { Accept: 'application/json' } });
  if (!response.ok) throw fail(503, 'تعذر التحقق من Google حالياً');
  const body = await response.json();
  cachedKeys = body.keys || [];
  const age = Number(response.headers.get('cache-control')?.match(/max-age=(\d+)/)?.[1] || 300);
  keysUntil = Date.now() + Math.min(3600, Math.max(60, age)) * 1000;
  return cachedKeys;
}

export async function verifyGoogleIdToken(token, audience) {
  if (!audience) throw fail(503, 'إعداد GOOGLE_WEB_CLIENT_ID مفقود على الخادم');
  if (typeof token !== 'string' || token.length < 100 || token.length > 12000) throw fail(400, 'رمز Google غير صالح');
  const parts = token.split('.');
  if (parts.length !== 3) throw fail(401, 'رمز Google غير صالح');
  let header, claims;
  try { header = decodePart(parts[0]); claims = decodePart(parts[1]); }
  catch { throw fail(401, 'رمز Google غير صالح'); }
  if (header.alg !== 'RS256' || !header.kid) throw fail(401, 'توقيع Google غير مدعوم');
  const keyData = (await googleKeys()).find(key => key.kid === header.kid && key.kty === 'RSA' && key.use === 'sig');
  if (!keyData) { cachedKeys = null; keysUntil = 0; throw fail(401, 'مفتاح توقيع Google غير معروف'); }
  const key = await crypto.subtle.importKey('jwk', keyData, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
  const valid = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, b64url(parts[2]), enc.encode(parts[0] + '.' + parts[1]));
  const now = Math.floor(Date.now() / 1000);
  const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (!valid || !['accounts.google.com', 'https://accounts.google.com'].includes(claims.iss) ||
      !audiences.includes(audience) || !claims.sub || !Number.isFinite(Number(claims.exp)) || Number(claims.exp) <= now ||
      (claims.iat && Number(claims.iat) > now + 60) || claims.email_verified !== true) {
    throw fail(401, 'تعذر التحقق من حساب Google');
  }
  return {
    sub: String(claims.sub),
    email: String(claims.email || '').slice(0, 320),
    name: String(claims.name || '').slice(0, 160),
    picture: String(claims.picture || '').startsWith('https://') ? String(claims.picture).slice(0, 1000) : ''
  };
}

export async function createGoogleSession(env, idToken) {
  const profile = await verifyGoogleIdToken(idToken, env.GOOGLE_WEB_CLIENT_ID);
  const now = new Date();
  const stamp = now.toISOString();
  await env.DB.prepare(`INSERT INTO account_users (google_sub,email,name,picture,created_at,updated_at)
    VALUES (?,?,?,?,?,?) ON CONFLICT(google_sub) DO UPDATE SET
    email=excluded.email,name=excluded.name,picture=excluded.picture,updated_at=excluded.updated_at`)
    .bind(profile.sub, profile.email, profile.name, profile.picture, stamp, stamp).run();
  const token = randomToken();
  const tokenHash = await sha256(token);
  const expires = new Date(now.getTime() + 30 * 86400000).toISOString();
  await env.DB.prepare('INSERT INTO account_sessions (token_hash,google_sub,expires_at,created_at) VALUES (?,?,?,?)')
    .bind(tokenHash, profile.sub, expires, stamp).run();
  await env.DB.prepare('DELETE FROM account_sessions WHERE expires_at <= ?').bind(stamp).run();
  return { token, expiresAt: expires, user: { email: profile.email, name: profile.name, picture: profile.picture } };
}

export async function authenticateAccount(request, env) {
  const token = String(request.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '');
  if (!/^[a-f0-9]{64}$/.test(token)) throw fail(401, 'يلزم تسجيل الدخول');
  const tokenHash = await sha256(token);
  const row = await env.DB.prepare(`SELECT u.google_sub,u.email,u.name,u.picture,s.expires_at
    FROM account_sessions s JOIN account_users u ON u.google_sub=s.google_sub
    WHERE s.token_hash=?`).bind(tokenHash).first();
  if (!row || Date.parse(row.expires_at) <= Date.now()) {
    if (row) await env.DB.prepare('DELETE FROM account_sessions WHERE token_hash=?').bind(tokenHash).run();
    throw fail(401, 'انتهت جلسة الدخول، سجل الدخول مجدداً');
  }
  return { sub: row.google_sub, email: row.email, name: row.name, picture: row.picture };
}

export async function readAccountData(env, user) {
  const row = await env.DB.prepare('SELECT data_json,revision,updated_at FROM account_data WHERE google_sub=?').bind(user.sub).first();
  let data = {};
  try { data = row ? JSON.parse(row.data_json) : {}; } catch {}
  return { user: { email: user.email, name: user.name, picture: user.picture }, data, revision: row?.revision || 0, updatedAt: row?.updated_at || null };
}

export async function writeAccountData(env, user, body) {
  const raw = JSON.stringify(body?.data ?? {});
  if (raw.length > 512 * 1024) throw fail(413, 'بيانات الحساب أكبر من الحد المسموح');
  let data;
  try { data = JSON.parse(raw); } catch { throw fail(400, 'بيانات الحساب غير صالحة'); }
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw fail(400, 'صيغة بيانات الحساب غير صالحة');
  const current = await env.DB.prepare('SELECT revision,data_json,updated_at FROM account_data WHERE google_sub=?').bind(user.sub).first();
  const revision = current?.revision || 0;
  if (Number(body?.baseRevision ?? -1) !== revision) {
    let currentData = {};
    try { currentData = current ? JSON.parse(current.data_json) : {}; } catch {}
    return { conflict: true, revision, data: currentData, updatedAt: current?.updated_at || null };
  }
  const next = revision + 1;
  const stamp = new Date().toISOString();
  await env.DB.prepare(`INSERT INTO account_data (google_sub,data_json,revision,updated_at) VALUES (?,?,?,?)
    ON CONFLICT(google_sub) DO UPDATE SET data_json=excluded.data_json,revision=excluded.revision,updated_at=excluded.updated_at`)
    .bind(user.sub, JSON.stringify(data), next, stamp).run();
  return { saved: true, revision: next, updatedAt: stamp };
}

export async function revokeAccountSession(request, env) {
  const token = String(request.headers.get('Authorization') || '').replace(/^Bearer\\s+/i, '');
  if (/^[a-f0-9]{64}$/.test(token)) await env.DB.prepare('DELETE FROM account_sessions WHERE token_hash=?').bind(await sha256(token)).run();
  return { ok: true };
}
