// Isolated server-side Firestore/Algolia adapter for PD, MF and MF2.
const PROJECT='animewitcher-1c66d';
const FIRESTORE='https://firestore.googleapis.com/v1/projects/'+PROJECT+'/databases/(default)/documents/';
const PAGE_HOSTS=new Set(['mediafire.com','www.mediafire.com','m.mediafire.com']);
const DIRECT_HOST=/^download\d+\.mediafire\.com$/i;
const SUPPORTED=new Set(['PD','MF','MF2','GOFILE','STREAMWISH','VIDHIDE']);
const hostType=host=>{const h=String(host||'').toLowerCase().replace(/^www\./,'');return h==='gofile.io'||h.endsWith('.gofile.io')?'GOFILE':/(^|\.)streamwish\.(fun|to|com|net|site|top|live)$/i.test(h)?'STREAMWISH':/(^|\.)vidhide(pro)?\.(com|net|site|to|me)$/i.test(h)?'VIDHIDE':''};
const nameType=name=>{const n=String(name||'').trim().toUpperCase();return ['GOFILE','GF','MG','GO FILE'].includes(n)?'GOFILE':['STREAMWISH','SF','STREAM WISH'].includes(n)?'STREAMWISH':['VIDHIDE','ST','VID HIDE'].includes(n)?'VIDHIDE':''};
const fail=(status,message)=>Object.assign(new Error(message),{status});
const textField=(fields,key)=>fields?.[key]?.stringValue??'';
const numberField=(fields,key)=>{const v=fields?.[key];return Number(v?.integerValue??v?.doubleValue??v?.stringValue)};
const normalize=value=>String(value||'').normalize('NFKD').toLowerCase().replace(/[\u0300-\u036f]/g,'').replace(/[^a-z0-9\u0600-\u06ff]+/g,' ').trim();
const tokens=value=>new Set(normalize(value).split(/\s+/).filter(x=>x.length>1));
function titleScore(a,b){const x=normalize(a),y=normalize(b);if(!x||!y)return 0;if(x===y)return 1;if(x.includes(y)||y.includes(x))return .88;const aa=tokens(x),bb=tokens(y);if(!aa.size||!bb.size)return 0;let n=0;for(const t of aa)if(bb.has(t))n++;return n/Math.max(aa.size,bb.size)}
function safeHttps(value){try{const u=new URL(String(value||'').trim());return u.protocol==='https:'&&!u.username&&!u.password?u:null}catch{return null}}
function decodeHtml(v){return String(v).replace(/&amp;/gi,'&').replace(/&#0*38;/gi,'&').replace(/&quot;/gi,'"').replace(/&#0*39;|&apos;/gi,"'").replace(/&lt;/gi,'<').replace(/&gt;/gi,'>')}
function trustedMediaFire(u){return PAGE_HOSTS.has(u.hostname.toLowerCase())||(DIRECT_HOST.test(u.hostname.toLowerCase())&&u.pathname.length>1)}
export async function resolveMediaFire(input,{fetcher=fetch,timeoutMs=12000,maxHops=6}={}){
 let current=safeHttps(input);if(!current||!trustedMediaFire(current))throw fail(400,'رابط MediaFire غير صالح');
 if(DIRECT_HOST.test(current.hostname)&&current.pathname.length>1)return current.href;
 const seen=new Set();
 for(let hop=0;hop<maxHops;hop++){
  if(seen.has(current.href))throw fail(502,'حلقة تحويل في MediaFire');seen.add(current.href);
  let response;try{response=await fetcher(current.href,{method:'GET',redirect:'manual',signal:AbortSignal.timeout(timeoutMs),headers:{Accept:'text/html,application/xhtml+xml'}})}catch(e){throw fail(504,e.name==='TimeoutError'?'انتهت مهلة MediaFire':'تعذر الاتصال بـ MediaFire')}
  if([301,302,303,307,308].includes(response.status)){const location=response.headers.get('location');if(!location)throw fail(502,'تحويل MediaFire بلا عنوان');const next=safeHttps(new URL(location,current).href);if(!next||!trustedMediaFire(next))throw fail(502,'رفض تحويل MediaFire إلى نطاق غير مسموح');if(DIRECT_HOST.test(next.hostname))return next.href;current=next;continue}
  if(response.status===403||response.status===503)throw fail(503,'MediaFire يرفض الطلب أو يعرض تحدي حماية؛ لن نحاول تجاوزه');
  if(!response.ok)throw fail(502,'تعذر فتح صفحة MediaFire (HTTP '+response.status+')');
  const length=Number(response.headers.get('content-length')||0);if(length>3000000)throw fail(413,'صفحة MediaFire أكبر من الحد المسموح');
  const html=await response.text();if(html.length>3000000)throw fail(413,'صفحة MediaFire أكبر من الحد المسموح');
  const candidates=[];for(const m of html.matchAll(/<a\b([^>]*)>/gi)){const attrs=m[1],h=attrs.match(/\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i);if(!h)continue;const id=attrs.match(/\bid\s*=\s*["']([^"']+)["']/i)?.[1]||'',aria=attrs.match(/\baria-label\s*=\s*["']([^"']+)["']/i)?.[1]||'';if(id==='downloadButton'||aria==='Download file'||/download/i.test(attrs))candidates.push(h[1]||h[2]||h[3])}
  for(const raw of candidates){const u=safeHttps(new URL(decodeHtml(raw),current).href);if(u&&DIRECT_HOST.test(u.hostname)&&u.pathname.length>1)return u.href}
  const fallback=html.match(/(?:https?:)?\/\/download\d+\.mediafire\.com\/[^\s"'<>\\]+/i)?.[0];if(fallback){const u=safeHttps(new URL(decodeHtml(fallback),current).href);if(u&&DIRECT_HOST.test(u.hostname)&&u.pathname.length>1)return u.href}
  throw fail(404,'لم يظهر رابط تنزيل مباشر في صفحة MediaFire')
 }
 throw fail(502,'تجاوز MediaFire عدد التحويلات المسموح')
}
export function normalizePixeldrain(value){const u=safeHttps(value);if(!u)throw fail(400,'رابط Pixeldrain غير صالح');if(/(^|\.)pixeldrain\.com$/i.test(u.hostname)){const m=u.pathname.match(/^\/u\/([A-Za-z0-9_-]+)\/?$/);if(m){u.pathname='/api/file/'+m[1];u.search='';u.hash=''}}return u.href}
export function parseSupportedServers(documents,{legacy=false}={}){
 const out=[];
 for(const doc of documents||[]){
  const f=doc?.fields||doc?.mapValue?.fields;
  if(!f||f.visible?.booleanValue===false)continue;
  const sourceName=textField(f,'name').trim().toUpperCase();
  // Some AnimeWitcher entries store the provider URL outside the primary link.
  const candidates=['link','original_link','direct_link'].map(key=>{const value=textField(f,key).trim();const parsed=safeHttps(value);return parsed?{value,parsed}:null}).filter(Boolean);
  if(!candidates.length)continue;
  const named=nameType(sourceName);
  const serverType=['PD','MF','MF2'].includes(sourceName)?sourceName:(named||candidates.map(x=>hostType(x.parsed.hostname)).find(Boolean));
  if(!SUPPORTED.has(serverType))continue;
  const selected=candidates.find(x=>hostType(x.parsed.hostname)===serverType)||candidates[0];
  const originalUrl=selected.value;
  const u=selected.parsed;
  const quality=textField(f,'quality').trim();
  const sourceOriginalUrl=textField(f,'original_link').trim();
  out.push({serverType,quality:quality.slice(0,40),originalUrl,sourceOriginalUrl:safeHttps(sourceOriginalUrl)?sourceOriginalUrl:'',resolvedUrl:serverType==='PD'?normalizePixeldrain(originalUrl):''});
 }
 const seen=new Set();
 return out.filter(x=>{const k=[x.serverType,x.quality,x.originalUrl].join('|');if(seen.has(k))return false;seen.add(k);return true});
}
export function createAnimeWitcherSource({apiKey='',fetcher=fetch}={}){
 let algolia=null;const timeout=15000;
 async function request(url,init={}){let r;try{r=await fetcher(url,{...init,signal:AbortSignal.timeout(timeout)})}catch{throw fail(504,'تعذر الاتصال بمصدر الحلقات')}if(r.status===403||r.status===503)throw fail(503,'مصدر الحلقات يرفض الطلب أو يعرض تحدي حماية');return r}
 const encPath=p=>p.split('/').map(encodeURIComponent).join('/');
 async function firestore(path){if(!apiKey)throw fail(503,'مصدر الحلقات غير مضبوط على الخادم');const r=await request(FIRESTORE+encPath(path)+'?key='+encodeURIComponent(apiKey));if(r.status===404)return null;if(!r.ok)throw fail(r.status>=500?503:502,'تعذر قراءة بيانات المصدر (HTTP '+r.status+')');return r.json()}
 async function searchSettings(){if(algolia)return algolia;const d=await firestore('Settings/constants'),f=d?.fields?.search_settings?.mapValue?.fields;const appId=textField(f,'app_id_v3')||textField(f,'app_id')||textField(f,'app_id_v2'),key=textField(f,'api_key');if(!appId||!key)throw fail(503,'إعدادات البحث في المصدر غير متاحة');return algolia={appId,key}}
 async function findAnimePath(anime){
  const aliases=[anime?.title,anime?.titleJa,...(Array.isArray(anime?.names)?anime.names:[])].map(v=>String(v||'').trim()).filter(Boolean).slice(0,8);if(!aliases.length)throw fail(400,'لا توجد أسماء كافية لمطابقة الأنمي');
  const {appId,key}=await searchSettings();let best=null;
  for(const query of aliases){const params=new URLSearchParams({query,hitsPerPage:'50',page:'0',attributesToRetrieve:'objectID,name,english_title,doc_ref,path'});const r=await request('https://'+appId+'-dsn.algolia.net/1/indexes/series/query',{method:'POST',headers:{'Content-Type':'application/json','X-Algolia-Application-Id':appId,'X-Algolia-API-Key':key},body:JSON.stringify({params:params.toString()})});if(!r.ok)throw fail(502,'تعذر البحث عن الأنمي في المصدر');for(const hit of (await r.json()).hits||[]){const score=Math.max(0,...aliases.flatMap(a=>[hit.name,hit.english_title].filter(Boolean).map(t=>titleScore(a,t))));if(!best||score>best.score)best={hit,score}}if(best?.score===1)break}
  if(!best||best.score<.72)throw fail(404,'لم نعثر على تطابق موثوق لهذا الأنمي في المصدر');const raw=String(best.hit.doc_ref||best.hit.path||best.hit.objectID||'').trim(),path=raw.includes('anime_list/')?raw.slice(raw.indexOf('anime_list/')+'anime_list/'.length):raw;if(!path||path.split('/').some(x=>!x||x==='.'||x==='..'))throw fail(502,'مسار الأنمي في المصدر غير صالح');return path
 }
 async function fetchEpisodeServers({anime,episode}){
  const animePath=await findAnimePath(anime),summary=await firestore('anime_list/'+animePath+'/episodes_summery/summery'),values=summary?.fields?.episodes?.arrayValue?.values||[];
  const fields=values.map(x=>x?.mapValue?.fields).filter(Boolean),match=fields.find(f=>{const n=numberField(f,'number');return Number.isFinite(n)&&n===Number(episode)});if(!match)return{animePath,sourceEpisodeId:'',items:[]};
  const sourceEpisodeId=textField(match,'doc_id').trim();if(!sourceEpisodeId||sourceEpisodeId.includes('/'))throw fail(502,'معرّف الحلقة في المصدر غير صالح');const base='anime_list/'+animePath+'/episodes/'+sourceEpisodeId;
  const modern=await firestore(base+'/servers2/all_servers');let items=parseSupportedServers(modern?.fields?.servers?.arrayValue?.values||[]);
  if(!items.length){const legacy=await firestore(base+'/servers');items=parseSupportedServers(legacy?.documents||[],{legacy:true})}
  return{animePath,sourceEpisodeId,items}
 }
 async function resolve(serverType,originalUrl){if(serverType==='PD')return normalizePixeldrain(originalUrl);if(serverType==='MF'||serverType==='MF2')return resolveMediaFire(originalUrl,{fetcher});if(['GOFILE','STREAMWISH','VIDHIDE'].includes(serverType))return originalUrl;throw fail(400,'نوع السيرفر غير مدعوم')}
 return{fetchEpisodeServers,resolve,findAnimePath}
}
