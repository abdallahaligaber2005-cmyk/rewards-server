// Reward server: zero dependencies (Node 18+). Points, limits and withdrawals live here, never on the phone.
const http=require('http'),crypto=require('crypto'),fs=require('fs'),https=require('https');
const PORT=process.env.PORT||8080, ADMIN_KEY=process.env.ADMIN_KEY||'', DB=process.env.DB_FILE||'./db.json';
const DAILY=+(process.env.DAILY_LIMIT||100), COOLDOWN=+(process.env.COOLDOWN_SEC||30), // DAILY_LIMIT=0 means unlimited
 MIN_WITHDRAW=10000, SSV_ENFORCE=process.env.SSV_ENFORCE!=='0';
const RATES={EG:10,SA:14,AE:14,KW:14,QA:14,US:20,GB:18}, DEFAULT_RATE=10;
const LUDO_SECRET=process.env.LUDO_SECRET||'';
// Surveys (CPX Research). Off until both values are set in the server env. The secure hash never leaves the server.
const CPX_APP_ID=process.env.CPX_APP_ID||'', CPX_SECRET=process.env.CPX_SECRET||'', SURVEY_MAX=+(process.env.SURVEY_MAX_PTS||60000), SURVEY_PTS_PER_USD=+(process.env.SURVEY_PTS_PER_USD||18000);
const md5=x=>crypto.createHash('md5').update(String(x)).digest('hex');
const survOn=()=>!!(CPX_APP_ID&&CPX_SECRET);
const survEarned=u=>Object.values(db.tx).reduce((a,t)=>a+(t&&t.u===u.id&&!t.rev?t.pts:0),0);
// ---- Accounts: Google sign-in (ID token verified here) + email/password. No paid services, no Firebase SDK in the app.
const GOOGLE_CLIENT_ID=process.env.GOOGLE_CLIENT_ID||'';
const hashPw=p=>{const s=crypto.randomBytes(16).toString('hex');return s+':'+crypto.scryptSync(String(p),s,32).toString('hex')};
const checkPw=(p,h)=>{const a=String(h||'').split(':');if(a.length!==2)return false;try{return crypto.timingSafeEqual(Buffer.from(a[1],'hex'),crypto.scryptSync(String(p),a[0],32))}catch(e){return false}};
let gk={gAt:0,gKeys:{}};
async function googleKeys(){if(Date.now()-gk.gAt<36e5&&Object.keys(gk.gKeys).length)return gk.gKeys;
 const r=await fetch('https://www.googleapis.com/oauth2/v3/certs');const j=await r.json();const out={};
 for(const k of (j.keys||[])){try{out[k.kid]=crypto.createPublicKey({key:{kty:'RSA',n:k.n,e:k.e},format:'jwk'})}catch(e){}}
 gk={gAt:Date.now(),gKeys:out};return out}
async function verifyGoogleId(tok){if(!GOOGLE_CLIENT_ID)return {error:'off'};
 const parts=String(tok||'').split('.');if(parts.length!==3)return {error:'bad_token'};
 let head,pl;try{head=JSON.parse(Buffer.from(parts[0],'base64url').toString()||'{}');pl=JSON.parse(Buffer.from(parts[1],'base64url').toString()||'{}')}catch(e){return {error:'bad_token'}}
 const keys=await googleKeys(),key=keys[head.kid];if(!key)return {error:'bad_key'};
 const ok=await new Promise(res=>crypto.verify('RSA-SHA256',Buffer.from(parts[0]+'.'+parts[1]),key,Buffer.from(parts[2],'base64url'),(e,v)=>res(!e&&v)));
 if(!ok)return {error:'bad_sig'};
 if(pl.aud!==GOOGLE_CLIENT_ID)return {error:'bad_aud'};
 if(!['https://accounts.google.com','accounts.google.com'].includes(pl.iss))return {error:'bad_iss'};
 if(!pl.sub||!(pl.exp*1000>Date.now()))return {error:'expired'};
 return {sub:String(pl.sub),email:String(pl.email||''),name:String(pl.name||'')}}
function newUser(q){const u={id:'u'+crypto.randomBytes(8).toString('hex'),token:crypto.randomBytes(24).toString('hex'),points:0,day:day(),count:0,history:[],country:q?country(q):'XX',created:new Date().toISOString()};db.users[u.id]=u;return u}
function mergeInto(from,to){if(!from||!to||from.id===to.id)return 0;const moved=Math.max(0,from.points||0);
 to.points=(to.points||0)+moved;to.history=(from.history||[]).concat(to.history||[]).slice(0,200);
 to.ludoLinked=to.ludoLinked||from.ludoLinked;to.ludoRating=Math.max(to.ludoRating||0,from.ludoRating||0);
 to.ach=Object.assign({},from.ach||{},to.ach||{});
 for(const w of db.wd)if(w.userId===from.id)w.userId=to.id;
 for(const d in db.devices)if(db.devices[d]===from.id)db.devices[d]=to.id;
 from.points=0;from.history=[];from.mergedInto=to.id;return moved}
function accountFor(key,cur,q){db.ids=db.ids||{};const id=db.ids[key];
 if(id&&db.users[id]){const U=db.users[id];if(cur&&cur.id!==U.id)mergeInto(cur,U);return U}
 const U=cur||newUser(q);db.ids[key]=U.id;return U}
const MISSIONS=[{id:'checkin',t:1,pts:0},{id:'ads5',t:5,pts:75},{id:'ads15',t:15,pts:225},{id:'ludo_play',t:1,pts:150},{id:'ludo_win',t:1,pts:300}];
// One-time Ludo achievements. They pay out automatically the moment they are reached, no claim button.
const ACH=[{id:'ludo_install',pts:500,t:1},{id:'ludo_r1200',pts:1000,t:1200},{id:'ludo_r1400',pts:2500,t:1400}];
function grant(u,id){const a=ACH.find(z=>z.id===id);if(!a)return 0;u.ach=u.ach||{};if(u.ach[id])return 0;u.ach[id]=Date.now();u.points+=a.pts;u.history.unshift({pts:a.pts,time:new Date().toISOString().slice(0,16).replace('T',' '),kind:id});return a.pts}
function aview(u){u.ach=u.ach||{};return ACH.map(a=>({id:a.id,reward:a.pts,target:a.t,done:!!u.ach[a.id],progress:a.id==='ludo_install'?(u.ach[a.id]?1:0):Math.min(u.ludoRating||0,a.t),linked:!!u.ludoLinked}))}
const prevDay=()=>new Date(Date.now()-864e5).toISOString().slice(0,10);
function md(u){const t=day();if(!u.m||u.m.day!==t)u.m={day:t,claimed:{},played:0,won:0,matches:{}};return u.m}
function prog(u,id){const m=md(u);return id==='checkin'?1:id.startsWith('ads')?u.count:id==='ludo_play'?m.played:m.won}
function mview(u){const m=md(u);return{streak:u.streak||0,ach:aview(u),list:MISSIONS.map(x=>({id:x.id,target:x.t,progress:Math.min(prog(u,x.id),x.t),claimed:!!m.claimed[x.id],reward:x.id==='checkin'?50+20*Math.min((u.lastCheckin===day()?u.streak:(u.lastCheckin===prevDay()?(u.streak||0)+1:1)),7):x.pts}))}}
let db={users:{},devices:{},tx:{},nonces:{},wd:[],ids:{}};
// Persistence: Render free disk is wiped on restart, so the db is mirrored to Upstash Redis (REST) when configured.
const UP_URL=process.env.UPSTASH_REDIS_REST_URL, UP_TOKEN=process.env.UPSTASH_REDIS_REST_TOKEN, UP_KEY='rewards:db:v1';
let dirty=false,flushing=null,lastSave=0,lastErr='';
async function upcmd(cmd){const r=await fetch(UP_URL,{method:'POST',headers:{Authorization:'Bearer '+UP_TOKEN},body:JSON.stringify(cmd)});const j=await r.json();if(j.error)throw new Error(j.error);return j.result}
async function loadDb(){if(UP_URL&&UP_TOKEN){try{const v=await upcmd(['GET',UP_KEY]);if(v){db=JSON.parse(v);db.ids=db.ids||{};console.log('db loaded from upstash');return}}catch(e){console.log('upstash load failed',e.message);lastErr=e.message;throw e}}
 try{db=JSON.parse(fs.readFileSync(DB))}catch(e){}db.ids=db.ids||{}}
async function doFlush(){if(!dirty)return;dirty=false;const now=Date.now();for(const k of Object.keys(db.nonces))if(now-db.nonces[k].at>36e5)delete db.nonces[k];
 const snap=JSON.stringify(db);try{fs.writeFileSync(DB,snap)}catch(e){}
 if(UP_URL&&UP_TOKEN){try{await upcmd(['SET',UP_KEY,snap]);lastSave=Date.now();lastErr=''}catch(e){dirty=true;lastErr=e.message;console.log('upstash save failed',e.message)}}}
const flush=()=>{if(!flushing)flushing=doFlush().finally(()=>{flushing=null});return flushing.then(()=>dirty?doFlush():0)};
const save=()=>{dirty=true};
setInterval(()=>{if(dirty)flush()},1500);
for(const sig of ['SIGTERM','SIGINT'])process.on(sig,async()=>{try{await flush()}catch(e){}process.exit(0)});

const day=()=>new Date().toISOString().slice(0,10);
const send=(r,c,o)=>{r.writeHead(c,{'content-type':'application/json'});r.end(JSON.stringify(o))};
// Country comes from the network edge (e.g. Cloudflare CF-IPCountry), never from the client. Client locale is ignored for rewards.
const country=q=>String(q.headers['cf-ipcountry']||q.headers['x-country']||'XX').toUpperCase();
const auth=q=>{const t=(q.headers.authorization||'').replace('Bearer ','');return Object.values(db.users).find(u=>u.token===t)};
const body=q=>new Promise(r=>{let d='';q.on('data',c=>{d+=c;if(d.length>1e5)q.destroy()});q.on('end',()=>{try{r(JSON.parse(d||'{}'))}catch(e){r({})}})});
// Google AdMob SSV public keys
let keys={};const fetchKeys=()=>new Promise(res=>https.get('https://www.gstatic.com/admob/reward/verifier-keys.json',r=>{let d='';r.on('data',c=>d+=c);r.on('end',()=>{try{JSON.parse(d).keys.forEach(k=>keys[k.keyId]=k.pem)}catch(e){}res()})}).on('error',res));
async function verifySSV(url){const qs=url.split('?')[1]||'';const i=qs.indexOf('&signature=');if(i<0)return false;
 const msg=qs.slice(0,i),p=new URLSearchParams(qs.slice(i+1)),sig=p.get('signature'),kid=p.get('key_id');
 if(!keys[kid])await fetchKeys();if(!keys[kid])return false;
 return crypto.createVerify('SHA256').update(msg).verify(keys[kid],Buffer.from(sig.replace(/-/g,'+').replace(/_/g,'/'),'base64'))}
function view(u){const t=day();if(u.day!==t){u.day=t;u.count=0}
 return{points:u.points,todayCount:u.count,dailyLimit:DAILY,cooldownSec:COOLDOWN,sinceLastAdSec:u.lastAd?Math.floor((Date.now()-u.lastAd)/1000):999,country:u.country,rate:RATES[u.country]||DEFAULT_RATE,history:u.history.slice(0,50),missions:mview(u),surveys:{enabled:survOn(),earned:survEarned(u)},account:{email:u.email||'',name:u.name||'',provider:u.gsub?'google':u.email?'email':''},withdrawals:db.wd.filter(w=>w.userId===u.id).map(w=>({points:w.points,wallet:w.wallet,status:w.status,created:w.created.slice(0,10)}))}}
const ADMIN_HTML=`<!doctype html><html lang="ar" dir="rtl"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>لوحة الأرباح</title>
<style>body{font-family:system-ui,Tahoma,sans-serif;background:#0B1020;color:#F2F5FF;margin:0;padding:16px}h1{font-size:20px}input,button{font:inherit;padding:10px;border-radius:10px;border:1px solid #27325A;background:#151C33;color:#F2F5FF}button{background:#00D4A6;color:#06241d;border:0;font-weight:700}
.g{display:grid;grid-template-columns:repeat(auto-fit,minmax(130px,1fr));gap:8px;margin:12px 0}.c{background:#151C33;border:1px solid #27325A;border-radius:12px;padding:10px;text-align:center}.c b{display:block;font-size:20px}.c span{font-size:12px;color:#8D9AC4}
table{width:100%;border-collapse:collapse;font-size:13px;display:block;overflow-x:auto}td,th{padding:8px 6px;border-bottom:1px solid #27325A;text-align:center;white-space:nowrap}th{color:#8D9AC4}</style>
<h1>لوحة الأرباح والمستخدمين</h1><div id=lg><input id=k type=password placeholder="مفتاح الأدمن"> <button onclick=go()>دخول</button></div><div id=o></div>
<script>async function go(){const k=document.getElementById('k').value||sessionStorage.k;sessionStorage.k=k;const r=await fetch('/admin/users',{headers:{'x-admin-key':k}});if(!r.ok){document.getElementById('o').textContent='المفتاح غلط';return}const d=await r.json();document.getElementById('lg').style.display='none';const t=d.totals,e=x=>String(x).replace(/[<>&]/g,'');
document.getElementById('o').innerHTML='<div class=g>'+[['مستخدمين',d.count],['كل النقط',t.points],['من الإعلانات',t.adPts],['من الاستبيانات',t.surveyPts],['من المهام',t.missionPts],['من لودو',t.ludoPts]].map(a=>'<div class=c><b>'+a[1]+'</b><span>'+a[0]+'</span></div>').join('')+'</div><table><tr><th>المستخدم</th><th>الدولة</th><th>النقط</th><th>إعلانات</th><th>استبيانات</th><th>مهام</th><th>لودو</th><th>تصنيف</th><th>تسجيل</th></tr>'+d.users.map(u=>'<tr><td>'+e(u.id.slice(0,7))+'</td><td>'+e(u.country)+'</td><td>'+u.points+'</td><td>'+u.adPts+'</td><td>'+u.surveyPts+'</td><td>'+u.missionPts+'</td><td>'+u.ludoPts+'</td><td>'+u.ludoRating+'</td><td>'+e(u.created)+'</td></tr>').join('')+'</table>'}
if(sessionStorage.k)go()</script></html>`;
const PRIVACY_HTML=`<!doctype html><html lang="ar" dir="rtl"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>سياسة الخصوصية - نقاط وجوائز</title>
<style>body{font-family:system-ui,Tahoma,sans-serif;max-width:720px;margin:auto;padding:20px;line-height:1.9;color:#222}h1{font-size:22px}h2{font-size:17px;margin-top:22px}</style>
<h1>سياسة الخصوصية - تطبيق «نقاط وجوائز»</h1><p>آخر تحديث: 4 ديسمبر 2026</p>
<h2>اللي بنجمعه</h2><p>رقم تعريف مشفّر للجهاز (بنخزّن بصمة مشفّرة مش الرقم الأصلي)، دولتك من عنوان الشبكة، النقط اللي كسبتها، عدد الإعلانات والاستبيانات والمهام اللي خلّصتها. مش بنطلب اسمك ولا رقم تليفونك ولا إيميلك لاستخدام التطبيق. رقم فودافون كاش بيتطلب بس لو طلبت سحب.</p>
<h2>الإعلانات</h2><p>التطبيق بيعرض إعلانات من Google AdMob، وممكن Google تستخدم معرّف الإعلانات في جهازك. تقدر تتحكم فيه من إعدادات جهازك. سياسة Google: policies.google.com/privacy</p>
<h2>الاستبيانات</h2><p>الاستبيانات بتقدمها شركة CPX Research وشركاء بحوث السوق. بنبعتلهم رقم مستخدم داخلي عشوائي بس عشان يحسبوا النقط ليك. إجاباتك بتروح للشركة اللي بتعمل الاستبيان حسب سياستها.</p>
<h2>استخدام البيانات</h2><p>بنستخدمها عشان نحسب نقطك ونمنع الغش (حساب واحد لكل جهاز). مش بنبيع بياناتك.</p>
<h2>الأطفال</h2><p>التطبيق مش موجّه لأقل من 13 سنة، والاستبيانات لمن عمره 16 سنة أو أكتر.</p>
<h2>حذف البيانات</h2><p>ابعتلنا على الإيميل تحت وهنحذف حسابك وبياناتك.</p>
<h2>تواصل</h2><p>abdallahaligaber2005@gmail.com</p>
<hr dir="ltr"><div dir="ltr"><h1>Privacy Policy - Points and Rewards app</h1><p>Last updated: December 4, 2026</p>
<p><b>What we collect:</b> a hashed device identifier (not the raw ID), your country from your network address, your points, and counts of ads, surveys and missions you complete. We do not ask for your name, phone number or email to use the app. A Vodafone Cash number is requested only if you ask for a withdrawal.</p>
<p><b>Ads:</b> the app shows ads from Google AdMob, which may use your device advertising ID. You can control it in your device settings. See policies.google.com/privacy.</p>
<p><b>Surveys:</b> surveys are provided by CPX Research and market research partners. We send them a random internal user ID so they can credit your points. Your answers go to the company running the survey under its own policy.</p>
<p><b>Use:</b> to calculate your points and prevent fraud (one account per device). We do not sell your data.</p>
<p><b>Children:</b> the app is not for children under 13, and surveys are for users 16 and older.</p>
<p><b>Deletion:</b> email us and we will delete your account and data. <b>Contact:</b> abdallahaligaber2005@gmail.com</p></div></html>`;
const DOWNLOAD_HTML=`<!doctype html><html lang="ar" dir="rtl"><meta charset="utf-8"><meta name="monetag" content="d004fb3c83d94c064f7ccc0d6b79913a"><script>(function(s){s.dataset.zone='12422701',s.src='https://nap5k.com/tag.min.js'})([document.documentElement, document.body].filter(Boolean).pop().appendChild(document.createElement('script')))</script><meta name="viewport" content="width=device-width,initial-scale=1">
<title>حمّل التطبيقات - نقاط وجوائز</title>
<style>
:root{--bg:#0b1020;--card:#151c33;--ac:#22d3a6;--tx:#e8edf7;--mut:#93a0bd}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--tx);font-family:system-ui,Tahoma,sans-serif;line-height:1.8}
.wrap{max-width:760px;margin:auto;padding:26px 18px 40px}
h1{font-size:26px;margin:6px 0 4px}h2{font-size:19px;margin:0 0 6px}
.sub{color:var(--mut);margin:0 0 22px}
.card{background:var(--card);border:1px solid #23304f;border-radius:18px;padding:18px;margin-bottom:16px}
.card p{color:var(--mut);margin:6px 0 14px;font-size:15px}
.meta{color:var(--mut);font-size:13px;margin:0 0 12px}
.btn{display:block;text-align:center;background:var(--ac);color:#062018;font-weight:700;text-decoration:none;padding:14px;border-radius:14px;font-size:17px}
.btn.alt{background:#2b3a63;color:var(--tx)}
.note{color:var(--mut);font-size:13px;margin-top:10px}
.adslot{margin:22px 0;min-height:90px}
footer{color:var(--mut);font-size:13px;border-top:1px solid #23304f;padding-top:16px;margin-top:10px}
footer a{color:var(--ac)}
.badge{display:inline-block;background:#1e2a47;color:var(--ac);border-radius:999px;padding:2px 10px;font-size:12px;margin-inline-start:8px}
</style>
<div class="wrap">
<h1>نقاط وجوائز <span class="badge">تحميل مباشر</span></h1>
<p class="sub">تطبيقات أندرويد من تطوير عبدالله علي. نزّل من هنا مباشرة، من غير متجر.</p>

<div class="card">
<h2>نقاط وجوائز</h2>
<p>اكسب نقط من مشاهدة الإعلانات والمهام اليومية والاستبيانات، واستبدلها بكروت رصيد ومحافظ فودافون كاش وانستا باي.</p>
<p class="meta">الحجم: 5 ميجا · أندرويد 7 وأحدث</p>
<a class="btn" href="https://gofile.io/d/WV3xSZWR" rel="noopener">تحميل نقاط وجوائز</a>
<p class="note">النقط بتتحسب على السيرفر، وحساب واحد لكل جهاز.</p>
</div>

<div class="card">
<h2>لودو أونلاين</h2>
<p>لعبة لودو أونلاين مع شات وأصدقاء وتصنيف. العب مباريات واكسب نقط في تطبيق نقاط وجوائز.</p>
<p class="meta">الحجم: 38 ميجا · أندرويد 7 وأحدث</p>
<a class="btn alt" href="https://gofile.io/d/suvcPrb6" rel="noopener">تحميل لودو أونلاين</a>
</div>



<div class="card">
<h2>إزاي تنزّل</h2>
<p>1. اضغط زر التحميل واختار التحميل من الصفحة.<br>2. افتح الملف من الإشعارات أو مجلد التنزيلات.<br>3. لو ظهر تحذير «تثبيت من مصدر غير معروف»، اسمح للتطبيق اللي بتستخدمه بالتحميل، وبعدين ارجع واضغط تثبيت.</p>
</div>

<footer>
<a href="/privacy">سياسة الخصوصية</a> · للتواصل: abdallahaligaber2005@gmail.com
<div dir="ltr" style="margin-top:8px">Points &amp; Rewards · Ludo — direct APK downloads</div>
</footer>
</div></html>`;
const server=http.createServer(async(q,r)=>{const url=new URL(q.url,'http://x'),p=url.pathname;
 r.setHeader('Access-Control-Allow-Origin','*');r.setHeader('Access-Control-Allow-Headers','content-type,authorization,x-admin-key');r.setHeader('Access-Control-Allow-Methods','GET,POST,OPTIONS');
 if(q.method==='OPTIONS'){r.writeHead(204);return r.end()}
 if(p==='/admin'||p==='/admin/'){r.writeHead(200,{'content-type':'text/html; charset=utf-8','cache-control':'no-store'});return r.end(ADMIN_HTML)}
 if(p==='/privacy'){r.writeHead(200,{'content-type':'text/html; charset=utf-8'});return r.end(PRIVACY_HTML)}
 if(p==='/download'||p==='/'){r.writeHead(200,{'content-type':'text/html; charset=utf-8'});return r.end(DOWNLOAD_HTML)}
 if(p==='/health')return send(r,200,{ok:true,persist:UP_URL?'upstash':'file',lastSave,saveError:!!lastErr});
 if(p==='/app-ads.txt'){r.writeHead(200,{'content-type':'text/plain; charset=utf-8'});return r.end('google.com, pub-2329646225164915, DIRECT, f08c47fec0942fa0\n')}
 try{

 if(p==='/api/auth/google'&&q.method==='POST'){const b=await body(q);const cur=auth(q);
  const g=await verifyGoogleId(b.idToken);if(g.error)return send(r,400,{error:g.error});
  const U=accountFor('g:'+g.sub,cur,q);U.gsub=g.sub;if(g.email)U.email=g.email;if(g.name)U.name=g.name;save();await flush();
  return send(r,200,{token:U.token,account:{email:U.email||'',name:U.name||'',provider:'google'}})}
 if(p==='/api/auth/email'&&q.method==='POST'){const b=await body(q);const cur=auth(q);
  const email=String(b.email||'').trim().toLowerCase(),pw=String(b.password||'');
  if(!/^[^@\s]+@[^@\s]+\.[a-z]{2,}$/i.test(email))return send(r,400,{error:'bad_email'});
  if(pw.length<6)return send(r,400,{error:'weak_password'});
  db.ids=db.ids||{};const key='em:'+email,existing=db.ids[key]&&db.users[db.ids[key]];
  if(b.mode==='signup'){if(existing)return send(r,409,{error:'email_taken'});
   const U=(cur&&!cur.email&&!cur.gsub)?cur:newUser(q);U.email=email;U.pw=hashPw(pw);db.ids[key]=U.id;save();await flush();
   return send(r,200,{token:U.token,account:{email,name:U.name||'',provider:'email'}})}
  if(!existing||!checkPw(pw,existing.pw))return send(r,401,{error:'bad_login'});
  if(cur&&cur.id!==existing.id)mergeInto(cur,existing);
  existing.email=email;save();await flush();
  return send(r,200,{token:existing.token,account:{email,name:existing.name||'',provider:'email'}})}
 if(p==='/api/register'&&q.method==='POST'){const b=await body(q);const dev=String(b.deviceId||'');if(!/^[0-9a-f]{64}$/.test(dev))return send(r,400,{error:'bad_device'});
  // one account per device: same device always maps to the same user
  let id=db.devices[dev];if(!id){id='u'+crypto.randomBytes(8).toString('hex');db.devices[dev]=id;db.users[id]={id,token:crypto.randomBytes(24).toString('hex'),points:0,day:day(),count:0,history:[],country:country(q),created:new Date().toISOString()};}
  const u=db.users[id];if(country(q)!=='XX')u.country=country(q);save();return send(r,200,{token:u.token})}
 if(p==='/api/me'){const u=auth(q);if(!u)return send(r,401,{error:'auth'});return send(r,200,view(u))}
 if(p==='/api/ad/start'&&q.method==='POST'){const u=auth(q);if(!u)return send(r,401,{error:'auth'});view(u);
  if(DAILY>0&&u.count+(u.pending||0)>=DAILY)return send(r,429,{error:'daily_limit'});
  if(Date.now()-(u.lastAd||0)<COOLDOWN*1000)return send(r,429,{error:'cooldown'});u.lastAd=Date.now();
  const n=crypto.randomBytes(12).toString('hex');db.nonces[n]={userId:u.id,at:Date.now()};u.pending=(u.pending||0)+1;save();return send(r,200,{userId:u.id,nonce:n})}
 if(p==='/api/ssv'){ // Google calls this after a rewarded ad is truly completed
  if(SSV_ENFORCE&&!(await verifySSV(q.url)))return send(r,403,{error:'bad_signature'});
  const tid=url.searchParams.get('transaction_id'),uid=url.searchParams.get('user_id'),cu=url.searchParams.get('custom_data');
  if(!tid)return send(r,200,{ok:true}); // Google's verify ping
  if(db.tx[tid])return send(r,200,{ok:true,dup:true});
  const n=db.nonces[cu],u=db.users[uid];if(!u||!n||n.userId!==uid)return send(r,200,{ok:false});
  delete db.nonces[cu];u.pending=Math.max(0,(u.pending||1)-1);view(u);db.tx[tid]=1;
  if(DAILY>0&&u.count>=DAILY)return send(r,200,{ok:false,error:'daily_limit'});
  const rate=RATES[u.country]||DEFAULT_RATE;u.count++;u.points+=rate;u.history.unshift({pts:rate,time:new Date().toISOString().slice(0,16).replace('T',' ')});save();return send(r,200,{ok:true})}
 if(p==='/api/missions/claim'&&q.method==='POST'){const u=auth(q);if(!u)return send(r,401,{error:'auth'});view(u);const b=await body(q),m=md(u),x=MISSIONS.find(z=>z.id===b.id);
  if(!x)return send(r,400,{error:'unknown'});if(m.claimed[x.id])return send(r,400,{error:'already_claimed'});
  if(prog(u,x.id)<x.t)return send(r,400,{error:'not_done'});
  let pts=x.pts;if(x.id==='checkin'){u.streak=u.lastCheckin===prevDay()?(u.streak||0)+1:1;u.lastCheckin=day();pts=50+20*Math.min(u.streak,7)}
  m.claimed[x.id]=1;u.points+=pts;u.history.unshift({pts,time:new Date().toISOString().slice(0,16).replace('T',' '),kind:x.id});save();return send(r,200,{ok:true,pts})}
 // Ticket for the Ludo game: signed with the shared secret, 10 minutes, identifies the rewards user to the Ludo server.
 if(p==='/api/ludo/ticket'&&q.method==='POST'){const u=auth(q);if(!u)return send(r,401,{error:'auth'});if(!LUDO_SECRET)return send(r,503,{error:'off'});
  const pl=Buffer.from(JSON.stringify({u:u.id,exp:Date.now()+600000})).toString('base64url');return send(r,200,{ticket:pl+'.'+crypto.createHmac('sha256',LUDO_SECRET).update(pl).digest('base64url')})}
 // The rewards app saw Ludo installed on this phone (PackageManager). One account per device, paid once.
 if(p==='/api/ludo/installed'&&q.method==='POST'){const u=auth(q);if(!u)return send(r,401,{error:'auth'});const pts=grant(u,'ludo_install');save();return send(r,200,{ok:true,pts})}
 // Called by the Ludo game SERVER (shared secret), never by the phone. Idempotent per match, capped per day.
 if(p==='/api/ludo/event'&&q.method==='POST'){if(!LUDO_SECRET||q.headers['x-ludo-secret']!==LUDO_SECRET)return send(r,403,{error:'forbidden'});
  const b=await body(q),u=db.users[b.userId];
  if(u&&b.event==='linked'){u.ludoLinked=true;save();return send(r,200,{ok:true})}
  if(u&&b.event==='rating'){const rt=Math.floor(+b.rating);if(!(rt>=0&&rt<=4000))return send(r,400,{error:'bad'});u.ludoLinked=true;u.ludoRating=Math.max(u.ludoRating||0,rt);const g=[];for(const a of ACH)if(a.id.startsWith('ludo_r')&&u.ludoRating>=a.t){const x=grant(u,a.id);if(x)g.push(a.id)}save();return send(r,200,{ok:true,granted:g})}
  if(!u||!b.matchId||!['played','won'].includes(b.event))return send(r,400,{error:'bad'});
  const m=md(u),k=b.event+':'+b.matchId;if(m.matches[k])return send(r,200,{ok:true,dup:true});
  if(b.event==='played'&&m.played>=5||b.event==='won'&&m.won>=3)return send(r,200,{ok:false,error:'cap'});
  m.matches[k]=1;m[b.event==='played'?'played':'won']++;save();return send(r,200,{ok:true})}

 // Survey wall URL for this user. ext_user_id is our user id, the hash is computed here.
 if(p==='/api/survey/url'){const u=auth(q);if(!u)return send(r,401,{error:'auth'});if(!survOn())return send(r,503,{error:'off'});
  const qs=new URLSearchParams({app_id:CPX_APP_ID,ext_user_id:u.id,secure_hash:md5(u.id+'-'+CPX_SECRET)});return send(r,200,{url:'https://offers.cpx-research.com/index.php?'+qs})}
 // CPX calls this when a survey is completed (status 1) or reversed (status 2). Hash = md5(trans_id-secret).
 if(p==='/api/cpx/postback'){if(!survOn())return send(r,503,{error:'off'});const g=k=>url.searchParams.get(k)||'';
  const tid=g('trans_id'),uid=g('user_id'),st=g('status'),h=(g('secure_hash')||g('hash')).toLowerCase();
  if(!tid||!h||h!==md5(tid+'-'+CPX_SECRET))return send(r,403,{error:'bad_hash'});
  const u=db.users[uid];if(!u)return send(r,200,{ok:false,error:'no_user'});const key='cpx:'+tid,old=db.tx[key];
  if(st==='1'){if(old)return send(r,200,{ok:true,dup:true});const pts=Math.max(0,Math.min(SURVEY_MAX,Math.round((+g('amount_local')||0)*SURVEY_PTS_PER_USD)));if(!pts)return send(r,200,{ok:false,error:'zero'});
   db.tx[key]={u:u.id,pts,at:Date.now()};u.points+=pts;u.history.unshift({pts,time:new Date().toISOString().slice(0,16).replace('T',' '),kind:'survey'});save();await flush();return send(r,200,{ok:true})}
  if(st==='2'){if(!old||old.rev)return send(r,200,{ok:true,dup:true});old.rev=1;u.points-=old.pts; // can go negative, which blocks withdrawing until earned back
   u.history.unshift({pts:-old.pts,time:new Date().toISOString().slice(0,16).replace('T',' '),kind:'survey_rev'});save();await flush();return send(r,200,{ok:true})}
  return send(r,200,{ok:false,error:'status'})}
 if(p==='/api/withdraw'&&q.method==='POST'){const u=auth(q);if(!u)return send(r,401,{error:'auth'});const b=await body(q);const pts=+b.points;
  if(!(pts>=MIN_WITHDRAW)||pts>u.points)return send(r,400,{error:'insufficient'});
  if(!['vodafone_cash','instapay'].includes(b.wallet)||!/^01[0-9]{9}$/.test(String(b.number)))return send(r,400,{error:'bad_wallet'});
  if(db.wd.some(w=>w.userId===u.id&&w.status==='pending_review'))return send(r,400,{error:'pending_exists'});
  u.points-=pts;db.wd.push({id:'w'+crypto.randomBytes(6).toString('hex'),userId:u.id,points:pts,wallet:b.wallet,number:b.number,status:'pending_review',created:new Date().toISOString()});save();await flush();return send(r,200,{ok:true})}
 if(p.startsWith('/admin/')){if(!ADMIN_KEY||q.headers['x-admin-key']!==ADMIN_KEY)return send(r,403,{error:'forbidden'});
  if(p==='/admin/users'){const cat=h=>!h.kind?'ads':h.kind==='survey'||h.kind==='survey_rev'?'surveys':h.kind.startsWith('ludo_')?'ludo':'missions';
   const rows=Object.values(db.users).map(u=>{const c={ads:0,surveys:0,ludo:0,missions:0};for(const h of u.history)c[cat(h)]+=h.pts;
    return{id:u.id,country:u.country,points:u.points,adPts:c.ads,surveyPts:c.surveys,ludoPts:c.ludo,missionPts:c.missions,adsToday:u.count||0,ludoRating:u.ludoRating||0,created:(u.created||'').slice(0,10)}}).sort((a,b)=>b.points-a.points);
   const sum=k=>rows.reduce((a,x)=>a+x[k],0);
   return send(r,200,{count:rows.length,totals:{points:sum('points'),adPts:sum('adPts'),surveyPts:sum('surveyPts'),ludoPts:sum('ludoPts'),missionPts:sum('missionPts')},users:rows})}
  if(p==='/admin/withdrawals')return send(r,200,db.wd.filter(w=>w.status==='pending_review'));
  const m=p.match(/^\/admin\/withdrawals\/(\w+)\/(approve|reject)$/);if(m&&q.method==='POST'){const w=db.wd.find(x=>x.id===m[1]);if(!w)return send(r,404,{error:'nf'});
   w.status=m[2]==='approve'?'approved':'rejected';if(m[2]==='reject')db.users[w.userId].points+=w.points;save();await flush();return send(r,200,w)}}
 send(r,404,{error:'nf'})}catch(e){send(r,500,{error:'server'})}});
loadDb().then(()=>server.listen(PORT,()=>console.log('listening',PORT,UP_URL?'upstash':'file-only'))).catch(e=>{console.log('fatal: cannot load db',e.message);process.exit(1)});
