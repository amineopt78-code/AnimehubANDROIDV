import AZ_SHIELD_ADMIN_HTML from './az-shield-admin.js';
// Redeploy current production worker from the active feature branch; behavior unchanged.
// واجهة الكاش المركزي. لا يتصل بها إلا خادم AnimeHub (سر CACHE_API_KEY). لا مفاتيح R2 أو D1: الربط داخل Cloudflare.
import { createStorage } from './storage.js';
import { evaluateReleasePolicy, normalizeDirectReleaseIdentity } from './shield-policy.js';

const RANK = { archive: 3, provider: 2, machine: 1 };
const fail = (status, message) => Object.assign(new Error(message), { status });
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET,HEAD,POST,PUT,DELETE,OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type,Authorization,Range,X-AZ-App-Version,X-AZ-Release-Id,X-AZ-Build-Id,X-AZ-Certificate-SHA256' } });
const hex = buffer => Array.from(new Uint8Array(buffer), b => b.toString(16).padStart(2, '0')).join('');
const sha256 = async text => hex(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)));
const limitOf = (value, fallback) => (Number(value) > 0 ? Number(value) : fallback);

// Share account creation between concurrent GoFile resolves in the same Worker isolate.
let gofileAccountFlight = null;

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
  const content = bytes && new TextDecoder('utf-8', { fatal: false, ignoreBOM: true }).decode(bytes);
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



// ---------- Anime4up episode discovery + D1 cache (24h) ----------
const A4_BASE = 'https://animee4up.com';
const A4_UA = 'Mozilla/5.0 (Linux; Android 14; Mobile) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Mobile Safari/537.36';
const a4Decode = s => String(s || '').replace(/&amp;/gi,'&').replace(/&quot;/gi,'"').replace(/&#39;|&apos;/gi,"'").replace(/&#x([0-9a-f]+);/gi,(_,n)=>String.fromCodePoint(parseInt(n,16))).replace(/&#(\d+);/g,(_,n)=>String.fromCodePoint(Number(n)));
const a4Text = s => a4Decode(String(s||'').replace(/<script\b[\s\S]*?<\/script>/gi,' ').replace(/<style\b[\s\S]*?<\/style>/gi,' ').replace(/<[^>]+>/g,' ')).replace(/\s+/g,' ').trim();
const a4Attrs = s => { const o={}; for(const m of String(s||'').matchAll(/([a-zA-Z_:][-a-zA-Z0-9_:.]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/g)) o[m[1].toLowerCase()]=a4Decode(m[2]??m[3]??m[4]??''); return o; };
const a4Safe = (v,base) => { try { const u=new URL(a4Decode(v).replaceAll('\\/', '/'),base); return u.protocol==='https:'&&!u.username&&!u.password?u.href:''; } catch { return ''; } };
const a4Norm = s => a4Text(s).normalize('NFKC').toLowerCase().replace(/[\u064B-\u065F\u0670]/g,'').replace(/[^\p{L}\p{N}]+/gu,' ').trim();
function a4EpisodeNumber(title,href) {
 const t=a4Text(title), slug=(()=>{try{return decodeURIComponent(new URL(href).pathname.split('/').filter(Boolean).pop()||'')}catch{return ''}})();
 const re=/(?:الحلقة|حلقة|episode|ep)[\s#:_-]*(\d{1,4})/iu;
 const m=t.match(re)||slug.match(re)||slug.match(/(?:^|-)(\d{1,4})$/);
 if(m)return Number(m[1]);
 const nums=t.match(/\d{1,4}/g); return nums?.length?Number(nums[nums.length-1]):null;
}
async function a4Fetch(url,init={}) {
 const response=await fetch(url,{...init,headers:{'User-Agent':A4_UA,'Accept-Language':'ar,en-US;q=0.9,en;q=0.8',...(init.headers||{})},redirect:'follow',signal:AbortSignal.timeout(18000)});
 if(response.status===403||response.status===503) {
  const body=(await response.clone().text().catch(()=>'')).slice(0,4000);
  if(/challenge|just a moment|cf-chl|cloudflare/i.test(body)||response.headers.get('cf-mitigated')) throw fail(502,'Anime4up يعرض تحدّي حماية؛ لم يتم تجاوز الحماية.');
 }
 if(!response.ok) throw fail(502,'Anime4up أعاد HTTP '+response.status);
 return {url:response.url||url,html:await response.text()};
}
function a4Anchors(html,base) {
 const out=[];
 for(const m of String(html||'').matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a>/gi)) {
  const at=m.index||0, attrs=a4Attrs(m[1]), href=a4Safe(attrs.href,base);
  if(!href)continue;
  const before=String(html).slice(Math.max(0,at-260),at);
  if(/\/(?:episode|watch|tag|category|genre|page|author)\//i.test(new URL(href).pathname)) {
   out.push({href,title:a4Text(m[2])||attrs.title||'',episode:true}); continue;
  }
  if(/anime-card-title/i.test(before)||/anime-card-themex/i.test(before)) out.push({href,title:a4Text(m[2])||attrs.title||''});
 }
 return out;
}
async function fetchAnime4upEpisode(titles,episode) {
 const names=[...new Set((Array.isArray(titles)?titles:[]).map(x=>String(x||'').trim()).filter(Boolean))].slice(0,8);
 if(!names.length) throw fail(400,'أرسل اسم الأنمي للبحث في Anime4up');
 const ranked=new Map(); let host=A4_BASE;
 for(const name of names) {
  const search=new URL('/',host); search.searchParams.set('s',name);
  const page=await a4Fetch(search.href); host=new URL(page.url).origin;
  for(const item of a4Anchors(page.html,page.url)) {
   const path=new URL(item.href).pathname;
   if(path==='/'||/\.(?:jpg|jpeg|png|webp|svg|gif)$/i.test(path)||/\/(?:episode|watch|tag|category|genre|page)\//i.test(path))continue;
   const title=a4Norm(item.title), wanted=a4Norm(name), slug=a4Norm(path.split('/').filter(Boolean).pop().replace(/[-_]/g,' '));
   const score=title===wanted||slug===wanted?100:(title.includes(wanted)||wanted.includes(title)?85:(slug.includes(wanted)||wanted.includes(slug)?72:0));
   if(score>=65&&(!ranked.has(item.href)||ranked.get(item.href).score<score))ranked.set(item.href,{href:item.href,score});
  }
  if([...ranked.values()].some(x=>x.score===100))break;
 }
 const candidates=[...ranked.values()].sort((a,b)=>b.score-a.score).slice(0,4);
 if(!candidates.length) throw fail(404,'لم نعثر على الأنمي في Anime4up');
 let episodeUrl='';
 for(const candidate of candidates) {
  const anime=await a4Fetch(candidate.href);
  const episodeAnchors=a4Anchors(anime.html,anime.url).filter(x=>/\/episode\//i.test(new URL(x.href).pathname));
  let found=episodeAnchors.find(x=>a4EpisodeNumber(x.title,x.href)===Number(episode));
  if(!found) {
   const first=anime.html.match(/class=["'][^"']*anime-first-ep[^"']*["'][^>]*href=["']([^"']+)["']/i)?.[1]
    ||anime.html.match(/<a\b[^>]*href=["']([^"']+)["'][^>]*class=["'][^"']*anime-first-ep/i)?.[1]
    ||episodeAnchors[0]?.href;
   const firstUrl=first&&a4Safe(first,anime.url);
   if(firstUrl) {
    const epPage=await a4Fetch(firstUrl);
    const sidebarStart=epPage.html.search(/class=["'][^"']*all-episodes-list/i);
    const region=sidebarStart>=0?epPage.html.slice(sidebarStart,sidebarStart+60000):epPage.html;
    found=a4Anchors(region,epPage.url).filter(x=>/\/episode\//i.test(new URL(x.href).pathname)).find(x=>a4EpisodeNumber(x.title,x.href)===Number(episode));
    if(!found)found=a4Anchors(epPage.html,epPage.url).filter(x=>/\/episode\//i.test(new URL(x.href).pathname)).find(x=>a4EpisodeNumber(x.title,x.href)===Number(episode));
   }
  }
  if(found){episodeUrl=found.href;break;}
 }
 if(!episodeUrl)throw fail(404,'لم نعثر على الحلقة المطابقة في Anime4up');
 const episodePage=await a4Fetch(episodeUrl);
 const finalUrl=episodePage.url, origin=new URL(finalUrl).origin, html=episodePage.html;
 const episodeId=html.match(/id=["']ep-comments["'][^>]*data-ep=["'](\d+)["']/i)?.[1]
  ||html.match(/data-ep=["'](\d+)["'][^>]*id=["']ep-comments["']/i)?.[1]
  ||html.match(/\bepisodeId\s*=\s*["']?(\d+)/i)?.[1];
 const servers=[...html.matchAll(/<li\b([^>]*\bdata-watch[^>]*)>([\s\S]*?)<\/li>/gi)].slice(0,20);
 if(!servers.length)throw fail(404,'لم تظهر قائمة سيرفرات المشاهدة في صفحة الحلقة');
 const endpoint=finalUrl.includes('?')?finalUrl.split('?')[0]+'?a4sl_media=1':finalUrl.replace(/\/+$/,'')+'/?a4sl_media=1';
 const items=await Promise.all(servers.map(async match=>{
  const attrs=a4Attrs(match[1]), raw=String(attrs['data-watch']||'').trim();
  const label=a4Text(match[2].match(/class=["'][^"']*watch-server-name[^"']*["'][^>]*>([\s\S]*?)<\//i)?.[1])||'Anime4up';
  if(!raw)return null;
  let target='';
  if(/^https:\/\//i.test(raw)||raw.startsWith('//')) target=a4Safe(raw,finalUrl);
  if(!target) {
   if(!episodeId)return null;
   const body=new URLSearchParams({ep:episodeId,kind:'watch',id:raw});
   const response=await fetch(endpoint,{method:'POST',headers:{'User-Agent':A4_UA,'Accept':'application/json','Content-Type':'application/x-www-form-urlencoded;charset=UTF-8','X-Requested-With':'XMLHttpRequest','Origin':origin,'Referer':finalUrl},body:body.toString(),redirect:'follow',signal:AbortSignal.timeout(15000)});
   if(!response.ok) return null;
   const data=await response.json().catch(()=>null);
   target=data?.play?a4Safe(data.play,finalUrl):'';
  }
  return target?{label,url:target,referer:finalUrl,sourceEpisodeUrl:finalUrl}:null;
 }));
 const unique=[...new Map(items.filter(Boolean).map(x=>[x.label+'|'+x.url,x])).values()];
 return {episodeUrl:finalUrl,items:unique};
}
async function cacheAnime4upEpisode(env,animeId,episode,found) {
 // لا نمسح نسخة سليمة بنتيجة فارغة؛ نحدّث الكاش فقط بعد استخراج سيرفر واحد صالح على الأقل.
 if(!Array.isArray(found.items)||!found.items.length) throw fail(404,'لم تظهر روابط صالحة للحفظ من Anime4up');
 const stamp=new Date().toISOString();
 const statements=[env.DB.prepare('DELETE FROM anime4up_episode_servers WHERE anime_id=? AND episode_number=?').bind(animeId,episode)];
 for(const item of found.items) {
  statements.push(env.DB.prepare('INSERT INTO anime4up_episode_servers (anime_id,episode_number,quality,original_url,resolved_url,referer,source_episode_url,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?)').bind(animeId,episode,item.label,item.url,item.url,item.referer,found.episodeUrl,stamp,stamp));
  // نسخة احتياطية دائمة: لا تُحذف عند انتهاء TTL ولا عند فشل تحديث Anime4up.
  statements.push(env.DB.prepare(`INSERT INTO anime4up_episode_servers_archive (anime_id,episode_number,quality,original_url,resolved_url,referer,source_episode_url,created_at,updated_at)
   VALUES (?,?,?,?,?,?,?,?,?) ON CONFLICT(anime_id,episode_number,quality) DO UPDATE SET
   original_url=excluded.original_url,resolved_url=excluded.resolved_url,referer=excluded.referer,
   source_episode_url=excluded.source_episode_url,updated_at=excluded.updated_at`).bind(animeId,episode,item.label,item.url,item.url,item.referer,found.episodeUrl,stamp,stamp));
 }
 statements.push(env.DB.prepare('INSERT INTO anime4up_episode_servers (anime_id,episode_number,quality,original_url,resolved_url,referer,source_episode_url,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?)').bind(animeId,episode,'__CHECKED__','', '', '',found.episodeUrl,stamp,stamp));
 await env.DB.batch(statements);
 return stamp;
}
const anime4upRowsToItems = rows => rows.filter(x=>x.quality!=='__CHECKED__').map(x=>({
 label:x.quality,originalUrl:x.original_url,resolvedUrl:x.resolved_url,referer:x.referer,
 sourceEpisodeUrl:x.source_episode_url,updatedAt:x.updated_at
}));
async function readOrFetchAnime4up(env,animeId,episode,titles) {
 const rows=(await env.DB.prepare('SELECT quality,original_url,resolved_url,referer,source_episode_url,updated_at FROM anime4up_episode_servers WHERE anime_id=? AND episode_number=? ORDER BY updated_at DESC').bind(animeId,episode).all()).results;
 const archive=(await env.DB.prepare('SELECT quality,original_url,resolved_url,referer,source_episode_url,updated_at FROM anime4up_episode_servers_archive WHERE anime_id=? AND episode_number=? ORDER BY updated_at DESC').bind(animeId,episode).all()).results;
 const marker=rows.find(x=>x.quality==='__CHECKED__');
 const age=marker?Date.now()-Date.parse(marker.updated_at):Infinity;
 const freshItems=anime4upRowsToItems(rows);
 if(marker&&age>=0&&age<24*60*60*1000&&freshItems.length) return {items:freshItems,checkedAt:marker.updated_at,cached:true};
 try {
  const found=await fetchAnime4upEpisode(titles,episode);
  if(!found.items.length) throw fail(404,'لم تظهر روابط صالحة للحلقة في Anime4up');
  let checkedAt=new Date().toISOString(),storageError='';
  try { checkedAt=await cacheAnime4upEpisode(env,animeId,episode,found); }
  catch(error) { storageError='D1_FAILED'; console.error('anime4up D1_FAILED',error.message); }
  return {items:found.items.map(x=>({label:x.label,originalUrl:x.url,resolvedUrl:x.url,referer:x.referer,sourceEpisodeUrl:x.sourceEpisodeUrl,updatedAt:checkedAt})),checkedAt,cached:false,...(storageError?{code:storageError}:{})};
 } catch(error) {
  // عند تعطل الموقع أو فشل التحديث، نُرجع آخر نسخة سليمة من D1 ثم من الأرشيف الدائم.
  const staleItems=freshItems.length?freshItems:anime4upRowsToItems(archive);
  if(staleItems.length) return {items:staleItems,checkedAt:marker?.updated_at||staleItems[0].updatedAt||'',cached:true,stale:true,sourceUnavailable:true,error:error.message||'تعذر تحديث Anime4up'};
  throw error;
 }
}

const WITCHER_PROJECT = 'animewitcher-1c66d';
const WITCHER_FIRESTORE = 'https://firestore.googleapis.com/v1/projects/' + WITCHER_PROJECT + '/databases/(default)/documents/';
const witcherText = (f, k) => f?.[k]?.stringValue ?? '';
const witcherNumber = (f, k) => {
  const raw = f?.[k]?.integerValue ?? f?.[k]?.doubleValue ?? f?.[k]?.stringValue;
  if (raw === undefined || raw === null || raw === '') return NaN;
  const value = Number(raw);
  return Number.isFinite(value) ? value : NaN;
};
const witcherNorm = value => String(value || '').normalize('NFKD').toLowerCase().replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9\u0600-\u06ff]+/g, ' ').trim();
function witcherScore(a, b) {
  const x = witcherNorm(a), y = witcherNorm(b);
  if (!x || !y) return 0;
  if (x === y) return 1;
  if (x.includes(y) || y.includes(x)) return .88;
  const aa = new Set(x.split(/\s+/).filter(v => v.length > 1)), bb = new Set(y.split(/\s+/).filter(v => v.length > 1));
  let n = 0; for (const v of aa) if (bb.has(v)) n++;
  return n / Math.max(aa.size, bb.size);
}
async function witcherJson(url, init = {}) {
  const response = await fetch(url, { ...init, signal: AbortSignal.timeout(15000) });
  if (!response.ok) throw fail(response.status === 404 ? 404 : 502, 'تعذر جلب بيانات مصدر السيرفرات');
  return response.json();
}
// Every failure carries a stage code so that "no links" is never the only answer.
const WITCHER_MESSAGES = {
  ANILIST_FAILED: 'تعذر جلب أسماء الأنمي من AniList',
  ALGOLIA_FAILED: 'فشل البحث في Algolia',
  ANIME_NOT_FOUND: 'لم يُعثر على الأنمي في المصدر',
  BAD_PATH: 'تعذر تحديد مسار مستند الأنمي',
  SUMMARY_MISSING: 'لا يوجد ملخص حلقات لهذا الأنمي في المصدر',
  EPISODE_NOT_FOUND: 'الحلقة غير موجودة في ملخص المصدر',
  FIRESTORE_FAILED: 'فشلت القراءة من Firestore',
  NAME_MISMATCH: 'توجد سيرفرات لكن لا يوجد بينها PD أو MF أو MF2 أو GoFile أو StreamWish أو VidHide مدعوم',
  UNUSABLE_LINKS: 'توجد سيرفرات مدعومة لكنها مخفية أو روابطها غير صالحة',
  NO_SERVERS: 'لا توجد أي بيانات سيرفرات لهذه الحلقة في المصدر',
  D1_FAILED: 'فشل التخزين أو القراءة من D1'
};
const stageError = (code, detail = '', status = 502) =>
  Object.assign(fail(status, WITCHER_MESSAGES[code] + (detail ? ' (' + detail + ')' : '')), { code });

async function fetchWitcherEpisode(env, animeId, episode, suppliedTitles = [], trace = {}) {
  const apiKey = env.ANIMEWITCHER_FIREBASE_API_KEY || 'AIzaSyAcbWRwfFNnCpoydDXlEALWnM_TYVcJOMU';
  // Use titles already known by the Android app first. This avoids a second
  // AniList request from the Worker for every episode.
  let aliases = [...new Set((Array.isArray(suppliedTitles) ? suppliedTitles : [])
    .map(value => String(value || '').trim()).filter(Boolean))].slice(0, 8);
  if (!aliases.length) {
    let ani;
    try {
      ani = await witcherJson('https://graphql.anilist.co', {
        method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ query: 'query ($id: Int) { Media(id: $id, type: ANIME) { title { romaji english native } synonyms } }', variables: { id: animeId } })
      });
    } catch (error) { throw stageError('ANILIST_FAILED', error.message); }
    const media = ani?.data?.Media;
    if (!media) throw stageError('ANILIST_FAILED', 'id ' + animeId);
    aliases = [...new Set([media.title?.romaji, media.title?.english, media.title?.native, ...(media.synonyms || [])].filter(Boolean))].slice(0, 8);
  }
  trace.titles = aliases;
  const firestore = async path => {
    const encoded = path.split('/').map(encodeURIComponent).join('/');
    let response;
    try { response = await fetch(WITCHER_FIRESTORE + encoded + '?key=' + encodeURIComponent(apiKey), { signal: AbortSignal.timeout(15000) }); }
    catch (error) { throw stageError('FIRESTORE_FAILED', error.name + ' ' + path); }
    (trace.firestore ||= []).push({ path, status: response.status });
    if (response.status === 404) return null;
    if (!response.ok) throw stageError('FIRESTORE_FAILED', 'HTTP ' + response.status + ' ' + path);
    return response.json();
  };
  // Match AnimeWitcherSource.kt: start with its shipped public Algolia client keys.
  // Read Settings/constants only if Algolia rejects those keys, then retry once.
  let appId = 'TVNESH8OZY';
  let algoliaKey = 'b56c01ef52540ef334bcdbaa00ded9e4';
  let refreshedAlgoliaKeys = false;
  const searchAlgolia = async params => {
    const send = () => fetch('https://' + appId + '-dsn.algolia.net/1/indexes/series/query', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Algolia-Application-Id': appId, 'X-Algolia-API-Key': algoliaKey },
      body: JSON.stringify({ params: params.toString() }),
      signal: AbortSignal.timeout(15000)
    });
    const safeSend = async () => {
      try { return await send(); }
      catch (error) { throw stageError('ALGOLIA_FAILED', error.name); }
    };
    let response = await safeSend();
    if ([401, 403, 404].includes(response.status) && !refreshedAlgoliaKeys) {
      refreshedAlgoliaKeys = true;
      try {
        const settings = await firestore('Settings/constants');
        const sf = settings?.fields?.search_settings?.mapValue?.fields;
        const nextAppId = witcherText(sf, 'app_id_v3') || witcherText(sf, 'app_id') || witcherText(sf, 'app_id_v2');
        const nextKey = witcherText(sf, 'api_key');
        if (nextAppId && nextKey && (nextAppId !== appId || nextKey !== algoliaKey)) {
          appId = nextAppId;
          algoliaKey = nextKey;
          response = await safeSend();
        }
      } catch {
        // Keep the original Algolia failure; settings refresh is only a fallback.
      }
    }
    if (!response.ok) throw stageError('ALGOLIA_FAILED', 'HTTP ' + response.status);
    return response.json();
  };
  let best = null;
  for (const query of aliases) {
    const params = new URLSearchParams({ query, hitsPerPage: '50', page: '0', attributesToRetrieve: 'objectID,name,english_title,doc_ref,path' });
    const result = await searchAlgolia(params);
    for (const hit of result.hits || []) {
      const score = Math.max(0, ...aliases.flatMap(a => [hit.name, hit.english_title].filter(Boolean).map(t => witcherScore(a, t))));
      if (!best || score > best.score) best = { hit, score };
    }
    if (best?.score === 1) break;
  }
  if (best) trace.algolia = { objectID: best.hit.objectID, name: best.hit.name, score: Number(best.score.toFixed(2)) };
  if (!best || best.score < .72) throw stageError('ANIME_NOT_FOUND', '', 404);

  // Match the test app's details() flow: resolve the selected Algolia object by
  // its exact objectID, then use doc_ref/path, falling back to anime_list/{objectID}.
  const objectId = String(best.hit.objectID || '').trim();
  if (!objectId || objectId.includes('/')) throw stageError('BAD_PATH', 'objectID');
  const detailParams = new URLSearchParams({ filters: 'objectID:"' + objectId.replace(/["\\\\]/g, '') + '"' });
  const detailResult = await searchAlgolia(detailParams);
  const detailHit = (detailResult.hits || []).find(hit => String(hit.objectID || '') === objectId) || best.hit;
  const raw = String(detailHit.doc_ref || detailHit.path || ('anime_list/' + objectId)).trim();
  const animePath = raw.includes('anime_list/') ? raw.slice(raw.indexOf('anime_list/') + 'anime_list/'.length) : raw;
  if (!animePath || animePath.split('/').some(x => !x || x === '.' || x === '..')) throw stageError('BAD_PATH', raw);
  trace.animePath = animePath;
  const summary = await firestore('anime_list/' + animePath + '/episodes_summery/summery');
  const values = summary?.fields?.episodes?.arrayValue?.values || [];
  trace.summaryEpisodes = values.length;
  if (!summary) throw stageError('SUMMARY_MISSING', animePath, 404);

  // Mirror AnimeWitcherSource.fetchEpisodes(): parse valid episode maps, sort
  // numbered episodes first, and preserve the original Firestore doc_id.
  const episodeRows = values
    .map((entry, index) => ({ fields: entry?.mapValue?.fields, index }))
    .filter(row => row.fields);
  const sortedEpisodes = episodeRows.sort((a, b) => {
    const an = witcherNumber(a.fields, 'number');
    const bn = witcherNumber(b.fields, 'number');
    const av = Number.isFinite(an) ? an : Number.POSITIVE_INFINITY;
    const bv = Number.isFinite(bn) ? bn : Number.POSITIVE_INFINITY;
    return av - bv || a.index - b.index;
  });
  const requestedEpisode = Number(episode);
  let selected = sortedEpisodes.find(row => witcherNumber(row.fields, 'number') === requestedEpisode);
  let matchMode = 'number';
  // The test app exposes the sorted episode list position when the source omits
  // a usable number. The main app only sends its selected episode number, so
  // use the same 1-based list position as a compatibility fallback.
  if (!selected && Number.isInteger(requestedEpisode) && requestedEpisode >= 1 && requestedEpisode <= sortedEpisodes.length) {
    selected = sortedEpisodes[requestedEpisode - 1];
    matchMode = 'list-index';
  }
  const match = selected?.fields;
  if (!match) throw stageError('EPISODE_NOT_FOUND', 'رقم ' + episode + ' من ' + sortedEpisodes.length, 404);
  trace.episodeMatch = { mode: matchMode, sourceNumber: Number.isFinite(witcherNumber(match, 'number')) ? witcherNumber(match, 'number') : null, summaryIndex: selected.index };
  const sourceEpisodeId = witcherText(match, 'doc_id').trim();
  if (!sourceEpisodeId || sourceEpisodeId.includes('/')) throw stageError('EPISODE_NOT_FOUND', 'doc_id غير صالح');
  trace.sourceEpisodeId = sourceEpisodeId;
  const base = 'anime_list/' + animePath + '/episodes/' + sourceEpisodeId;
  const seenNames = new Set();
  const parse = (docs, respectVisible = false) => {
    const out = [];
    for (const doc of docs || []) {
      const f = doc?.fields || doc?.mapValue?.fields;
      if (f) seenNames.add(witcherText(f, 'name').trim().toUpperCase().slice(0, 12));
      // The modern all_servers array in the test app is parsed without a
      // visibility filter; only the legacy collection honors visible=false.
      if (!f || (respectVisible && f.visible?.booleanValue === false)) continue;
      const sourceName = witcherText(f, 'name').trim().toUpperCase();
      // AnimeWitcher may keep the provider page in original_link/direct_link
      // while link contains a redirect or a different playback URL.
      const candidates = ['link', 'original_link', 'direct_link'].map(key => {
        const value = witcherText(f, key).trim();
        try { const parsed = new URL(value); return parsed.protocol === 'https:' && !parsed.username && !parsed.password ? { value, parsed } : null; }
        catch { return null; }
      }).filter(Boolean);
      if (!candidates.length) continue;
      const typeForHost = hostname => {
        const host = hostname.toLowerCase().replace(/^www\./, '');
        return host === 'gofile.io' || host.endsWith('.gofile.io') ? 'GOFILE'
          : /(^|\.)(streamwish\.(fun|to|com|net|site|top|live)|firestream\.to)$/i.test(host) ? 'STREAMWISH'
          : /(^|\.)vidhide(pro)?\.(com|net|site|to|me)$/i.test(host) ? 'VIDHIDE' : '';
      };
      const namedType = ['GOFILE', 'GF', 'MG', 'GO FILE'].includes(sourceName) ? 'GOFILE'
        : ['STREAMWISH', 'SF', 'STREAM WISH', 'FIRESTREAM', 'FIRE STREAM'].includes(sourceName) ? 'STREAMWISH'
        : ['VIDHIDE', 'ST', 'VID HIDE'].includes(sourceName) ? 'VIDHIDE' : '';
      const serverType = ['PD', 'MF', 'MF2'].includes(sourceName) ? sourceName : (namedType || candidates.map(x => typeForHost(x.parsed.hostname)).find(Boolean));
      if (!serverType) continue;
      // SF/ST are authoritative AnimeWitcher server labels. Their link may be
      // a redirect/wrapper host, so keep the record instead of hiding the server.
      // Prefer a recognized provider URL when one exists; otherwise preserve
      // the first valid HTTPS URL supplied by the source.
      const providerCandidate = candidates.find(x => typeForHost(x.parsed.hostname) === serverType);
      const selected = providerCandidate || candidates[0];
      const originalUrl = selected.value;
      const u = selected.parsed;
      const quality = witcherText(f, 'quality').trim().slice(0, 40);
      let resolvedUrl = '';
      if (serverType === 'PD' && /(^|\.)pixeldrain\.com$/i.test(u.hostname)) {
        const id = u.pathname.match(/^\/u\/([A-Za-z0-9_-]+)\/?$/)?.[1];
        if (id) { u.pathname = '/api/file/' + id; u.search = ''; u.hash = ''; resolvedUrl = u.href; }
      }
      out.push({ serverType, quality, originalUrl, resolvedUrl });
    }
    const seen = new Set();
    return out.filter(x => { const k = [x.serverType, x.quality, x.originalUrl].join('|'); if (seen.has(k)) return false; seen.add(k); return true; });
  };
  const modern = await firestore(base + '/servers2/all_servers');
  const modernDocs = modern?.fields?.servers?.arrayValue?.values || [];
  trace.modernServers = modernDocs.length;
  // Witcher can keep older providers in servers2/all_servers and newer
  // providers in the legacy servers collection at the same time. Always read
  // both collections and merge them; using legacy only when modern is empty
  // silently hides StreamWish/VidHide whenever PD/MF/MF2 already exist.
  let items = parse(modernDocs);
  const legacy = await firestore(base + '/servers');
  trace.legacyServers = legacy?.documents?.length || 0;
  const legacyItems = parse(legacy?.documents || [], true);
  // A provider may be mirrored in both Firestore collections. The merged list
  // must obey episode_servers' UNIQUE(anime, episode, type, quality, url).
  items = dedupeWitcherServers([...items, ...legacyItems]);
  trace.serverNames = [...seenNames];
  if (!items.length) {
    if (!seenNames.size) throw stageError('NO_SERVERS', '', 404);
    if (trace.serverNames.some(name => ['PD', 'MF', 'MF2'].includes(name))) throw stageError('UNUSABLE_LINKS', '', 404);
    throw stageError('NAME_MISMATCH', trace.serverNames.join(', '), 404);
  }
  return { items, animePath, sourceEpisodeId };
}

function safeWitcherHttps(value) {
  try { const u = new URL(String(value || '').trim()); return u.protocol === 'https:' && !u.username && !u.password ? u : null; }
  catch { return null; }
}
const mediafirePageHosts = new Set(['mediafire.com', 'www.mediafire.com', 'm.mediafire.com']);
const mediafireDirectHost = /^download\d+\.mediafire\.com$/i;
function trustedMediafireUrl(u) {
  return mediafirePageHosts.has(u.hostname.toLowerCase()) ||
    (mediafireDirectHost.test(u.hostname.toLowerCase()) && u.pathname.length > 1);
}
function decodeMediafireHtml(value) {
  return String(value).replace(/&amp;/gi, '&').replace(/&#0*38;/gi, '&')
    .replace(/&quot;/gi, '"').replace(/&#0*39;|&apos;/gi, "'")
    .replace(/&lt;/gi, '<').replace(/&gt;/gi, '>');
}
const mediafireBlocked = () => Object.assign(fail(503, 'MediaFire يرفض الطلب أو يعرض تحدي حماية؛ لن نحاول تجاوزه'), { code: 'mediafire_blocked' });
const ARCHIVE_FILE = /\.(zip|rar|7z)$/i;
async function resolveWitcherMediaFire(input) {
  let current = safeWitcherHttps(input);
  if (!current || !trustedMediafireUrl(current)) throw fail(400, 'رابط MediaFire غير صالح');
  if (mediafireDirectHost.test(current.hostname) && current.pathname.length > 1) return current.href;
  const seen = new Set();
  for (let hop = 0; hop < 6; hop++) {
    if (seen.has(current.href)) throw fail(502, 'حلقة تحويل في MediaFire');
    seen.add(current.href);
    let response;
    try {
      response = await fetch(current.href, { method: 'GET', redirect: 'manual', signal: AbortSignal.timeout(12000), headers: { Accept: 'text/html,application/xhtml+xml' } });
    } catch (error) {
      throw fail(504, error?.name === 'TimeoutError' ? 'انتهت مهلة MediaFire' : 'تعذر الاتصال بـ MediaFire');
    }
    if ([301,302,303,307,308].includes(response.status)) {
      const location = response.headers.get('Location');
      if (!location) throw fail(502, 'تحويل MediaFire بلا عنوان');
      const next = safeWitcherHttps(new URL(location, current).href);
      if (!next || !trustedMediafireUrl(next)) throw fail(502, 'رفض تحويل MediaFire إلى نطاق غير مسموح');
      if (mediafireDirectHost.test(next.hostname)) return next.href;
      current = next; continue;
    }
    log('mediafire_page', { host: current.hostname, status: response.status });
    if (response.status === 403 || response.status === 503 || response.headers.get('cf-mitigated') === 'challenge') throw mediafireBlocked();
    if (!response.ok) throw fail(502, 'تعذر فتح صفحة MediaFire (HTTP ' + response.status + ')');
    const length = Number(response.headers.get('content-length') || 0);
    if (length > 3000000) throw fail(413, 'صفحة MediaFire أكبر من الحد المسموح');
    const html = await response.text();
    if (html.length > 3000000) throw fail(413, 'صفحة MediaFire أكبر من الحد المسموح');
    if (/<title>\s*Just a moment|challenge-platform|cf-chl-/i.test(html)) throw mediafireBlocked();
    const candidates = [];
    // صفحات MediaFire الحديثة تضع الرابط الحقيقي مشفراً بـ base64 في data-scrambled-url والـ href فارغ.
    for (const match of html.matchAll(/data-scrambled-url\s*=\s*["']([^"']+)["']/gi)) {
      try { candidates.push(atob(match[1].trim())); } catch { /* قيمة غير base64: نتجاهلها */ }
    }
    for (const match of html.matchAll(/<a\b([^>]*)>/gi)) {
      const attrs = match[1], href = attrs.match(/\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i);
      if (!href) continue;
      const id = attrs.match(/\bid\s*=\s*["']([^"']+)["']/i)?.[1] || '';
      const aria = attrs.match(/\baria-label\s*=\s*["']([^"']+)["']/i)?.[1] || '';
      if (id === 'downloadButton' || aria === 'Download file' || /download/i.test(attrs)) candidates.push(href[1] || href[2] || href[3]);
    }
    for (const raw of candidates) {
      const next = safeWitcherHttps(new URL(decodeMediafireHtml(raw), current).href);
      if (next && mediafireDirectHost.test(next.hostname) && next.pathname.length > 1) return next.href;
    }
    const fallback = html.match(/(?:https?:)?\/\/download\d+\.mediafire\.com\/[^\s"'<>\\]+/i)?.[0];
    if (fallback) {
      const next = safeWitcherHttps(new URL(decodeMediafireHtml(fallback), current).href);
      if (next && mediafireDirectHost.test(next.hostname) && next.pathname.length > 1) return next.href;
    }
    throw fail(404, 'لم يظهر رابط تنزيل مباشر في صفحة MediaFire');
  }
  throw fail(502, 'تجاوز MediaFire عدد التحويلات المسموح');
}
function normalizeWitcherPixeldrain(input) {
  const u = safeWitcherHttps(input);
  if (!u) throw fail(400, 'رابط Pixeldrain غير صالح');
  if (/(^|\.)pixeldrain\.com$/i.test(u.hostname)) {
    const id = u.pathname.match(/^\/u\/([A-Za-z0-9_-]+)\/?$/)?.[1];
    if (id) { u.pathname = '/api/file/' + id; u.search = ''; u.hash = ''; }
  }
  return u.href;
}

export function dedupeWitcherServers(items) {
  const seen = new Set();
  return (Array.isArray(items) ? items : []).filter(item => {
    const type = String(item?.serverType || '').toUpperCase();
    const quality = String(item?.quality || '');
    const originalUrl = String(item?.originalUrl || '');
    if (!['PD', 'MF', 'MF2', 'GOFILE', 'STREAMWISH', 'VIDHIDE'].includes(type) ||
        !/^https:\/\//i.test(originalUrl)) return false;
    const key = [type, quality, originalUrl].join('\\u0000');
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

async function cacheWitcherEpisode(env, animeId, episode, found) {
  const stamp = new Date().toISOString();
  // The modern and legacy Firestore collections overlap. Deduplicate across
  // both collections before inserting because D1 has a matching UNIQUE key.
  const items = dedupeWitcherServers(found.items);
  const statements = [env.DB.prepare('DELETE FROM episode_servers WHERE anime_id = ? AND episode_number = ?').bind(animeId, episode)];
  for (const item of items) {
    statements.push(env.DB.prepare('INSERT INTO episode_servers (anime_id,episode_number,server_type,quality,original_url,resolved_url,resolved_at,anime_path,source_episode_id,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)').bind(animeId, episode, item.serverType, item.quality, item.originalUrl, item.resolvedUrl || null, item.resolvedUrl ? stamp : null, found.animePath || '', found.sourceEpisodeId || '', stamp, stamp));
  }
  statements.push(env.DB.prepare('INSERT INTO episode_server_fetches (anime_id,episode_number,anime_path,source_episode_id,checked_at) VALUES (?,?,?,?,?) ON CONFLICT(anime_id,episode_number) DO UPDATE SET anime_path=excluded.anime_path,source_episode_id=excluded.source_episode_id,checked_at=excluded.checked_at').bind(animeId, episode, found.animePath || '', found.sourceEpisodeId || '', stamp));
  await env.DB.batch(statements);
  return stamp;
}

// ---------- وسيط بث PD / MF / MF2 ----------
// نطاقات الملف الفعلية المسموحة (بعد كل تحويل). أي نطاق آخر يُرفض قبل أن نطلب منه شيئاً (منع SSRF).
const PIXELDRAIN_FILE_HOST = /^(?:[a-z0-9-]+\.)*(?:pixeldrain\.(?:com|net|dev)|pixeldra\.in)$/i;
export const isAllowedFileHost = (serverType, hostname) =>
  serverType === 'PD' ? PIXELDRAIN_FILE_HOST.test(hostname) : mediafireDirectHost.test(hostname);
const SINGLE_RANGE = /^bytes=\d*-\d*$/;
const VIDEO_TYPES = { mp4: 'video/mp4', m4v: 'video/mp4', webm: 'video/webm' }; // غيرها يبقى كما أرسله المصدر ليقرره المتصفح بالفحص

function videoContentType(upstreamType, pathname) {
  if (upstreamType && !/^(application\/octet-stream|binary\/octet-stream)/i.test(upstreamType)) return upstreamType;
  const ext = pathname.split('.').pop().toLowerCase();
  return VIDEO_TYPES[ext] || upstreamType || 'application/octet-stream';
}

const streamError = (stage, status, message, extra = {}) => Object.assign(fail(status, message), { stage, ...extra });
// سجل منظم يظهر في Observability. لا نسجل الروابط كاملة ولا المفاتيح: اسم المضيف والحالة فقط.
const log = (step, data = {}) => console.log(JSON.stringify({ tag: 'stream', step, ...data }));

// رموز القيود الرسمية لدى Pixeldrain (https://pixeldrain.com/api). لا نتجاوزها: نبلّغ بها فقط.
const PIXELDRAIN_LIMITS = {
  hotlink_detected: 'Pixeldrain يمنع التشغيل الخارجي لهذا الملف (يلزم اشتراك مدفوع لرافعه أو لمنزّله)',
  file_rate_limited_captcha_required: 'Pixeldrain يطلب تحققاً بشرياً (CAPTCHA) لهذا الملف',
  ip_download_limited_captcha_required: 'Pixeldrain يطلب تحققاً بشرياً (CAPTCHA) لهذا العنوان',
  max_concurrent_downloads: 'بلغت الحد الأقصى للتنزيلات المتزامنة في Pixeldrain',
  transfer_limit_exceeded: 'بلغت حد نقل البيانات في Pixeldrain',
  download_limit_exceeded: 'بلغت حد التنزيلات في Pixeldrain'
};
function pixeldrainViewer(link) {
  const u = safeWitcherHttps(link);
  const id = u && /(^|\.)pixeldrain\.(com|net|dev)$/i.test(u.hostname) && u.pathname.match(/^\/(?:u|api\/file)\/([A-Za-z0-9_-]+)\/?$/)?.[1];
  return id ? 'https://pixeldrain.com/u/' + id : '';
}

/** يطلب الملف مع تتبع التحويلات يدوياً: كل قفزة يجب أن تبقى ضمن النطاقات المسموحة. */
async function fetchAllowed(serverType, startUrl, method, headers) {
  let current = startUrl;
  for (let hop = 0; hop < 5; hop++) {
    if (!isAllowedFileHost(serverType, current.hostname)) throw streamError('redirect', 502, 'حوّل مصدر الفيديو إلى نطاق غير مسموح: ' + current.hostname);
    let response;
    // المهلة لانتظار الترويسات فقط: AbortSignal.timeout كان يقطع جسم الفيديو نفسه بعد 30 ثانية.
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 30000);
    try { response = await fetch(current.href, { method, headers, redirect: 'manual', signal: controller.signal }); }
    catch { throw streamError('upstream', 502, 'تعذر جلب ملف الفيديو من المصدر', { code: 'upstream_unreachable' }); }
    finally { clearTimeout(timer); }
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get('Location');
      const next = location && safeWitcherHttps(new URL(location, current).href);
      if (!next) throw streamError('redirect', 502, 'تحويل غير صالح من مصدر الفيديو');
      response.body?.cancel?.();
      // رابط تنزيل MediaFire المنتهي يعيد التوجيه إلى صفحة الملف: نعامله كمنتهي لا كفيديو.
      if (serverType !== 'PD' && mediafirePageHosts.has(next.hostname)) return { response: new Response(null, { status: 410 }), url: current, expired: true };
      current = next;
      continue;
    }
    return { response, url: current };
  }
  throw streamError('redirect', 502, 'تحويلات كثيرة من مصدر الفيديو');
}

const GOFILE_USER_AGENT = 'Mozilla/5.0 (Linux; Android 14; Mobile) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Mobile Safari/537.36';
const GOFILE_LANGUAGE = 'en-US';
const GOFILE_WT_SALT = '12af056dacea0b';
const GOFILE_WT_WINDOW_SECONDS = 14400;

async function gofileWebsiteToken(accountToken, windowOffset = 0) {
  const window = Math.floor(Date.now() / 1000 / GOFILE_WT_WINDOW_SECONDS) + windowOffset;
  const input = GOFILE_USER_AGENT + '::' + GOFILE_LANGUAGE + '::' + accountToken + '::' + window + '::' + GOFILE_WT_SALT;
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input));
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
}

async function getGoFileSession(env, forceRefresh = false) {
  if (!forceRefresh) {
    const saved = await env.DB.prepare('SELECT token, expires_at FROM gofile_sessions WHERE id = 1').first();
    if (saved?.token && Date.parse(saved.expires_at) > Date.now() + 30000) return saved.token;
  }
  if (!gofileAccountFlight) {
    gofileAccountFlight = (async () => {
      const response = await fetch('https://api.gofile.io/accounts', {
        method: 'POST',
        headers: {
          'Accept': 'application/json',
          'X-BL': GOFILE_LANGUAGE,
          'Origin': 'https://gofile.io',
          'Referer': 'https://gofile.io/'
        }
      });
      if (response.status === 429) {
        const retryAfter = response.headers.get('Retry-After');
        throw streamError('resolve', 429, 'GoFile فرض حدّاً مؤقتاً للطلبات' + (retryAfter ? '، أعد المحاولة بعد ' + retryAfter + ' ثانية' : '، انتظر قبل إعادة المحاولة'));
      }
      const payload = await response.json().catch(() => null);
      if (!response.ok || payload?.status !== 'ok') {
        throw streamError('resolve', 502, 'تعذر إنشاء جلسة GoFile عبر الخادم (' + (payload?.status || 'HTTP ' + response.status) + ')');
      }
      const token = String(payload?.data?.token || '');
      if (!token) throw streamError('resolve', 502, 'لم يُرجع GoFile رمز جلسة صالحاً');
      const now = new Date();
      const expires = new Date(now.getTime() + 20 * 60 * 60 * 1000).toISOString();
      await env.DB.prepare('INSERT INTO gofile_sessions (id, token, expires_at, updated_at) VALUES (1, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET token=excluded.token, expires_at=excluded.expires_at, updated_at=excluded.updated_at').bind(token, expires, now.toISOString()).run();
      return token;
    })().finally(() => { gofileAccountFlight = null; });
  }
  return await gofileAccountFlight;
}

export function selectGoFileVideo(children) {
  const files = [];
  const allowedHost = /(^|\.)gofile\.io$/i;
  const videoName = /\.(mp4|mkv|webm|m4v|mov|avi|ts|m3u8)$/i;
  const seen = new Set();
  const walk = (items, depth = 0) => {
    if (!items || typeof items !== 'object' || depth > 8) return;
    const values = Array.isArray(items) ? items : (items.name || items.link || items.directLink || items.downloadUrl || items.url ? [items] : Object.values(items));
    for (const item of values) {
      if (!item || typeof item !== 'object') continue;
      const name = String(item.name || item.filename || '').trim();
      const rawLink = item.link || item.directLink || item.downloadUrl || item.url || '';
      const target = safeWitcherHttps(rawLink);
      const filename = String(name || (target ? target.pathname : '')).split(/[?#]/, 1)[0];
      const mime = String(item.mimetype || item.mimeType || item.contentType || '').toLowerCase();
      const type = String(item.type || '').toLowerCase();
      const isVideo = videoName.test(filename) || mime.startsWith('video/');
      const isFile = type === 'file' || type === '' || type === 'video';
      if (target && isFile && isVideo && allowedHost.test(target.hostname) && !seen.has(target.href)) {
        seen.add(target.href);
        files.push({ name: name || filename.split('/').pop() || 'video', url: target.href });
      }
      if (item.children) walk(item.children, depth + 1);
    }
  };
  walk(children);
  if (!files.length) return null;
  const qualityRank = name => Number((String(name).match(/(2160|1440|1080|720|480|360)p?/i) || [])[1] || 0);
  files.sort((a, b) => qualityRank(a.name) - qualityRank(b.name));
  return files[files.length - 1];
}

async function resolveWitcherGoFile(originalUrl, env) {
  const page = safeWitcherHttps(originalUrl);
  if (!page || page.hostname.toLowerCase() !== 'gofile.io' || !/^\/d\/[A-Za-z0-9_-]+\/?$/.test(page.pathname)) {
    throw streamError('resolve', 400, 'رابط GoFile غير صالح');
  }
  const contentId = page.pathname.replace(/\/$/, '').split('/').pop();
  let token = await getGoFileSession(env);
  let contentResponse;
  let payload = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    const wt = await gofileWebsiteToken(token);
    contentResponse = await fetch('https://api.gofile.io/contents/' + encodeURIComponent(contentId) + '?page=1&pageSize=1000&maxdepth=4&sortField=createTime&sortDirection=-1', {
      headers: {
        'Authorization': 'Bearer ' + token,
        'X-Website-Token': wt,
        'X-BL': GOFILE_LANGUAGE,
        'Accept': 'application/json',
        'Origin': 'https://gofile.io',
        'Referer': 'https://gofile.io/',
        'User-Agent': GOFILE_USER_AGENT
      }
    });
    payload = await contentResponse.json().catch(() => null);
    if (contentResponse.status !== 401 && contentResponse.status !== 403 &&
        payload?.status !== 'error-token') break;
    await env.DB.prepare('DELETE FROM gofile_sessions WHERE id = 1 AND token = ?').bind(token).run();
    token = await getGoFileSession(env, true);
  }
  if (contentResponse.status === 429) {
    const retryAfter = contentResponse.headers.get('Retry-After');
    throw streamError('resolve', 429, 'GoFile قيّد قراءة الملفات مؤقتاً' + (retryAfter ? '، أعد المحاولة بعد ' + retryAfter + ' ثانية' : '، انتظر قليلاً ثم أعد المحاولة'));
  }
  if (contentResponse.status === 401) throw streamError('resolve', 502, 'رفض GoFile جلسة الحساب بعد إعادة إنشائها (HTTP 401)');
  if (!contentResponse.ok) throw streamError('resolve', 502, 'تعذر قراءة ملفات GoFile عبر الخادم (HTTP ' + contentResponse.status + ')');
  if (!payload || payload.status !== 'ok') throw streamError('resolve', 502, 'GoFile رفض بيانات الجلسة (' + (payload?.status || 'استجابة غير صالحة') + ')');
  const selectedFile = selectGoFileVideo(payload?.data);
  if (!selectedFile) throw streamError('resolve', 404, 'لم يُعثر على فيديو داخل مجلد GoFile');
  return { resolvedUrl: selectedFile.url, headers: { Referer: 'https://gofile.io/', Origin: 'https://gofile.io', 'User-Agent': 'Mozilla/5.0' } };
}

async function streamEpisodeServer(request, env, url) {
  const animeId = Number(url.searchParams.get('animeId')), episode = Number(url.searchParams.get('episode'));
  const serverType = String(url.searchParams.get('serverType') || '').toUpperCase();
  const quality = String(url.searchParams.get('quality') || '').slice(0, 40);
  if (!Number.isInteger(animeId) || animeId <= 0 || !Number.isFinite(episode) || episode < 0 || !['PD', 'MF', 'MF2'].includes(serverType)) throw streamError('request', 400, 'بيانات البث غير صالحة');
  const context = { animeId, episode, serverType, quality };
  log('request', { ...context, method: request.method, range: request.headers.get('Range') || '' });
  let row;
  try {
    row = await env.DB.prepare('SELECT original_url, resolved_url, resolved_at FROM episode_servers WHERE anime_id = ? AND episode_number = ? AND server_type = ? AND quality = ? ORDER BY updated_at DESC LIMIT 1').bind(animeId, episode, serverType, quality).first();
  } catch { throw streamError('d1', 500, 'فشل القراءة من D1'); }
  if (!row) throw streamError('lookup', 404, 'رابط السيرفر غير موجود في الكاش');

  log('d1', { ...context, found: true, cached: Boolean(row.resolved_url) });
  const viewerUrl = serverType === 'PD' ? pixeldrainViewer(row.original_url) : safeWitcherHttps(row.original_url)?.href || '';
  const resolve = async () => {
    const resolved = serverType === 'PD' ? normalizeWitcherPixeldrain(row.original_url) : await resolveWitcherMediaFire(row.original_url);
    const stamp = new Date().toISOString();
    await env.DB.prepare('UPDATE episode_servers SET resolved_url = ?, resolved_at = ?, updated_at = ? WHERE anime_id = ? AND episode_number = ? AND server_type = ? AND quality = ? AND original_url = ?')
      .bind(resolved, stamp, stamp, animeId, episode, serverType, quality, row.original_url).run().catch(() => {});
    return resolved;
  };
  const fresh = row.resolved_url && row.resolved_at && Date.now() - Date.parse(row.resolved_at) < 600000;
  let upstream = fresh ? row.resolved_url : '';
  let fromCache = Boolean(upstream);
  if (!upstream) {
    try { upstream = await resolve(); }
    catch (error) { throw streamError('resolve', error.status || 502, error.message, { code: error.code, viewerUrl }); }
  }

  const headers = new Headers({ Accept: '*/*' });
  const range = request.headers.get('Range');
  if (range && SINGLE_RANGE.test(range.trim())) headers.set('Range', range.trim());
  // آلية رسمية اختيارية: مفتاح API لحساب Pixeldrain مدفوع، يُضبط سراً باسم PIXELDRAIN_API_KEY.
  // fetchAllowed لا يطلب في PD إلا نطاقات Pixeldrain، فلا يتسرب المفتاح إلى غيرها.
  if (serverType === 'PD' && env.PIXELDRAIN_API_KEY) headers.set('Authorization', 'Basic ' + btoa(':' + env.PIXELDRAIN_API_KEY));
  const attempt = async link => {
    const target = safeWitcherHttps(link);
    if (!target) throw streamError('resolve', 502, 'رابط الملف غير صالح');
    let result = await fetchAllowed(serverType, target, request.method, headers);
    // بعض المضيفين لا يدعمون HEAD: نطلب GET ونتجاهل الجسم.
    if (request.method === 'HEAD' && [405, 501].includes(result.response.status)) {
      result = await fetchAllowed(serverType, target, 'GET', headers);
      result.response.body?.cancel?.();
    }
    return result;
  };
  let { response, url: finalUrl, expired } = await attempt(upstream);
  // الرابط المحفوظ انتهت صلاحيته: نعيد الحل مرة واحدة ولا نخزن الفاشل.
  // رابط Pixeldrain ثابت (من معرف الملف) فلا فائدة من إعادة حله عند الرفض.
  if (serverType !== 'PD' && fromCache && [401, 403, 404, 410].includes(response.status)) {
    response.body?.cancel?.();
    await env.DB.prepare('UPDATE episode_servers SET resolved_url = NULL, resolved_at = NULL WHERE anime_id = ? AND episode_number = ? AND server_type = ? AND quality = ? AND original_url = ?')
      .bind(animeId, episode, serverType, quality, row.original_url).run().catch(() => {});
    try { upstream = await resolve(); }
    catch (error) { throw streamError('resolve', error.status || 502, error.message, { code: error.code, viewerUrl }); }
    ({ response, url: finalUrl, expired } = await attempt(upstream));
  }
  log('upstream', { ...context, host: finalUrl.hostname, status: response.status, type: response.headers.get('Content-Type') || '' });
  const forget = () => env.DB.prepare('UPDATE episode_servers SET resolved_url = NULL, resolved_at = NULL WHERE anime_id = ? AND episode_number = ? AND server_type = ? AND quality = ? AND original_url = ?')
    .bind(animeId, episode, serverType, quality, row.original_url).run().catch(() => {});
  if (expired) {
    await forget();
    throw streamError('upstream', 502, 'رابط MediaFire المباشر منتهٍ أو أعاد التوجيه إلى صفحة الملف', { code: 'mediafire_link_expired', viewerUrl });
  }
  if (![200, 206, 416].includes(response.status)) {
    const body = (await response.text().catch(() => '')).slice(0, 2000);
    let value = '';
    try { value = String(JSON.parse(body).value || ''); } catch {}
    if (serverType === 'PD' && Object.hasOwn(PIXELDRAIN_LIMITS, value)) throw streamError('upstream', 403, PIXELDRAIN_LIMITS[value] + ' (' + value + ')', { code: value, viewerUrl });
    // نص الرفض يظهر في الرسالة ليعرف المستخدم السبب الحقيقي، دون صفحات HTML كاملة.
    const detail = /^\s*</.test(body) ? '' : body.replace(/\s+/g, ' ').slice(0, 160);
    throw streamError('upstream', response.status === 403 ? 502 : response.status, 'مصدر الفيديو رفض طلب التشغيل (HTTP ' + response.status + ')' + (detail ? ': ' + detail : ''), { code: 'upstream_rejected', viewerUrl });
  }
  // صفحة HTML أو JSON ليست فيديو مهما كانت حالتها: لا نعرض 200 لها.
  if (response.status !== 416 && /^(text\/|application\/(json|xhtml))/i.test(response.headers.get('Content-Type') || '')) {
    response.body?.cancel?.();
    await forget();
    throw streamError('verify', 502, 'المصدر أرسل صفحة ويب بدل ملف الفيديو', { code: 'not_video', viewerUrl });
  }
  let filePath = finalUrl.pathname;
  try { filePath = decodeURIComponent(filePath); } catch {}
  if (ARCHIVE_FILE.test(filePath)) {
    response.body?.cancel?.();
    throw streamError('verify', 415, 'الملف أرشيف مضغوط وليس فيديو قابلاً للتشغيل', { code: 'archive_file', viewerUrl });
  }
  log('stream', { ...context, status: response.status, length: response.headers.get('Content-Length') || '' });
  const out = new Headers({
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET,HEAD,OPTIONS',
    'Access-Control-Allow-Headers': 'Range,Content-Type,X-AZ-App-Version,X-AZ-Release-Id,X-AZ-Build-Id,X-AZ-Certificate-SHA256',
    'Access-Control-Expose-Headers': 'Accept-Ranges,Content-Length,Content-Range,Content-Type',
    'Cache-Control': 'no-store',
    'Accept-Ranges': response.headers.get('Accept-Ranges') || 'bytes',
    'Content-Type': videoContentType(response.headers.get('Content-Type'), finalUrl.pathname)
  });
  for (const name of ['Content-Length', 'Content-Range']) {
    const value = response.headers.get(name);
    if (value) out.set(name, value);
  }
  return new Response(request.method === 'HEAD' ? null : response.body, { status: response.status, headers: out });
}


const AUTH_SESSION_DAYS = 30;
const authRandom = n => crypto.getRandomValues(new Uint8Array(n));
const authHex = bytes => Array.from(bytes, b => b.toString(16).padStart(2,'0')).join('');
const authToken = () => authHex(authRandom(32));
const authId = () => 'AZ-' + authHex(authRandom(8)).toUpperCase();
const authEmail = value => String(value || '').trim().toLowerCase().slice(0,254);
const authUsername = value => String(value || '').trim().toLowerCase();
async function passwordHash(password, saltHex) {
  const salt = saltHex ? Uint8Array.from(saltHex.match(/.{2}/g).map(x=>parseInt(x,16))) : authRandom(16);
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({ name:'PBKDF2', hash:'SHA-256', salt, iterations:100000 }, key, 256);
  return { salt:authHex(salt), hash:authHex(new Uint8Array(bits)) };
}
async function authUser(request, env) {
  const token = String(request.headers.get('Authorization') || '').replace(/^Bearer\s+/i,'').trim();
  if (!/^[a-f0-9]{64}$/i.test(token)) throw fail(401,'يلزم تسجيل الدخول');
  const row = await env.DB.prepare(`SELECT u.id,u.user_id,u.email,u.username,u.display_name,u.avatar_url,u.total_watch_seconds
    FROM user_sessions s JOIN users u ON u.id=s.user_id
    WHERE s.token_hash=? AND s.expires_at > ?`).bind(await sha256(token),new Date().toISOString()).first();
  if (!row) throw fail(401,'انتهت الجلسة؛ سجل الدخول مجدداً');
  return row;
}
function publicUser(row) {
  return { id:row.user_id,email:row.email,username:row.username,name:row.display_name,avatar:row.avatar_url || '',watchSeconds:Number(row.total_watch_seconds)||0 };
}
async function issueSession(env, userId) {
  const token = authToken(), now = Date.now(), expires = new Date(now + AUTH_SESSION_DAYS*86400000).toISOString();
  await env.DB.prepare('INSERT INTO user_sessions(token_hash,user_id,expires_at,created_at) VALUES(?,?,?,?)')
    .bind(await sha256(token),userId,expires,new Date(now).toISOString()).run();
  return { token, expiresAt:expires };
}
async function authBody(request) {
  const body=await request.json().catch(()=>null);
  if (!body || typeof body!=='object' || Array.isArray(body)) throw fail(400,'بيانات الطلب غير صالحة');
  return body;
}

export default {
  async fetch(request, env) {
    try {
      if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET,HEAD,POST,PUT,DELETE,OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type,Authorization,Range,X-AZ-App-Version,X-AZ-Release-Id,X-AZ-Build-Id,X-AZ-Certificate-SHA256' } });
      const url = new URL(request.url);
      const [version, resource, raw] = url.pathname.split('/').filter(Boolean);
      // Public dashboard shell; all policy writes still require owner authentication below.
      if (url.pathname === '/admin' || url.pathname === '/admin/') {
        return new Response(AZ_SHIELD_ADMIN_HTML, { status: 200, headers: {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
          'Referrer-Policy': 'no-referrer',
          'Access-Control-Allow-Origin': '*'
        } });
      }

      const authRoute = version === 'v1' && resource === 'auth' && ['register','login','google','me','profile','watchtime','logout'].includes(raw || '');
      if (authRoute) {
        if (raw === 'register' && request.method === 'POST') {
          let stage = 'validate';
          try {
            const body=await authBody(request), email=authEmail(body.email), username=authUsername(body.username), name=String(body.name||'').trim().slice(0,60), password=String(body.password||'');
            if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw fail(400,'البريد الإلكتروني غير صالح');
            if (!/^[a-z0-9_]{3,24}$/.test(username)) throw fail(400,'اسم المستخدم يجب أن يكون 3 إلى 24 حرفاً إنجليزياً أو رقماً أو _');
            if (password.length < 8 || password.length > 128) throw fail(400,'كلمة المرور يجب أن تكون 8 أحرف على الأقل');
            if (!name) throw fail(400,'أدخل اسمك');

            stage = 'db_lookup';
            const exists=await env.DB.prepare('SELECT 1 FROM users WHERE email=? OR username=?').bind(email,username).first();
            if (exists) throw fail(409,'البريد الإلكتروني أو اسم المستخدم مستخدم بالفعل');

            stage = 'password_hash';
            const {salt,hash}=await passwordHash(password), id=authId(), stamp=new Date().toISOString();

            stage = 'user_insert';
            const created=await env.DB.prepare(`INSERT INTO users(user_id,email,username,display_name,password_salt,password_hash,created_at,updated_at)
              VALUES(?,?,?,?,?,?,?,?) RETURNING id,user_id,email,username,display_name,avatar_url,total_watch_seconds`)
              .bind(id,email,username,name,salt,hash,stamp,stamp).first();
            if (!created) throw new Error('User INSERT returned no row');

            stage = 'session_insert';
            const session=await issueSession(env,created.id);
            return json({user:publicUser(created),...session},201);
          } catch (error) {
            if (error.status) throw error;
            console.error('auth_register_failed', JSON.stringify({ stage, message: String(error?.message || error).slice(0, 220) }));
            throw Object.assign(new Error('تعذر إكمال التسجيل'), {
              stage: 'auth_register_' + stage,
              code: 'AUTH_REGISTER_' + stage.toUpperCase()
            });
          }
        }
        if (raw === 'login' && request.method === 'POST') {
          const body=await authBody(request), email=authEmail(body.email), password=String(body.password||'');
          const row=await env.DB.prepare('SELECT * FROM users WHERE email=? AND auth_provider=?').bind(email,'password').first();
          if (!row || !password || password.length>128) throw fail(401,'البريد الإلكتروني أو كلمة المرور غير صحيحة');
          const checked=await passwordHash(password,row.password_salt);
          if (checked.hash!==row.password_hash) throw fail(401,'البريد الإلكتروني أو كلمة المرور غير صحيحة');
          const session=await issueSession(env,row.id);
          return json({user:publicUser(row),...session});
        }
        if (raw === 'google' && request.method === 'POST') {
          if (!env.GOOGLE_CLIENT_ID) throw fail(503,'تسجيل Google يحتاج إعداد Client ID في Cloudflare أولاً');
          const body=await authBody(request), credential=String(body.credential||'');
          if (!credential || credential.length>10000) throw fail(400,'بيانات Google غير صالحة');
          const verify=await fetch('https://oauth2.googleapis.com/tokeninfo?id_token='+encodeURIComponent(credential),{signal:AbortSignal.timeout(10000)});
          const claims=await verify.json().catch(()=>null);
          if (!verify.ok || claims?.aud!==env.GOOGLE_CLIENT_ID || claims?.email_verified!=='true' || !claims?.sub || !claims?.email) throw fail(401,'تعذر التحقق من حساب Google');
          const email=authEmail(claims.email), googleId=String(claims.sub), stamp=new Date().toISOString();
          let row=await env.DB.prepare('SELECT * FROM users WHERE google_sub=? OR email=?').bind(googleId,email).first();
          if (row && row.google_sub && row.google_sub!==googleId) throw fail(409,'البريد مرتبط بحساب آخر');
          if (!row) {
            let username='user_'+googleId.replace(/[^a-z0-9]/gi,'').slice(-12).toLowerCase();
            const collision=await env.DB.prepare('SELECT 1 FROM users WHERE username=?').bind(username).first();
            if(collision) username=username+'_'+authHex(authRandom(2));
            row=await env.DB.prepare(`INSERT INTO users(user_id,email,username,display_name,avatar_url,google_sub,auth_provider,created_at,updated_at)
              VALUES(?,?,?,?,?,?,'google',?,?) RETURNING *`)
              .bind(authId(),email,username,String(claims.name||username).slice(0,60),String(claims.picture||'').startsWith('https://')?String(claims.picture).slice(0,1000):'',googleId,stamp,stamp).first();
          } else if (!row.google_sub) {
            await env.DB.prepare("UPDATE users SET google_sub=?,auth_provider='google',updated_at=? WHERE id=?").bind(googleId,stamp,row.id).run();
            row=await env.DB.prepare('SELECT * FROM users WHERE id=?').bind(row.id).first();
          }
          const session=await issueSession(env,row.id);
          return json({user:publicUser(row),...session});
        }
        const user=await authUser(request,env);
        if (raw==='me' && request.method==='GET') return json({user:publicUser(user)});
        if (raw==='logout' && request.method==='POST') {
          const token=String(request.headers.get('Authorization')||'').replace(/^Bearer\s+/i,'').trim();
          await env.DB.prepare('DELETE FROM user_sessions WHERE token_hash=?').bind(await sha256(token)).run();
          return json({ok:true});
        }
        if (raw==='profile' && request.method==='PUT') {
          const body=await authBody(request), username=body.username===undefined?user.username:authUsername(body.username);
          const name=body.name===undefined?user.display_name:String(body.name).trim().slice(0,60);
          const avatar=body.avatar===undefined?(user.avatar_url||''):String(body.avatar||'').trim();
          if(!/^[a-z0-9_]{3,24}$/.test(username)) throw fail(400,'اسم المستخدم غير صالح');
          if(!name) throw fail(400,'الاسم لا يمكن أن يكون فارغاً');
          if(avatar && (!/^https:\/\//i.test(avatar)||avatar.length>1000)) throw fail(400,'رابط الصورة يجب أن يبدأ بـ https');
          try {
            const row=await env.DB.prepare('UPDATE users SET username=?,display_name=?,avatar_url=?,updated_at=? WHERE id=? RETURNING user_id,email,username,display_name,avatar_url,total_watch_seconds')
              .bind(username,name,avatar,new Date().toISOString(),user.id).first();
            return json({user:publicUser(row)});
          } catch { throw fail(409,'اسم المستخدم مستخدم بالفعل'); }
        }
        if (raw==='watchtime' && request.method==='POST') {
          const body=await authBody(request), seconds=Math.floor(Number(body.seconds));
          if(!Number.isInteger(seconds)||seconds<1||seconds>60) throw fail(400,'مدة المشاهدة غير صالحة');
          const row=await env.DB.prepare('UPDATE users SET total_watch_seconds=total_watch_seconds+?,updated_at=? WHERE user_id=? RETURNING total_watch_seconds')
            .bind(seconds,new Date().toISOString(),user.user_id).first();
          return json({watchSeconds:Number(row.total_watch_seconds)||0});
        }
      }
      // ---------- حسابات AnimeHub الاجتماعية: الصور، المفضلة، المكتبة، الإنجاز والتعليقات ----------
      if (version === 'v1' && resource === 'social') {
        const parts = url.pathname.split('/').filter(Boolean);
        const action = parts[2] || '';
        const stamp = new Date().toISOString();
        const requireUser = async () => authUser(request, env);
        if (action === 'profile' && parts[3] && request.method === 'GET') {
          const target = await env.DB.prepare('SELECT user_id,username,display_name,avatar_url,total_watch_seconds,created_at FROM users WHERE user_id=?').bind(parts[3]).first();
          if (!target) throw fail(404, 'الحساب غير موجود');
          const [completed, favorites, library] = await Promise.all([
            env.DB.prepare('SELECT COUNT(*) AS n FROM user_completed_episodes WHERE user_id=?').bind(target.user_id).first(),
            env.DB.prepare("SELECT anime_json FROM user_anime_lists WHERE user_id=? AND kind='favorite' ORDER BY created_at DESC").bind(target.user_id).all(),
            env.DB.prepare("SELECT anime_json FROM user_anime_lists WHERE user_id=? AND kind='library' ORDER BY created_at DESC").bind(target.user_id).all()
          ]);
          const decodeList = rows => (rows.results || []).map(row => { try { return JSON.parse(row.anime_json); } catch { return null; } }).filter(Boolean);
          return json({ profile:{id:target.user_id,username:target.username,name:target.display_name,avatar:target.avatar_url||'',watchSeconds:Number(target.total_watch_seconds)||0,createdAt:target.created_at}, completedEpisodes:Number(completed?.n)||0, favorites:decodeList(favorites), library:decodeList(library) });
        }
        if (action === 'comments' && parts[3] && parts[4]) {
          const animeId=String(parts[3]).slice(0,80), episode=String(parts[4]).slice(0,24);
          if (request.method === 'GET') {
            const rows=await env.DB.prepare(`SELECT c.id,c.body,c.created_at,COALESCE(f.is_spoiler,0) AS is_spoiler,u.user_id,u.username,u.display_name,u.avatar_url
              FROM episode_comments c JOIN users u ON u.id=c.author_id LEFT JOIN episode_comment_flags f ON f.comment_id=c.id
              WHERE c.anime_id=? AND c.episode_number=? ORDER BY c.id DESC LIMIT 100`).bind(animeId,episode).all();
            const replyRows=await env.DB.prepare(`SELECT r.id,r.comment_id,r.body,r.created_at,u.user_id,u.username,u.display_name,u.avatar_url
              FROM episode_comment_replies r JOIN users u ON u.id=r.author_id
              WHERE r.anime_id=? AND r.episode_number=? ORDER BY r.id ASC LIMIT 300`).bind(animeId,episode).all();
            const replies=new Map();
            for(const row of replyRows.results){const list=replies.get(row.comment_id)||[];list.push({id:row.id,text:row.body,isSpoiler:Boolean(row.is_spoiler),createdAt:row.created_at,user:{id:row.user_id,username:row.username,name:row.display_name,avatar:row.avatar_url||''}});replies.set(row.comment_id,list);}
            return json({items:rows.results.reverse().map(row=>({id:row.id,text:row.body,isSpoiler:Boolean(row.is_spoiler),createdAt:row.created_at,user:{id:row.user_id,username:row.username,name:row.display_name,avatar:row.avatar_url||''},replies:replies.get(row.id)||[]}))});
          }
          if (request.method === 'POST') {
            const user=await requireUser(), body=await authBody(request), text=String(body.text||'').trim();
            if (!text || text.length>1000) throw fail(400,'اكتب نصاً من 1 إلى 1000 حرف');
            const parentCommentId=body.parentCommentId==null?null:Number(body.parentCommentId);
            if(parentCommentId!==null){
              if(!Number.isSafeInteger(parentCommentId)||parentCommentId<=0)throw fail(400,'التعليق المراد الرد عليه غير صالح');
              const parent=await env.DB.prepare('SELECT id FROM episode_comments WHERE id=? AND anime_id=? AND episode_number=?').bind(parentCommentId,animeId,episode).first();
              if(!parent)throw fail(404,'التعليق الأصلي غير موجود');
              const recent=await env.DB.prepare("SELECT COUNT(*) AS n FROM episode_comment_replies WHERE author_id=? AND created_at>?").bind(user.id,new Date(Date.now()-60000).toISOString()).first();
              if(Number(recent?.n||0)>=10)throw fail(429,'انتظر قليلاً قبل إضافة رد آخر');
              const row=await env.DB.prepare('INSERT INTO episode_comment_replies(comment_id,anime_id,episode_number,author_id,body,created_at) VALUES(?,?,?,?,?,?) RETURNING id,body,created_at')
                .bind(parentCommentId,animeId,episode,user.id,text,stamp).first();
              return json({item:{id:row.id,text:row.body,createdAt:row.created_at,user:{id:user.user_id,username:user.username,name:user.display_name,avatar:user.avatar_url||''}}},201);
            }
            const recent=await env.DB.prepare("SELECT COUNT(*) AS n FROM episode_comments WHERE author_id=? AND created_at>?").bind(user.id,new Date(Date.now()-60000).toISOString()).first();
            if (Number(recent?.n||0)>=5) throw fail(429,'انتظر قليلاً قبل إضافة تعليق آخر');
            const row=await env.DB.prepare('INSERT INTO episode_comments(anime_id,episode_number,author_id,body,created_at) VALUES(?,?,?,?,?) RETURNING id,body,created_at')
              .bind(animeId,episode,user.id,text,stamp).first();
            const isSpoiler=body.isSpoiler===true;
            if(isSpoiler)await env.DB.prepare('INSERT INTO episode_comment_flags(comment_id,is_spoiler) VALUES(?,1) ON CONFLICT(comment_id) DO UPDATE SET is_spoiler=1').bind(row.id).run();
            return json({item:{id:row.id,text:row.body,isSpoiler,createdAt:row.created_at,user:{id:user.user_id,username:user.username,name:user.display_name,avatar:user.avatar_url||''},replies:[]}},201);
          }
        }
        if (action === 'favorites' || action === 'library') {
          const user=await requireUser(), kind=action==='favorites'?'favorite':'library';
          if (request.method === 'GET') {
            const rows=await env.DB.prepare('SELECT anime_json FROM user_anime_lists WHERE user_id=? AND kind=? ORDER BY created_at DESC').bind(user.user_id,kind).all();
            return json({items:rows.results.map(row=>{try{return JSON.parse(row.anime_json)}catch{return null}}).filter(Boolean)});
          }
          if (request.method === 'POST' || request.method === 'DELETE') {
            const body=await authBody(request), animeId=String(body.animeId||'').slice(0,80);
            if (!animeId) throw fail(400,'معرّف الأنمي غير صالح');
            if (request.method==='DELETE') await env.DB.prepare('DELETE FROM user_anime_lists WHERE user_id=? AND kind=? AND anime_id=?').bind(user.user_id,kind,animeId).run();
            else {
              const anime=body.anime && typeof body.anime==='object' ? body.anime : {id:animeId,title:String(body.title||'')};
              await env.DB.prepare('INSERT INTO user_anime_lists(user_id,kind,anime_id,anime_json,created_at) VALUES(?,?,?,?,?) ON CONFLICT(user_id,kind,anime_id) DO UPDATE SET anime_json=excluded.anime_json,created_at=excluded.created_at')
                .bind(user.user_id,kind,animeId,JSON.stringify(anime).slice(0,20000),stamp).run();
            }
            return json({ok:true});
          }
        }
        if (action === 'progress' && request.method === 'POST') {
          const user=await requireUser(), body=await authBody(request), animeId=String(body.animeId||'').slice(0,80), episode=String(body.episode||'').slice(0,24);
          if (!animeId || !episode) throw fail(400,'بيانات الحلقة غير صالحة');
          await env.DB.prepare('INSERT OR IGNORE INTO user_completed_episodes(user_id,anime_id,episode_number,completed_at) VALUES(?,?,?,?)').bind(user.user_id,animeId,episode,stamp).run();
          const count=await env.DB.prepare('SELECT COUNT(*) AS n FROM user_completed_episodes WHERE user_id=?').bind(user.user_id).first();
          return json({ok:true,completedEpisodes:Number(count?.n)||0});
        }
        if (action === 'history') {
          const user = await requireUser();
          if (request.method === 'GET') {
            const row = await env.DB.prepare('SELECT history_json, updated_at FROM user_watch_history WHERE user_id=?').bind(user.user_id).first();
            let history = {};
            try { history = row?.history_json ? JSON.parse(row.history_json) : {}; } catch {}
            return json({ history, updatedAt: row?.updated_at || '' });
          }
          if (request.method === 'PUT') {
            const body = await authBody(request);
            const history = body.history;
            if (!history || typeof history !== 'object' || Array.isArray(history)) throw fail(400, 'سجل المشاهدة غير صالح');
            const serialized = JSON.stringify(history);
            if (serialized.length > 200000) throw fail(413, 'سجل المشاهدة كبير جداً');
            await env.DB.prepare('INSERT INTO user_watch_history(user_id,history_json,updated_at) VALUES(?,?,?) ON CONFLICT(user_id) DO UPDATE SET history_json=excluded.history_json,updated_at=excluded.updated_at')
              .bind(user.user_id, serialized, stamp).run();
            return json({ ok: true, updatedAt: stamp });
          }
        }
        if (action === 'avatar' && parts[3] && request.method === 'GET') {
          const row=await env.DB.prepare('SELECT path,mime FROM user_avatars WHERE user_id=?').bind(parts[3]).first();
          if (!row) throw fail(404,'الصورة غير موجودة');
          const bytes=await createStorage(env).get(row.path);
          if (!bytes) throw fail(404,'الصورة غير موجودة');
          return new Response(bytes,{headers:{'Content-Type':row.mime,'Cache-Control':'public, max-age=3600','Access-Control-Allow-Origin':'*','X-Content-Type-Options':'nosniff'}});
        }
        if (action === 'avatar' && request.method === 'POST') {
          const user=await requireUser(), form=await request.formData(), file=form.get('image');
          if (!file || typeof file.arrayBuffer!=='function') throw fail(400,'اختر صورة أولاً');
          if (file.size<1 || file.size>2*1024*1024) throw fail(413,'حجم الصورة يجب ألا يتجاوز 2 ميغابايت');
          const mime=String(file.type||'').toLowerCase(), allowed={'image/jpeg':'jpg','image/png':'png','image/webp':'webp'};
          if (!allowed[mime]) throw fail(415,'الصيغ المدعومة: JPG وPNG وWebP');
          const bytes=new Uint8Array(await file.arrayBuffer());
          const valid=mime==='image/jpeg' ? bytes[0]===0xff&&bytes[1]===0xd8&&bytes[2]===0xff
            : mime==='image/png' ? bytes.slice(0,8).join(',')==='137,80,78,71,13,10,26,10'
            : bytes.length>12&&String.fromCharCode(...bytes.slice(0,4))==='RIFF'&&String.fromCharCode(...bytes.slice(8,12))==='WEBP';
          if (!valid) throw fail(415,'محتوى الصورة غير صالح');
          const path='avatars/'+user.user_id+'.'+allowed[mime], storage=createStorage(env), encoded=await storage.encode(bytes);
          await storage.put(path,encoded);
          await env.DB.prepare('INSERT INTO user_avatars(user_id,path,mime,updated_at) VALUES(?,?,?,?) ON CONFLICT(user_id) DO UPDATE SET path=excluded.path,mime=excluded.mime,updated_at=excluded.updated_at').bind(user.user_id,path,mime,stamp).run();
          const avatar=new URL('/v1/social/avatar/'+encodeURIComponent(user.user_id)+'?v='+Date.now(),url.origin).href;
          await env.DB.prepare('UPDATE users SET avatar_url=?,updated_at=? WHERE user_id=?').bind(avatar,stamp,user.user_id).run();
          return json({avatar});
        }
        throw fail(404,'مسار اجتماعي غير معروف');
      }
      // Public read-only AZ Shield policy. No client can mutate policy through this route.
      const shieldPolicyRoute = version === 'v1' && resource === 'shield' && raw === 'policy';
      if (shieldPolicyRoute) {
        if (request.method !== 'GET') throw fail(405, 'طريقة الطلب غير مدعومة');
        const row = await env.DB.prepare('SELECT enabled, emergency_disabled, minimum_version, policy_json, updated_at FROM az_shield_policy WHERE id = 1').first();
        let configured = {};
        try { configured = row?.policy_json ? JSON.parse(row.policy_json) : {}; } catch {}
        const strings = value => Array.isArray(value) ? value.filter(x => typeof x === 'string').slice(0, 500) : [];
        return json({
          policy: {
            enabled: Boolean(row?.enabled),
            emergencyDisabled: Boolean(row?.emergency_disabled),
            minimumVersion: String(row?.minimum_version || '').slice(0, 32),
            blockedReleaseIds: strings(configured.blockedReleaseIds),
            blockedBuildIds: strings(configured.blockedBuildIds),
            blockedCertificateSha256: strings(configured.blockedCertificateSha256)
          },
          updatedAt: row?.updated_at || ''
        }, 200);
      }
      // Owner-only AZ Shield policy mutation. The owner is configured server-side in AZ_SHIELD_ADMIN_EMAIL.
      const shieldAdminRoute = version === 'v1' && resource === 'shield' && raw === 'admin' && url.pathname.startsWith('/v1/shield/admin/');
      if (shieldAdminRoute) {
        if (!env.AZ_SHIELD_ADMIN_EMAIL) throw fail(503, 'إعداد مالك AZ Shield غير مكتمل');
        const user = await authUser(request, env);
        const ownerEmail = String(env.AZ_SHIELD_ADMIN_EMAIL).trim().toLowerCase();
        if (!ownerEmail || String(user.email || '').trim().toLowerCase() !== ownerEmail) throw fail(403, 'هذه العملية متاحة لمالك AZ Shield فقط');
        if (url.pathname === '/v1/shield/admin/access' && request.method === 'GET') {
          return json({ ok: true, isOwner: true });
        }
        if (url.pathname !== '/v1/shield/admin/policy' || request.method !== 'PUT') throw fail(405, 'طريقة الطلب غير مدعومة');
        const body = await authBody(request);
        const policy = body.policy;
        if (!policy || typeof policy !== 'object' || Array.isArray(policy)) throw fail(400, 'سياسة الحماية غير صالحة');
        if (typeof policy.enabled !== 'boolean' || typeof policy.emergencyDisabled !== 'boolean') throw fail(400, 'حالة الحماية أو الإيقاف الطارئ غير صالحة');
        const minimumVersion = String(policy.minimumVersion || '').trim();
        if (minimumVersion && !/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(minimumVersion)) throw fail(400, 'الحد الأدنى للإصدار غير صالح');
        const cleanList = (value, name, pattern) => {
          if (value === undefined) return [];
          if (!Array.isArray(value) || value.length > 500 || value.some(item => typeof item !== 'string' || !pattern.test(item))) throw fail(400, 'قائمة ' + name + ' غير صالحة');
          return [...new Set(value.map(item => item.trim()))];
        };
        const blockedReleaseIds = cleanList(policy.blockedReleaseIds, 'Release ID', /^[A-Za-z0-9._:-]{1,128}$/);
        const blockedBuildIds = cleanList(policy.blockedBuildIds, 'Build ID', /^[A-Za-z0-9._:-]{1,128}$/);
        const blockedCertificateSha256 = cleanList(policy.blockedCertificateSha256, 'بصمات التوقيع', /^(?:[A-Fa-f0-9]{2}:){31}[A-Fa-f0-9]{2}$/);
        const updatedAt = new Date().toISOString();
        await env.DB.prepare('UPDATE az_shield_policy SET enabled = ?, emergency_disabled = ?, minimum_version = ?, policy_json = ?, updated_at = ? WHERE id = 1')
          .bind(policy.enabled ? 1 : 0, policy.emergencyDisabled ? 1 : 0, minimumVersion, JSON.stringify({ blockedReleaseIds, blockedBuildIds, blockedCertificateSha256 }), updatedAt).run();
        return json({ ok: true, updatedAt, policy: { enabled: policy.enabled, emergencyDisabled: policy.emergencyDisabled, minimumVersion, blockedReleaseIds, blockedBuildIds, blockedCertificateSha256 } });
      }
      // AZ Shield metadata enforcement is limited to public playback/source endpoints.
      // Client metadata is forgeable; this retires old unmodified releases, not modified APKs.
      const shieldProtectedRoute = (
        (version === 'v1' && resource === 'episode-servers' && (
          (/^\d+$/.test(raw || '') && /^\d+(?:\.\d+)?$/.test(url.pathname.split('/').filter(Boolean)[3] || '') && request.method === 'GET') ||
          (raw === 'resolve' && request.method === 'POST') ||
          (raw === 'stream' && ['GET','HEAD'].includes(request.method))
        )) ||
        (/^\/v1\/anime4up-servers\/\d+\/\d+(?:\.\d+)?$/.test(url.pathname) && request.method === 'GET')
      );
      if (shieldProtectedRoute) {
        const identityResult = normalizeDirectReleaseIdentity({
          version: request.headers.get('X-AZ-App-Version') || url.searchParams.get('azVersion'),
          releaseId: request.headers.get('X-AZ-Release-Id') || url.searchParams.get('azReleaseId'),
          buildId: request.headers.get('X-AZ-Build-Id') || url.searchParams.get('azBuildId'),
          certificateSha256: request.headers.get('X-AZ-Certificate-SHA256') || url.searchParams.get('azCertificateSha256')
        });
        // A partially migrated D1 database must not take every playback/source
        // endpoint offline. Treat only a missing policy table as the documented
        // default (disabled); propagate all other database errors.
        let policyRow = null;
        try {
          policyRow = await env.DB.prepare('SELECT enabled, emergency_disabled, minimum_version, policy_json FROM az_shield_policy WHERE id = 1').first();
        } catch (error) {
          const message = String(error?.message || error);
          if (!/no such table:\s*az_shield_policy/i.test(message)) throw error;
          console.warn('AZ Shield policy table is missing; enforcement remains disabled until migration is applied.');
        }
        let configured = {};
        try { configured = policyRow?.policy_json ? JSON.parse(policyRow.policy_json) : {}; } catch {}
        const strings = value => Array.isArray(value) ? value.filter(x => typeof x === 'string').slice(0, 500) : [];
        const decision = evaluateReleasePolicy({
          enabled: Boolean(policyRow?.enabled),
          emergencyDisabled: Boolean(policyRow?.emergency_disabled),
          minimumVersion: String(policyRow?.minimum_version || '').slice(0, 32),
          blockedReleaseIds: strings(configured.blockedReleaseIds),
          blockedBuildIds: strings(configured.blockedBuildIds),
          blockedCertificateSha256: strings(configured.blockedCertificateSha256)
        }, identityResult);
        if (!decision.allowed) throw fail(426, 'هذا الإصدار لم يعد مسموحاً. حدّث AnimeZenKora للمتابعة.');
      }
      const publicEpisodeRead = request.method === 'GET' && version === 'v1' && resource === 'episode-servers' && /^\d+$/.test(raw || '') && /^\d+(?:\.\d+)?$/.test(url.pathname.split('/').filter(Boolean)[3] || '');
      const publicEpisodeResolve = request.method === 'POST' && version === 'v1' && resource === 'episode-servers' && raw === 'resolve';
      const publicEpisodeStream = version === 'v1' && resource === 'episode-servers' && raw === 'stream' && ['GET','HEAD'].includes(request.method);
      const characterListRoute = version === 'v1' && resource === 'characters' && !raw && request.method === 'GET';
      const newsRoute = version === 'v1' && resource === 'news' && !raw && request.method === 'GET';
      const characterHeartRoute = version === 'v1' && resource === 'characters' && /^\d+$/.test(raw || '') && url.pathname.split('/').filter(Boolean)[3] === 'heart' && ['GET','POST'].includes(request.method);
      const anime4upRoute = /^\/v1\/anime4up-servers\/\d+\/\d+(?:\.\d+)?$/.test(url.pathname);
      const publicAnime4upRead = request.method === 'GET' && anime4upRoute;
      if (anime4upRoute && request.method !== 'GET') throw fail(403, 'الكتابة إلى كاش MegaMax معطلة');
      if (!authRoute && !shieldPolicyRoute && !shieldAdminRoute && !publicEpisodeRead && !publicEpisodeResolve && !publicEpisodeStream && !publicAnime4upRead && !characterListRoute && !characterHeartRoute && !newsRoute && !await authorized(request, env)) throw fail(401, 'غير مصرح');
      // لا تهيّئ مخزن الترجمات في طلبات السيرفرات؛ GoFile وحل روابط الحلقات
      // يعتمدان على D1 فقط، وأي فشل في R2/إعداد التخزين يجب ألا يعطّل تشغيلها.
      let storage = null;
      const getStorage = () => storage || (storage = createStorage(env));
      if (newsRoute) {
        const cacheKey = 'https://animehub-cache.internal/v1/news?translation=v3';
        const cached = await caches.default.match(cacheKey);
        if (cached) return cached;

        // Crunchyroll's own RSS feed is more stable than scraping its HTML page.
        const feedResponse = await fetch('https://cr-news-api-service.prd.crunchyrollsvc.com/v1/en-US/rss', {
          headers: { Accept: 'application/rss+xml, application/xml, text/xml;q=0.9, */*;q=0.8' },
          signal: AbortSignal.timeout(15000)
        });
        if (!feedResponse.ok) throw fail(502, 'تعذر جلب موجز أخبار Crunchyroll (HTTP ' + feedResponse.status + ')');
        const xml = await feedResponse.text();

        const decodeXml = value => String(value || '')
          .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
          .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
          .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
          .replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&apos;|&#39;/g, "'")
          .replace(/&lt;/g, '<').replace(/&gt;/g, '>');
        const tagValue = (block, names) => {
          const patterns = {
            title: /<title\b[^>]*>([\s\S]*?)<\/title\s*>/i,
            link: /<link\b[^>]*>([\s\S]*?)<\/link\s*>/i,
            pubDate: /<pubDate\b[^>]*>([\s\S]*?)<\/pubDate\s*>/i,
            published: /<(?:[\w.-]+:)?published\b[^>]*>([\s\S]*?)<\/(?:[\w.-]+:)?published\s*>/i,
            updated: /<(?:[\w.-]+:)?updated\b[^>]*>([\s\S]*?)<\/(?:[\w.-]+:)?updated\s*>/i,
            date: /<(?:[\w.-]+:)?date\b[^>]*>([\s\S]*?)<\/(?:[\w.-]+:)?date\s*>/i,
            description: /<description\b[^>]*>([\s\S]*?)<\/description\s*>/i,
            encoded: /<(?:[\w.-]+:)?encoded\b[^>]*>([\s\S]*?)<\/(?:[\w.-]+:)?encoded\s*>/i,
            content: /<(?:[\w.-]+:)?content\b[^>]*>([\s\S]*?)<\/(?:[\w.-]+:)?content\s*>/i
          };
          for (const name of names) {
            const match = patterns[name]?.exec(block);
            if (match) return decodeXml(match[1]).trim();
          }
          return '';
        };
        const cleanText = value => decodeXml(String(value || '').replace(/<script\b[\s\S]*?<\/script>/gi, ' ').replace(/<style\b[\s\S]*?<\/style>/gi, ' ').replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
        const items = [];
        // Accept RSS 2.0 and Atom entries. Crunchyroll's feed may use either
        // plain-text link elements or Atom-style href attributes.
        const entries = [...xml.matchAll(/<(?:item|entry)\b[^>]*>([\s\S]*?)<\/(?:item|entry)\s*>/gi)];
        for (const match of entries) {
          const block = match[1];
          const title = cleanText(tagValue(block, ['title']));
          let link = tagValue(block, ['link', 'guid', 'id']);
          if (!link) {
            const href = block.match(/<link\b[^>]*\bhref=["']([^"']+)["']/i);
            if (href) link = href[1];
          }
          if (!link || !/^https?:\/\//i.test(link)) {
            const href = block.match(/<link\b[^>]*\bhref=["']([^"']+)["']/i);
            if (href) link = href[1];
          }
          const publishedAt = tagValue(block, ['pubDate', 'published', 'updated', 'date', 'dc:date']);
          const description = tagValue(block, ['description', 'encoded', 'content', 'summary']);
          const imageMatch = block.match(/<(?:media:)?(?:content|thumbnail|enclosure)\b[^>]*(?:url|href)=["']([^"']+)["']/i)
            || description.match(/<img\b[^>]*src=["']([^"']+)["']/i);
          const image = imageMatch ? decodeXml(imageMatch[1]) : '';
          let articleUrl = '';
          try {
            const parsed = new URL(decodeXml(link).trim());
            if (/(^|\.)crunchyroll\.com$/i.test(parsed.hostname) && /\/news\//i.test(parsed.pathname)) articleUrl = parsed.href;
          } catch {}
          if (!title || !articleUrl) continue;
          items.push({ title, url: articleUrl, image, publishedAt });
        }
        const unique = [...new Map(items.map(item => [item.url.split('?')[0], item])).values()]
          .sort((a, b) => (Date.parse(b.publishedAt) || 0) - (Date.parse(a.publishedAt) || 0))
          .slice(0, 40);
        if (!unique.length) {
          console.error(JSON.stringify({ tag: 'characters-news', step: 'rss_parse_empty', contentType: feedResponse.headers.get('content-type') || '', bytes: xml.length }));
          throw fail(502, 'لم نتمكن من قراءة موجز أخبار Crunchyroll');
        }
        // Translate headlines to Arabic. Try Google first, then MyMemory;
        // never cache a failed English result as an Arabic translation.
        const hasArabic = value => /[\u0600-\u06FF]/u.test(String(value || ''));
        const translateHeadline = async title => {
          const source = String(title || '').trim();
          if (!source || hasArabic(source)) return source;
          const providers = [
            async () => {
              const endpoint = new URL('https://translate.googleapis.com/translate_a/single');
              endpoint.searchParams.set('client', 'gtx');
              endpoint.searchParams.set('sl', 'auto');
              endpoint.searchParams.set('tl', 'ar');
              endpoint.searchParams.set('dt', 't');
              endpoint.searchParams.set('q', source.slice(0, 500));
              const response = await fetch(endpoint.href, {
                headers: { Accept: 'application/json' },
                signal: AbortSignal.timeout(9000)
              });
              if (!response.ok) throw new Error('Google Translate HTTP ' + response.status);
              const payload = await response.json();
              return Array.isArray(payload?.[0])
                ? payload[0].map(part => Array.isArray(part) ? part[0] || '' : '').join('').trim()
                : '';
            },
            async () => {
              const endpoint = new URL('https://api.mymemory.translated.net/get');
              endpoint.searchParams.set('q', source.slice(0, 450));
              endpoint.searchParams.set('langpair', 'en|ar');
              const response = await fetch(endpoint.href, {
                headers: { Accept: 'application/json' },
                signal: AbortSignal.timeout(9000)
              });
              if (!response.ok) throw new Error('MyMemory HTTP ' + response.status);
              const payload = await response.json();
              const translated = String(payload?.responseData?.translatedText || '').trim();
              if (/MYMEMORY WARNING|QUERY LENGTH LIMIT/i.test(translated)) return '';
              return translated;
            }
          ];
          for (const provider of providers) {
            try {
              const translated = await provider();
              if (translated && hasArabic(translated)) return translated;
            } catch (error) {
              console.error(JSON.stringify({ tag: 'crunchyroll-news', step: 'translation_provider_failed', message: String(error?.message || error).slice(0, 120) }));
            }
          }
          console.error(JSON.stringify({ tag: 'crunchyroll-news', step: 'translation_unavailable' }));
          return '';
        };
        const translatedHeadlines = await Promise.all(unique.map(item => translateHeadline(item.title)));
        unique.forEach((item, index) => { item.titleAr = translatedHeadlines[index]; });
        const response = json({ source: 'Crunchyroll News', items: unique, fetchedAt: new Date().toISOString() });
        response.headers.set('Cache-Control', 'public, max-age=300');
        await caches.default.put(cacheKey, response.clone());
        console.log(JSON.stringify({ tag: 'crunchyroll-news', step: 'ok', count: unique.length }));
        return response;
      }
      if (characterListRoute) {
        const page = Math.min(1000, Math.max(1, Number(url.searchParams.get('page')) || 1));
        const query = String(url.searchParams.get('q') || '').trim().slice(0, 100);
        const installId = String(url.searchParams.get('installId') || '');
        if (!/^[A-Za-z0-9_-]{20,80}$/.test(installId)) throw fail(400, 'معرّف التطبيق غير صالح');
        // Jikan's public API was discontinued; Tenrai keeps the compatible MAL/Jikan response schema.
        const upstream = new URL('https://api.tenrai.org/v1/characters');
        upstream.searchParams.set('order_by', 'favorites');
        upstream.searchParams.set('sort', 'desc');
        upstream.searchParams.set('limit', '24');
        upstream.searchParams.set('page', String(page));
        upstream.searchParams.set('sfw-strict', '');
        if (query) upstream.searchParams.set('q', query);
        let response;
        try {
          response = await fetch(upstream.href, {
            headers: { Accept: 'application/json', 'User-Agent': 'AnimeZenKora/1.0 (character directory)' },
            signal: AbortSignal.timeout(12000)
          });
        } catch (error) {
          console.error(JSON.stringify({ tag: 'characters', step: 'jikan_network_failed', provider: 'tenrai', name: error?.name || 'Error', message: String(error?.message || error).slice(0, 180) }));
          throw fail(502, 'تعذر الاتصال بمصدر الشخصيات حالياً');
        }
        const payload = await response.json().catch(() => null);
        if (!response.ok || !Array.isArray(payload?.data)) {
          console.error(JSON.stringify({ tag: 'characters', step: 'tenrai_bad_response', status: response.status, validData: Array.isArray(payload?.data) }));
          throw fail(response.status === 429 ? 503 : 502, response.status === 429
            ? 'مصدر الشخصيات مزدحم مؤقتاً، انتظر قليلاً ثم أعد المحاولة'
            : 'تعذر جلب الشخصيات من MyAnimeList');
        }
        const ids = payload.data.map(item => Number(item?.mal_id)).filter(id => Number.isInteger(id) && id > 0);
        let counts = new Map();
        if (ids.length) {
          try {
            const result = await env.DB.prepare(
              `SELECT j.value AS character_id, COALESCE(c.heart_count, 0) AS heart_count,
                EXISTS(SELECT 1 FROM character_heart_votes v
                  WHERE v.character_id = CAST(j.value AS INTEGER) AND v.install_id = ?) AS hearted
               FROM json_each(?) j
               LEFT JOIN character_heart_counts c ON c.character_id = CAST(j.value AS INTEGER)`
            ).bind(installId, JSON.stringify(ids)).all();
            counts = new Map((result.results || []).map(row => [Number(row.character_id), {
              appHearts: Number(row.heart_count) || 0, hearted: Boolean(row.hearted)
            }]));
          } catch (error) {
            console.error(JSON.stringify({ tag: 'characters', step: 'd1_list_failed', message: String(error?.message || error).slice(0, 220) }));
            throw fail(503, 'تعذر قراءة بيانات قلوب الشخصيات من الكاش');
          }
        }
        const data = payload.data.map(item => ({
          ...item,
          appHearts: counts.get(Number(item.mal_id))?.appHearts || 0,
          hearted: counts.get(Number(item.mal_id))?.hearted || false
        })).sort((a, b) => b.appHearts - a.appHearts);
        console.log(JSON.stringify({ tag: 'characters', step: 'ok', page, count: data.length }));
        return json({ data, pagination: payload.pagination || {} });
      }
      if (characterHeartRoute) {
        const parts = url.pathname.split('/').filter(Boolean);
        const characterId = Number(parts[2]);
        if (!Number.isInteger(characterId) || characterId <= 0 || characterId > 1000000000) throw fail(400, 'معرّف الشخصية غير صالح');
        let installId = String(url.searchParams.get('installId') || '');
        let liked = null;
        if (request.method === 'POST') {
          const body = await request.json().catch(() => { throw fail(400, 'JSON غير صالح'); });
          installId = String(body.installId || '');
          if (typeof body.liked !== 'boolean') throw fail(400, 'حالة القلب غير صالحة');
          liked = body.liked;
        }
        if (!/^[A-Za-z0-9_-]{20,80}$/.test(installId)) throw fail(400, 'معرّف التطبيق غير صالح');
        const stamp = new Date().toISOString();
        if (request.method === 'POST') {
          const statements = [
            env.DB.prepare('INSERT OR IGNORE INTO character_heart_counts (character_id, heart_count, updated_at) VALUES (?, 0, ?)').bind(characterId, stamp),
            liked
              ? env.DB.prepare('INSERT OR IGNORE INTO character_heart_votes (character_id, install_id, created_at) VALUES (?, ?, ?)').bind(characterId, installId, stamp)
              : env.DB.prepare('DELETE FROM character_heart_votes WHERE character_id = ? AND install_id = ?').bind(characterId, installId)
          ];
          await env.DB.batch(statements);
        }
        const row = await env.DB.prepare(
          `SELECT COALESCE(c.heart_count, 0) AS heart_count,
            EXISTS(SELECT 1 FROM character_heart_votes v WHERE v.character_id = ? AND v.install_id = ?) AS hearted
           FROM character_heart_counts c WHERE c.character_id = ?`
        ).bind(characterId, installId, characterId).first();
        return json({ characterId, heartCount: Number(row?.heart_count) || 0, hearted: Boolean(row?.hearted) });
      }
      if (version === 'v1' && resource === 'anime4up-servers' && raw) {
        const parts = url.pathname.split('/').filter(Boolean);
        const animeId = Number(parts[2]), episode = Number(parts[3]);
        if (!Number.isInteger(animeId) || animeId <= 0 || animeId > 100000000 ||
            !Number.isFinite(episode) || episode < 0 || episode > 5000) throw fail(400, 'مفتاح حلقة Anime4up غير صالح');
        if (request.method !== 'GET') throw fail(403, 'هذا المسار مخصص للقراءة فقط');
        const titles = (url.searchParams.get('titles') || '').split('|').map(value => value.trim()).filter(Boolean).slice(0, 8);
        const result = await readOrFetchAnime4up(env, animeId, episode, titles);
        return json(result);
      }
      if (publicEpisodeStream) return await streamEpisodeServer(request, env, url);
      if (version === 'v1' && resource === 'stats' && request.method === 'GET') return json(await stats(env, getStorage()));
      if (version === 'v1' && resource === 'episode-servers' && raw === 'resolve') {
        if (request.method !== 'POST') throw fail(405, 'طريقة غير مدعومة');
        const body = await request.json().catch(() => { throw fail(400, 'JSON غير صالح'); });
        const animeId = Number(body.animeId), episode = Number(body.episode);
        const serverType = String(body.serverType || '').toUpperCase(), quality = String(body.quality || '').slice(0, 40);
        const originalUrl = String(body.originalUrl || '');
        if (!Number.isInteger(animeId) || animeId <= 0 || animeId > 100000000 || !Number.isFinite(episode) || episode < 0 || episode > 5000 || !['MF','MF2','PD','GOFILE','STREAMWISH','VIDHIDE'].includes(serverType) || !safeWitcherHttps(originalUrl)) throw fail(400, 'بيانات رابط السيرفر غير صالحة');
        const row = await env.DB.prepare('SELECT original_url, resolved_url, resolved_at FROM episode_servers WHERE anime_id = ? AND episode_number = ? AND server_type = ? AND quality = ? AND original_url = ?').bind(animeId, episode, serverType, quality, originalUrl).first();
        if (!row) throw fail(404, 'رابط السيرفر غير موجود في كاش الحلقة');
        const cacheAge = serverType === 'GOFILE' ? 180000 : 600000;
        if (row.resolved_url && row.resolved_at && Date.now() - Date.parse(row.resolved_at) < cacheAge) {
          const headers = serverType === 'GOFILE'
            ? { Referer: 'https://gofile.io/', Origin: 'https://gofile.io', 'User-Agent': 'Mozilla/5.0' }
            : {};
          return json({ resolvedUrl: row.resolved_url, resolvedAt: row.resolved_at, cached: true, headers });
        }
        const gofile = serverType === 'GOFILE' ? await resolveWitcherGoFile(originalUrl, env) : null;
        const resolvedUrl = serverType === 'PD' ? normalizeWitcherPixeldrain(originalUrl) : (serverType === 'MF' || serverType === 'MF2') ? await resolveWitcherMediaFire(originalUrl) : gofile ? gofile.resolvedUrl : originalUrl;
        const stamp = new Date().toISOString();
        await env.DB.prepare('UPDATE episode_servers SET resolved_url = ?, resolved_at = ?, updated_at = ? WHERE anime_id = ? AND episode_number = ? AND server_type = ? AND quality = ? AND original_url = ?').bind(resolvedUrl, stamp, stamp, animeId, episode, serverType, quality, originalUrl).run();
        return json({ resolvedUrl, resolvedAt: stamp, cached: false, headers: gofile?.headers || {} });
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
          const toItem = row => ({ serverType: row.server_type, quality: row.quality, originalUrl: row.original_url, resolvedUrl: row.resolved_url && row.resolved_at && Date.now() - Date.parse(row.resolved_at) < 600000 ? row.resolved_url : '', resolvedAt: row.resolved_at });
          const trace = { animeId, episode };
          let marker = null, rows = [];
          try {
            marker = await env.DB.prepare('SELECT * FROM episode_server_fetches WHERE anime_id = ? AND episode_number = ?').bind(animeId, episode).first();
            rows = (await env.DB.prepare("SELECT * FROM episode_servers WHERE anime_id = ? AND episode_number = ? ORDER BY CASE server_type WHEN 'PD' THEN 0 WHEN 'MF' THEN 1 ELSE 2 END, quality DESC").bind(animeId, episode).all()).results;
          } catch (error) {
            trace.d1Read = String(error.message).slice(0, 200);
          }
          const cachedBody = () => ({ items: rows.map(toItem), checkedAt: marker?.checked_at || '', animePath: marker?.anime_path || '', sourceEpisodeId: marker?.source_episode_id || '', cached: true });
          // An empty marker (written by earlier versions) is never treated as fresh.
          // Keep the cache window for 24 hours to reduce repeated upstream lookups.
          // Newly added/changed external providers may take up to 24 hours to appear.
          const forceRefresh = url.searchParams.get('refresh') === '1';
          if (!forceRefresh && rows.length && marker?.checked_at && Date.now() - Date.parse(marker.checked_at) < 24 * 60 * 60 * 1000) return json(cachedBody());
          let found;
          try {
            let suppliedTitles = [];
            try {
              const parsed = JSON.parse(url.searchParams.get('titles') || '[]');
              if (Array.isArray(parsed)) suppliedTitles = parsed.slice(0, 8).map(value => String(value || '').slice(0, 120));
            } catch {}
            found = await fetchWitcherEpisode(env, animeId, episode, suppliedTitles, trace);
          } catch (error) {
            const code = error.code || 'UNKNOWN';
            console.error('witcher', code, error.message, JSON.stringify(trace));
            if (rows.length) return json({ ...cachedBody(), stale: true, code });
            return json({ items: [], sourceUnavailable: true, code, error: error.code ? error.message : 'خطأ غير متوقع في جلب السيرفرات', diagnostic: trace });
          }
          let checkedAt = new Date().toISOString(), storageError;
          try {
            checkedAt = await cacheWitcherEpisode(env, animeId, episode, found);
          } catch (error) {
            storageError = 'D1_FAILED';
            console.error('witcher D1_FAILED', error.message);
          }
          console.log('witcher ok', found.items.length, JSON.stringify(trace));
          const items = found.items.map(item => ({ serverType: item.serverType, quality: item.quality, originalUrl: item.originalUrl, resolvedUrl: item.resolvedUrl || '' }));
          return json({ items, checkedAt, animePath: found.animePath, sourceEpisodeId: found.sourceEpisodeId, cached: false, ...(storageError ? { code: storageError } : {}), diagnostic: trace });
        }
        if (request.method === 'PUT') {
          const body = await request.json().catch(() => { throw fail(400, 'JSON غير صالح'); });
          const animePath = String(body.animePath || '').slice(0, 300), sourceEpisodeId = String(body.sourceEpisodeId || '').slice(0, 160);
          if (!animePath || !sourceEpisodeId) throw fail(400, 'بيانات الحلقة المصدرية ناقصة');
          const items = Array.isArray(body.items) ? body.items.slice(0, 40) : [], stamp = new Date().toISOString();
          const statements = [env.DB.prepare('DELETE FROM episode_servers WHERE anime_id = ? AND episode_number = ?').bind(animeId, episode)];
          for (const item of items) {
            const type = String(item.serverType || '').toUpperCase(), originalUrl = String(item.originalUrl || ''), quality = String(item.quality || '').slice(0, 40), resolvedUrl = String(item.resolvedUrl || '');
            if (!['PD','MF','MF2','GOFILE','STREAMWISH','VIDHIDE'].includes(type) || !/^https:\/\//i.test(originalUrl)) continue;
            statements.push(env.DB.prepare('INSERT INTO episode_servers (anime_id,episode_number,server_type,quality,original_url,resolved_url,resolved_at,anime_path,source_episode_id,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(anime_id,episode_number,server_type,quality,original_url) DO UPDATE SET resolved_url=excluded.resolved_url,resolved_at=excluded.resolved_at,anime_path=excluded.anime_path,source_episode_id=excluded.source_episode_id,updated_at=excluded.updated_at').bind(animeId,episode,type,quality,originalUrl,resolvedUrl||null,resolvedUrl?stamp:null,animePath,sourceEpisodeId,stamp,stamp));
          }
          statements.push(env.DB.prepare('INSERT INTO episode_server_fetches (anime_id,episode_number,anime_path,source_episode_id,checked_at) VALUES (?,?,?,?,?) ON CONFLICT(anime_id,episode_number) DO UPDATE SET anime_path=excluded.anime_path,source_episode_id=excluded.source_episode_id,checked_at=excluded.checked_at').bind(animeId,episode,animePath,sourceEpisodeId,stamp));
          await env.DB.batch(statements);
          return json({ stored: items.length, checkedAt: stamp });
        }
        throw fail(405, 'طريقة غير مدعومة');
      }
      if (version !== 'v1' || resource !== 'subtitles') throw fail(404, 'مسار غير معروف');
      // التهيئة الكسولة مطلوبة فقط لمسارات ملفات الترجمة.
      storage = getStorage();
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
      const failedUrl = new URL(request.url);
      if (failedUrl.pathname === '/v1/characters' || /^\/v1\/characters\/\d+\/heart$/.test(failedUrl.pathname)) {
        console.error(JSON.stringify({ tag: 'characters', step: 'request_failed', path: failedUrl.pathname, status: error.status || 500, message: String(error.message || error).slice(0, 220) }));
      } else if (!error.status) console.error(error.stack || error.message);
      if (error.stage) log('failed', { stage: error.stage, status: error.status, code: error.code || '' });
      // 503 يشمل بلوغ حدود D1 اليومية: الخادم يكمل دون كاش.
      return json({ error: error.status ? error.message : (String(error.stage || '').startsWith('auth_register_') ? 'تعذر إكمال التسجيل (' + error.stage + ')' : 'الكاش غير متاح'), ...(error.stage ? { stage: error.stage } : {}), ...(error.code && error.stage ? { code: error.code } : {}), ...(error.viewerUrl ? { viewerUrl: error.viewerUrl } : {}) }, error.status || 503);
    }
  }
};
