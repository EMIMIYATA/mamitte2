/* Mamitte service worker v20261114: 画面(HTML)は常に最新を取りにいく */
const V='mamitte-v20261212c';
self.addEventListener('install',e=>{self.skipWaiting()});
self.addEventListener('activate',e=>{e.waitUntil((async()=>{
  for(const k of await caches.keys())await caches.delete(k);
  await self.clients.claim();
  for(const c of await self.clients.matchAll({type:'window'}))try{c.navigate(c.url)}catch(_){}
})())});
self.addEventListener('fetch',e=>{
  const r=e.request;if(r.method!=='GET')return;
  const u=new URL(r.url);if(u.origin!==location.origin)return;
  e.respondWith(fetch(r,{cache:'no-store'}).catch(()=>caches.match(r)));
});

self.addEventListener('push',e=>{
  let d={};try{d=e.data?e.data.json():{}}catch(_){try{d={body:e.data.text()}}catch(__){}}
  e.waitUntil(self.registration.showNotification(d.title||'Mamitte',{body:d.body||'',tag:d.tag||undefined,data:{url:d.url||'/'}}));
});
self.addEventListener('notificationclick',e=>{
  e.notification.close();
  e.waitUntil((async()=>{
    const cs=await clients.matchAll({type:'window',includeUncontrolled:true});
    for(const c of cs){if('focus' in c){try{await c.focus();return}catch(_){}}}
    if(clients.openWindow)await clients.openWindow((e.notification.data&&e.notification.data.url)||'/');
  })());
});
