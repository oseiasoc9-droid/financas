/* Minhas Finanças: guarda o app no aparelho para abrir sem internet. Os dados ficam no app; aqui só os arquivos.
   Também recebe os avisos dos bancos (Web Push, mandados pela função "banco" do Supabase). */
const C="financas-v106";
const SHELL=["./","./index.html","./empresa.html","./manifest.webmanifest","./icon.svg","./icon-192.png","./badge-96.png","https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2.118.0/dist/umd/supabase.js"];
self.addEventListener("install",e=>{e.waitUntil(caches.open(C).then(c=>c.addAll(SHELL.map(x=>new Request(x,{cache:"reload"})))).then(()=>self.skipWaiting()))});
self.addEventListener("activate",e=>{e.waitUntil(caches.keys().then(ks=>Promise.all(ks.filter(k=>k!==C).map(k=>caches.delete(k)))).then(()=>self.clients.claim()))});
self.addEventListener("fetch",e=>{
  const r=e.request;if(r.method!=="GET")return;
  const u=new URL(r.url);if(u.hostname.endsWith("supabase.co"))return;
  if(r.mode==="navigate"||u.origin===location.origin){
    /* página e arquivos do app: sempre pergunta ao site se mudou (sem usar a cópia de até 10 minutos do navegador), para a versão nova chegar na hora */
    const fresco=r.mode==="navigate"||/\.(html|js|webmanifest)$|\/$/.test(u.pathname);
    e.respondWith((fresco?fetch(u.href,{cache:"no-cache",credentials:"same-origin"}):fetch(r)).then(res=>{if(res.redirected)return Response.redirect(res.url,302);if(res.ok){const cp=res.clone();caches.open(C).then(c=>c.put(r,cp))}return res}).catch(()=>caches.match(r,{ignoreSearch:true}).then(m=>m||caches.match("./index.html"))));return}
  e.respondWith(caches.match(r).then(m=>m||fetch(r).then(res=>{if(res.ok||res.type==="opaque"){const cp=res.clone();caches.open(C).then(c=>c.put(r,cp))}return res})));
});

/* aviso dos bancos: com o app aberto na tela, a página toca o som próprio dela; fechado, o celular mostra a notificação com o som dele */
self.addEventListener("push",e=>{let m={};try{m=e.data?e.data.json():{}}catch(x){m={body:e.data?e.data.text():""}}
  const mostra=()=>self.registration.showNotification(m.title||"Minhas Finanças",{body:m.body||"",tag:m.tag||"banco-avisos",renotify:true,icon:"icon-192.png",badge:"badge-96.png",vibrate:[120,60,120,60,240],data:{url:m.url||"./index.html?bancos=1"}});
  e.waitUntil(self.clients.matchAll({type:"window",includeUncontrolled:true}).then(cs=>{const vis=cs.filter(c=>c.visibilityState==="visible"&&c.focused);
    vis.forEach(c=>c.postMessage({tipo:"banco-aviso",title:m.title,body:m.body}));
    if(!vis.length||m.tag==="banco-teste")return mostra()}))});
/* tocou no aviso: abre (ou traz para a frente) o app já na caixa dos bancos */
self.addEventListener("notificationclick",e=>{e.notification.close();const url=new URL((e.notification.data&&e.notification.data.url)||"./index.html?bancos=1",self.registration.scope).href,pg=new URL(url).pathname;
  e.waitUntil(self.clients.matchAll({type:"window",includeUncontrolled:true}).then(cs=>{const c=cs.find(c=>new URL(c.url).pathname===pg);
    if(c)return c.focus().then(w=>(w||c).postMessage({tipo:"abrir-bancos"}));
    if(cs[0]&&cs[0].navigate)return cs[0].navigate(url).then(w=>w&&w.focus());
    return self.clients.openWindow(url)}))});
