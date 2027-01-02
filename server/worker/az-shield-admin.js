const dashboard = String.raw`<!doctype html>
<html lang="ar" dir="rtl">
<head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>AZ Shield · لوحة التحكم</title>
<style>
:root{color-scheme:dark;font-family:system-ui,-apple-system,"Segoe UI",sans-serif;background:#0b1020;color:#eef2ff}
*{box-sizing:border-box}body{margin:0;padding:28px 16px;background:radial-gradient(circle at 80% 0,#25215a 0,transparent 38%),#0b1020}
main{max-width:820px;margin:auto}.top{display:flex;align-items:center;justify-content:space-between;gap:12px;margin-bottom:22px}
h1{font-size:26px;margin:0}.sub{color:#aab4d0;margin-top:7px;font-size:14px}
.panel{background:#141b31;border:1px solid #293451;border-radius:18px;padding:20px;margin:14px 0}
h2{font-size:17px;margin:0 0 16px}.grid{display:grid;grid-template-columns:1fr 1fr;gap:14px}
label{display:block;color:#cbd5ef;font-size:13px;margin-bottom:7px}input,textarea{width:100%;background:#0b1224;border:1px solid #34415f;color:#fff;border-radius:10px;padding:12px;font:inherit}
textarea{min-height:78px;resize:vertical}.full{grid-column:1/-1}.actions{display:flex;gap:10px;flex-wrap:wrap;margin-top:16px}
button{border:0;border-radius:10px;padding:11px 17px;font:inherit;font-weight:650;cursor:pointer;background:#7465ed;color:white}button.secondary{background:#283550;color:#e7ecff}button.danger{background:#a53c55}
button:disabled{opacity:.55;cursor:wait}.status{padding:11px 13px;border-radius:10px;background:#0b1224;color:#b9c7e8;margin-top:14px;white-space:pre-wrap;font-size:13px}
.row{display:flex;align-items:center;gap:10px;margin:12px 0}.row input{width:auto;accent-color:#8b7cff}.muted{color:#91a0c2;font-size:12px;line-height:1.6}
.hidden{display:none}.pill{border:1px solid #3b4968;padding:6px 10px;border-radius:30px;color:#b7c5e5;font-size:12px}
@media(max-width:620px){.grid{grid-template-columns:1fr}.full{grid-column:auto}.top{align-items:flex-start;flex-direction:column}}
</style>
</head>
<body><main>
<header class="top"><div><h1>AZ Shield</h1><div class="sub">إدارة سياسة إصدارات AnimeZenKora</div></div><span class="pill" id="connection">غير متصل</span></header>
<section class="panel" id="loginPanel"><h2>تسجيل دخول المالك</h2>
<div class="grid"><div class="full"><label for="worker">عنوان Worker</label><input id="worker" value="https://animehub-cache.amineopt12.workers.dev" autocomplete="url"></div>
<div><label for="email">البريد الإلكتروني</label><input id="email" type="email" autocomplete="username"></div>
<div><label for="password">كلمة المرور</label><input id="password" type="password" autocomplete="current-password"></div></div>
<div class="actions"><button id="login">تسجيل الدخول</button></div>
<p class="muted">تُستخدم جلسة حساب AnimeZenKora. لا تُحفظ كلمة المرور أو الجلسة في التخزين المحلي.</p><div class="status" id="loginStatus" role="status">سجّل الدخول بحساب المالك المضبوط على Worker.</div></section>
<section class="panel hidden" id="policyPanel"><div class="top"><h2>سياسة الحماية</h2><button class="secondary" id="logout">تسجيل الخروج</button></div>
<div class="row"><input id="enabled" type="checkbox"><label for="enabled">تفعيل فحص سياسة الإصدار على الخدمات المحمية</label></div>
<div class="row"><input id="emergency" type="checkbox"><label for="emergency">إيقاف طارئ لجميع طلبات الخدمات المحمية</label></div>
<div class="grid">
<div><label for="minimum">الحد الأدنى للإصدار</label><input id="minimum" placeholder="مثال: 1.0.0"></div>
<div><label for="updated">آخر تحديث</label><input id="updated" readonly></div>
<div class="full"><label for="releases">Release IDs المحظورة (واحد بكل سطر)</label><textarea id="releases"></textarea></div>
<div class="full"><label for="builds">Build IDs المحظورة (واحد بكل سطر)</label><textarea id="builds"></textarea></div>
<div class="full"><label for="certs">بصمات SHA-256 المحظورة (واحد بكل سطر)</label><textarea id="certs" placeholder="AA:BB:..."></textarea></div>
</div>
<div class="actions"><button class="secondary" id="refresh">إعادة تحميل السياسة</button><button id="save">حفظ السياسة</button></div>
<div class="status" id="policyStatus" role="status">السياسة لم تُحمّل بعد.</div>
<p class="muted">تنبيه: هذه السياسة تتحكم في الوصول إلى الخدمات الرسمية فقط. بيانات الإصدار المرسلة من APK قابلة للتزوير، لذلك لا تثبت أن التطبيق أصلي أو غير معدّل. اترك التفعيل مغلقاً حتى اكتمال الاختبارات.</p>
</section>
<script>
(()=>{'use strict';
const $=id=>document.getElementById(id);let token='';let base='';
const say=(id,msg)=>$(id).textContent=msg;
const list=id=>$(id).value.split(/\r?\n/).map(x=>x.trim()).filter(Boolean);
async function api(path,options={}){const response=await fetch(base+path,{...options,headers:{Accept:'application/json',...(options.body?{'Content-Type':'application/json'}:{}),...(token?{Authorization:'Bearer '+token}:{}),...(options.headers||{})}});const data=await response.json().catch(()=>({}));if(!response.ok)throw new Error(data.error||data.message||'فشل الطلب ('+response.status+')');return data;}
async function load(){const data=await api('/v1/shield/policy');const p=data.policy||{};$('enabled').checked=!!p.enabled;$('emergency').checked=!!p.emergencyDisabled;$('minimum').value=p.minimumVersion||'';$('releases').value=(p.blockedReleaseIds||[]).join('\n');$('builds').value=(p.blockedBuildIds||[]).join('\n');$('certs').value=(p.blockedCertificateSha256||[]).join('\n');$('updated').value=data.updatedAt||'—';say('policyStatus','تم تحميل السياسة. التفعيل الحالي: '+(p.enabled?'مفعّل':'متوقف')+'.');}
$('login').addEventListener('click',async()=>{const b=$('login');b.disabled=true;try{base=$('worker').value.trim().replace(/\/+$/,'');if(!/^https:\/\//i.test(base))throw new Error('أدخل عنوان Worker صحيحاً يبدأ بـ https://');const data=await api('/v1/auth/login',{method:'POST',body:JSON.stringify({email:$('email').value.trim(),password:$('password').value})});token=data.token||'';if(!token)throw new Error('لم يرجع الخادم جلسة صالحة.');$('password').value='';const access=await api('/v1/shield/admin/access');if(access.isOwner!==true)throw new Error('هذا الحساب ليس مالك AZ Shield.');await load();$('loginPanel').classList.add('hidden');$('policyPanel').classList.remove('hidden');$('connection').textContent='جلسة المالك نشطة';}catch(e){token='';say('loginStatus',e.message);}finally{b.disabled=false;}});
$('refresh').addEventListener('click',async()=>{try{await load();}catch(e){say('policyStatus',e.message);}});
$('save').addEventListener('click',async()=>{const b=$('save');b.disabled=true;try{const policy={enabled:$('enabled').checked,emergencyDisabled:$('emergency').checked,minimumVersion:$('minimum').value.trim(),blockedReleaseIds:list('releases'),blockedBuildIds:list('builds'),blockedCertificateSha256:list('certs')};const data=await api('/v1/shield/admin/policy',{method:'PUT',body:JSON.stringify({policy})});$('updated').value=data.updatedAt||'';say('policyStatus','تم حفظ السياسة على الخادم.');}catch(e){say('policyStatus',e.message);}finally{b.disabled=false;}});
$('logout').addEventListener('click',()=>{token='';base='';$('policyPanel').classList.add('hidden');$('loginPanel').classList.remove('hidden');$('connection').textContent='غير متصل';say('loginStatus','تم إنهاء جلسة لوحة التحكم المحلية.');});
})();
</script></main></body></html>`;

export default dashboard;
