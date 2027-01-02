const WORKER = String(import.meta.env?.VITE_CACHE_WORKER_URL || '').replace(/\/+$/, '');
const TOKEN_KEY = 'animehub:auth:session:v1';
let currentUser = null;
const readToken = () => { try { return localStorage.getItem(TOKEN_KEY) || ''; } catch { return ''; } };
const saveToken = token => { try { if (token) localStorage.setItem(TOKEN_KEY, token); else localStorage.removeItem(TOKEN_KEY); } catch {} };
async function request(path, { method='GET', body, auth=true } = {}) {
  if (!WORKER) throw new Error('عنوان خادم الحسابات غير مضبوط.');
  const headers = { Accept:'application/json' }; if (body !== undefined) headers['Content-Type']='application/json';
  if (auth && readToken()) headers.Authorization='Bearer '+readToken();
  const response=await fetch(WORKER+'/v1/auth/'+path,{method,headers,...(body!==undefined?{body:JSON.stringify(body)}:{})});
  const data=await response.json().catch(()=>({})); if (!response.ok) throw new Error(data.error || data.message || 'تعذر تنفيذ الطلب.'); return data;
}
function accept(data) { currentUser=data.user; saveToken(data.token || readToken()); return currentUser; }
export const getCurrentUser = () => currentUser;
export const getWatchtimeCredentials = () => currentUser && readToken() && WORKER ? { workerUrl: WORKER, token: readToken() } : null;
export async function restoreSession() { if(!readToken())return null; try{currentUser=(await request('me')).user;return currentUser;}catch{saveToken('');currentUser=null;return null;} }
export async function registerAccount(data) { return accept(await request('register',{method:'POST',auth:false,body:data})); }
export async function loginAccount(email,password) { return accept(await request('login',{method:'POST',auth:false,body:{email,password}})); }
export async function updateAccountProfile(profile) { const data=await request('profile',{method:'PUT',body:profile});currentUser=data.user;return currentUser; }
export async function addWatchSeconds(seconds) { if(!readToken() || !currentUser)return null;try{const data=await request('watchtime',{method:'POST',body:{seconds}});if(currentUser){currentUser.watchSeconds=Number(data.watchSeconds)||0;window.dispatchEvent(new CustomEvent('animehub:watchtime',{detail:{watchSeconds:currentUser.watchSeconds}}));}return currentUser?.watchSeconds??null;}catch(error){console.warn('[AnimeZenKora] تعذر حفظ مدة المشاهدة:',error);return null;} }
export async function logoutAccount() { try{if(readToken())await request('logout',{method:'POST'});}finally{saveToken('');currentUser=null;} }
export async function googleLogin(credential) { return accept(await request('google',{method:'POST',auth:false,body:{credential}})); }
async function socialRequest(path, { method='GET', body, formData } = {}) {
  if (!WORKER) throw new Error('عنوان خادم الحسابات غير مضبوط.');
  const headers = { Accept:'application/json' };
  if (readToken()) headers.Authorization='Bearer '+readToken();
  if (body !== undefined) headers['Content-Type']='application/json';
  const response=await fetch(WORKER+'/v1/social/'+path,{method,headers,...(body!==undefined?{body:JSON.stringify(body)}:{}),...(formData?{body:formData}:{})});
  const data=await response.json().catch(()=>({}));
  if (!response.ok) throw new Error(data.error || data.message || 'تعذر تنفيذ الطلب.');
  return data;
}
export const getSocialProfile = userId => socialRequest('profile/'+encodeURIComponent(userId));
export const getEpisodeComments = (animeId, episode) => socialRequest('comments/'+encodeURIComponent(animeId)+'/'+encodeURIComponent(episode));
export const postEpisodeComment = (animeId, episode, text, parentCommentId=null, isSpoiler=false) => socialRequest('comments/'+encodeURIComponent(animeId)+'/'+encodeURIComponent(episode),{method:'POST',body:{text,isSpoiler:Boolean(isSpoiler),...(parentCommentId?{parentCommentId:Number(parentCommentId)}:{})}});
export const saveSocialAnime = (kind, anime) => socialRequest(kind==='favorite'?'favorites':'library',{method:'POST',body:{animeId:anime.id,anime}});
export const removeSocialAnime = (kind, animeId) => socialRequest(kind==='favorite'?'favorites':'library',{method:'DELETE',body:{animeId}});
export async function uploadAccountAvatar(file) { const form=new FormData();form.append('image',file);return socialRequest('avatar',{method:'POST',formData:form}); }
export const markEpisodeCompleted = (animeId, episode) => socialRequest('progress',{method:'POST',body:{animeId,episode}});

export const getWatchHistory = () => socialRequest('history');
export const saveWatchHistory = history => socialRequest('history', { method: 'PUT', body: { history } });
