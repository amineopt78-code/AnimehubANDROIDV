// واجهة الكاش المركزي. لا يتصل بها إلا خادم AnimeHub (سر CACHE_API_KEY). لا مفاتيح R2 أو D1: الربط داخل Cloudflare.
import { createStorage } from './storage.js';

const RANK = { archive: 3, provider: 2, machine: 1 };
const fail = (status, message) => Object.assign(new Error(message), { status });
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json; charset=utf-8' } });
const hex = buffer => Array.from(new Uint8Array(buffer), b => b.toString(16).padStart(2, '0')).join('');
const sha256 = async text => hex(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)));
const limitOf = (value, fallback) => (Number(value) > 0 ? Number(value) : fallback);

function parseKey(value) {
  const match = String(value).match(/^([1-9]\d{0,8}):(\d{1,4}(?:\.\d{1,2})?)$/);
  if (!match) throw fail(400, 'مفتاح غير صالح');
  return { key: match[0], animeId: Number(match[1]), episode: Number(match[2]) };
}

const describe = row => ({
  ...JSON.parse(row.meta), animeId: row.anime_id, episodeNumber: row.episode, language: 'ar', format: row.format,
  checksum: row.checksum, storagePath: row.path, size: row.size, createdAt: row.created_at, updatedAt: row.updated_at
});

const find = (env, key) => env.DB.prepare('SELECT * FROM subtitles WHERE key = ?').bind(key).first();

/** يحذف الملف إن لم يعد مستعملاً. إن فشل الحذف يبقى محسوباً من المساحة (الجانب الآمن). */
async function drop(env, storage, path) {
  if (await env.DB.prepare('SELECT 1 FROM subtitles WHERE path = ?').bind(path).first()) return;
  await storage.remove(path);
  await env.DB.prepare('DELETE FROM blobs WHERE path = ?').bind(path).run();
}

async function read(env, storage, key, have) {
  const row = await find(env, key);
  if (!row) throw fail(404, 'لا توجد ترجمة');
  if (have && have === row.checksum) return { unchanged: true, checksum: row.checksum, origin: describe(row).origin };
  const bytes = await storage.get(row.path);
  const content = bytes && new TextDecoder('utf-8', { ignoreBOM: true }).decode(bytes);
  if (!content) {
    await env.DB.prepare('DELETE FROM subtitles WHERE key = ? AND path = ?').bind(key, row.path).run();
    await drop(env, storage, row.path);
    throw fail(404, 'لا توجد ترجمة');
  }
  return { ...describe(row), content };
}

// تبديل المزود وفيه ملفات يضيع الفهرس ويفسد عدّ المساحة: نرفضه.
async function checkProvider(env, storage) {
  await env.DB.prepare('UPDATE totals SET storage = ?1 WHERE id = 1 AND (storage IS NULL OR (storage <> ?1 AND bytes = 0))').bind(storage.name).run();
  const { storage: used } = await env.DB.prepare('SELECT storage FROM totals WHERE id = 1').first();
  if (used !== storage.name) throw fail(409, `الملفات محفوظة في ${used}: أعد CACHE_STORAGE إليه`);
}

async function write(env, storage, id, body, createOnly, force) {
  const { content, format, checksum } = body;
  if (typeof content !== 'string' || !content.trim()) throw fail(400, 'ملف فارغ');
  if (!['ass', 'srt', 'vtt'].includes(format)) throw fail(400, 'صيغة غير مدعومة');
  const bytes = new TextEncoder().encode(content);
  if (bytes.length > storage.maxFile) throw fail(413, 'الملف كبير جداً');
  const normalized = content.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').trim();
  if (checksum !== await sha256(normalized)) throw fail(400, 'checksum غير مطابق');

  const meta = {};
  for (const name of ['origin', 'source', 'provider', 'translator', 'release', 'title', 'sourceFile']) meta[name] = String(body[name] || '').slice(0, 240);
  if (!RANK[meta.origin]) throw fail(400, 'origin غير صالح');
  if (Array.isArray(body.engines)) meta.engines = body.engines.slice(0, 5).map(v => String(v).slice(0, 40));
  meta.cues = Number(body.cues) || 0;
  meta.importedAt = String(body.importedAt || new Date().toISOString()).slice(0, 30);
  const rank = RANK[meta.origin];
  // الأعلى رتبة لا يُستبدل بالأدنى، ونسخة المدير الأقدم لا تمحو الأحدث.
  const imported = meta.importedAt; // نقارن توقيت الخادم بتوقيته، لا بساعة Cloudflare.
  const before = await find(env, id.key);
  if (before?.checksum === checksum) return { skipped: 'duplicate' };
  if (before && !force && (createOnly || before.rank > rank || (before.rank === 3 && rank === 3 && imported < describe(before).importedAt))) return { skipped: 'protected' };

  const data = await storage.encode(bytes);
  const path = `subtitles/${id.animeId}/${id.episode}/ar/${checksum}.${format}`;
  const month = new Date().toISOString().slice(0, 7);
  const maxBytes = limitOf(env.MAX_STORAGE_BYTES, storage.defaultLimit);
  const maxUploads = limitOf(env.MAX_UPLOADS_MONTH, 100000); // من مليون عملية Class A المجانية

  const allowed = await env.DB.prepare(
    'INSERT INTO uploads (month, n) VALUES (?1, 1) ON CONFLICT(month) DO UPDATE SET n = n + 1 WHERE n < ?2 RETURNING n'
  ).bind(month, maxUploads).first();
  if (!allowed) throw fail(507, 'بلغ الرفع الحد الشهري');
  // الحجز عبارة SQL واحدة، فلا يتجاوز رفعان متزامنان الحد.
  await env.DB.prepare('INSERT OR IGNORE INTO blobs (path, size) SELECT ?1, ?2 WHERE (SELECT bytes FROM totals WHERE id = 1) + ?2 <= ?3')
    .bind(path, data.length, maxBytes).run();
  if (!await env.DB.prepare('SELECT 1 FROM blobs WHERE path = ?').bind(path).first()) throw fail(507, 'بلغ التخزين الحد الآمن');

  await storage.put(path, data);
  const stamp = new Date().toISOString();
  // batch في D1 معاملة واحدة: نعرف بدقة ما الذي استُبدل.
  const [old, , now] = await env.DB.batch([
    env.DB.prepare('SELECT path FROM subtitles WHERE key = ?').bind(id.key),
    env.DB.prepare(`INSERT INTO subtitles (key, anime_id, episode, format, checksum, path, size, rank, meta, created_at, updated_at)
      VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?10)
      ON CONFLICT(key) DO UPDATE SET format = ?4, checksum = ?5, path = ?6, size = ?7, rank = ?8, meta = ?9, updated_at = ?10
      WHERE subtitles.checksum <> ?5 AND (?11 = 1 OR (?12 = 0 AND (subtitles.rank < ?8
        OR (subtitles.rank = ?8 AND (?8 <> 3 OR ?13 >= json_extract(subtitles.meta, '$.importedAt'))))))`)
      .bind(id.key, id.animeId, id.episode, format, checksum, path, data.length, rank, JSON.stringify(meta), stamp, force ? 1 : 0, createOnly ? 1 : 0, imported),
    env.DB.prepare('SELECT path FROM subtitles WHERE key = ?').bind(id.key)
  ]);
  const current = now.results[0].path;
  for (const unused of new Set([old.results[0]?.path, path])) if (unused && unused !== current) await drop(env, storage, unused);
  return current === path ? { stored: true } : { skipped: 'protected' };
}

async function stats(env, storage) {
  const { results } = await env.DB.prepare('SELECT format, COUNT(*) AS n FROM subtitles GROUP BY format').all();
  const count = format => results.find(row => row.format === format)?.n || 0;
  const { bytes } = await env.DB.prepare('SELECT bytes FROM totals WHERE id = 1').first();
  const uploads = (await env.DB.prepare('SELECT n FROM uploads WHERE month = ?').bind(new Date().toISOString().slice(0, 7)).first())?.n || 0;
  const maxBytes = limitOf(env.MAX_STORAGE_BYTES, storage.defaultLimit);
  const maxUploads = limitOf(env.MAX_UPLOADS_MONTH, 100000);
  return {
    provider: storage.name, files: results.reduce((sum, row) => sum + row.n, 0), ass: count('ass'), srt: count('srt'),
    bytes, maxBytes, uploads, maxUploads,
    warning: bytes >= maxBytes * 0.8 || uploads >= maxUploads * 0.8, full: bytes >= maxBytes * 0.99 || uploads >= maxUploads
  };
}

async function authorized(request, env) {
  if (!env.CACHE_API_KEY) return false;
  const given = String(request.headers.get('Authorization') || '').replace(/^Bearer /, '');
  return await sha256(given) === await sha256(env.CACHE_API_KEY);
}

export default {
  async fetch(request, env) {
    try {
      if (!await authorized(request, env)) throw fail(401, 'غير مصرح');
      const url = new URL(request.url);
      const [version, resource, raw] = url.pathname.split('/').filter(Boolean);
      const storage = createStorage(env);
      if (version === 'v1' && resource === 'stats' && request.method === 'GET') return json(await stats(env, storage));
      if (version === 'v1' && resource === 'episode-servers' && raw === 'resolve') {
        if (request.method !== 'POST') throw fail(405, 'طريقة غير مدعومة');
        const body = await request.json().catch(() => { throw fail(400, 'JSON غير صالح'); });
        const animeId = Number(body.animeId), episode = Number(body.episode);
        const serverType = String(body.serverType || '').toUpperCase(), quality = String(body.quality || '').slice(0, 40);
        const originalUrl = String(body.originalUrl || ''), resolvedUrl = String(body.resolvedUrl || '');
        if (!Number.isInteger(animeId) || animeId <= 0 || !Number.isFinite(episode) || episode < 0 || !['MF','MF2','PD'].includes(serverType) || !/^https:\/\//i.test(originalUrl) || !/^https:\/\//i.test(resolvedUrl)) throw fail(400, 'بيانات رابط السيرفر غير صالحة');
        const stamp = new Date().toISOString();
        await env.DB.prepare('UPDATE episode_servers SET resolved_url = ?, resolved_at = ?, updated_at = ? WHERE anime_id = ? AND episode_number = ? AND server_type = ? AND quality = ? AND original_url = ?').bind(resolvedUrl, stamp, stamp, animeId, episode, serverType, quality, originalUrl).run();
        return json({ resolvedUrl, resolvedAt: stamp });
      }
      if (version === 'v1' && resource === 'episode-servers' && !raw && request.method === 'GET') {
        const limit = Math.min(500, Math.max(1, Number(url.searchParams.get('limit')) || 200));
        const rows = await env.DB.prepare('SELECT * FROM episode_servers ORDER BY updated_at DESC LIMIT ?').bind(limit).all();
        return json({ items: rows.results.map(row => ({ animeId: row.anime_id, episode: row.episode_number, serverType: row.server_type, quality: row.quality, originalUrl: row.original_url, resolvedAt: row.resolved_at, animePath: row.anime_path, sourceEpisodeId: row.source_episode_id, createdAt: row.created_at, updatedAt: row.updated_at })) });
      }
      if (version === 'v1' && resource === 'episode-servers' && raw) {
        const animeId = Number(raw), episode = Number(url.pathname.split('/').filter(Boolean)[3]);
        if (!Number.isInteger(animeId) || animeId <= 0 || animeId > 100000000 || !Number.isFinite(episode) || episode < 0 || episode > 5000) throw fail(400, 'مفتاح الحلقة غير صالح');
        if (request.method === 'GET') {
          const marker = await env.DB.prepare('SELECT * FROM episode_server_fetches WHERE anime_id = ? AND episode_number = ?').bind(animeId, episode).first();
          const rows = await env.DB.prepare("SELECT * FROM episode_servers WHERE anime_id = ? AND episode_number = ? ORDER BY CASE server_type WHEN 'PD' THEN 0 WHEN 'MF' THEN 1 ELSE 2 END, quality DESC").bind(animeId, episode).all();
          const items = rows.results.map(row => ({ serverType: row.server_type, quality: row.quality, originalUrl: row.original_url, resolvedUrl: row.resolved_url && row.resolved_at && Date.now() - Date.parse(row.resolved_at) < 600000 ? row.resolved_url : '', resolvedAt: row.resolved_at, animePath: row.anime_path, sourceEpisodeId: row.source_episode_id, createdAt: row.created_at, updatedAt: row.updated_at }));
          return json({ items, checkedAt: marker?.checked_at || '', animePath: marker?.anime_path || '', sourceEpisodeId: marker?.source_episode_id || '' });
        }
        if (request.method === 'PUT') {
          const body = await request.json().catch(() => { throw fail(400, 'JSON غير صالح'); });
          const animePath = String(body.animePath || '').slice(0, 300), sourceEpisodeId = String(body.sourceEpisodeId || '').slice(0, 160);
          if (!animePath || !sourceEpisodeId) throw fail(400, 'بيانات الحلقة المصدرية ناقصة');
          const items = Array.isArray(body.items) ? body.items.slice(0, 40) : [], stamp = new Date().toISOString();
          const statements = [env.DB.prepare('DELETE FROM episode_servers WHERE anime_id = ? AND episode_number = ?').bind(animeId, episode)];
          for (const item of items) {
            const type = String(item.serverType || '').toUpperCase(), originalUrl = String(item.originalUrl || ''), quality = String(item.quality || '').slice(0, 40), resolvedUrl = String(item.resolvedUrl || '');
            if (!['PD','MF','MF2'].includes(type) || !/^https:\/\//i.test(originalUrl)) continue;
            statements.push(env.DB.prepare('INSERT INTO episode_servers (anime_id,episode_number,server_type,quality,original_url,resolved_url,resolved_at,anime_path,source_episode_id,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(anime_id,episode_number,server_type,quality,original_url) DO UPDATE SET resolved_url=excluded.resolved_url,resolved_at=excluded.resolved_at,anime_path=excluded.anime_path,source_episode_id=excluded.source_episode_id,updated_at=excluded.updated_at').bind(animeId,episode,type,quality,originalUrl,resolvedUrl||null,resolvedUrl?stamp:null,animePath,sourceEpisodeId,stamp,stamp));
          }
          statements.push(env.DB.prepare('INSERT INTO episode_server_fetches (anime_id,episode_number,anime_path,source_episode_id,checked_at) VALUES (?,?,?,?,?) ON CONFLICT(anime_id,episode_number) DO UPDATE SET anime_path=excluded.anime_path,source_episode_id=excluded.source_episode_id,checked_at=excluded.checked_at').bind(animeId,episode,animePath,sourceEpisodeId,stamp));
          await env.DB.batch(statements);
          return json({ stored: items.length, checkedAt: stamp });
        }
        throw fail(405, 'طريقة غير مدعومة');
      }
      if (version !== 'v1' || resource !== 'subtitles') throw fail(404, 'مسار غير معروف');
      if (!raw) {
        const anime = Number(url.searchParams.get('anilistId')) || 0;
        const query = anime
          ? env.DB.prepare('SELECT * FROM subtitles WHERE anime_id = ? ORDER BY episode LIMIT 500').bind(anime)
          : env.DB.prepare('SELECT * FROM subtitles ORDER BY updated_at DESC LIMIT 100');
        return json({ items: (await query.all()).results.map(describe) });
      }
      const id = parseKey(decodeURIComponent(raw));
      await checkProvider(env, storage);
      if (request.method === 'GET') return json(await read(env, storage, id.key, url.searchParams.get('have')));
      if (request.method === 'PUT') {
        if (Number(request.headers.get('Content-Length')) > 12 * 1024 * 1024) throw fail(413, 'طلب كبير');
        const body = await request.json().catch(() => { throw fail(400, 'JSON غير صالح'); });
        return json(await write(env, storage, id, body, url.searchParams.get('createOnly') === '1', url.searchParams.get('force') === '1'));
      }
      if (request.method === 'DELETE') {
        const row = await find(env, id.key);
        if (row) {
          await env.DB.prepare('DELETE FROM subtitles WHERE key = ?').bind(id.key).run();
          await drop(env, storage, row.path);
        }
        return json({ ok: true });
      }
      throw fail(405, 'طريقة غير مدعومة');
    } catch (error) {
      if (!error.status) console.error(error.stack || error.message);
      // 503 يشمل بلوغ حدود D1 اليومية: الخادم يكمل دون كاش.
      return json({ error: error.status ? error.message : 'الكاش غير متاح' }, error.status || 503);
    }
  }
};
