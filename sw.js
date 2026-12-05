const V='rm-2026.12.05-5',CORE=['./','index.html','mp.js','voice.js','manifest.webmanifest','icons/icon-192.png','icons/icon-512.png'];
self.addEventListener('install',e=>{self.skipWaiting();e.waitUntil(caches.open(V).then(c=>c.addAll(CORE)))});
self.addEventListener('activate',e=>e.waitUntil(caches.keys().then(ks=>Promise.all(ks.filter(k=>k!==V).map(k=>caches.delete(k)))).then(()=>self.clients.claim())));
self.addEventListener('fetch',e=>{const r=e.request;if(r.method!=='GET'||new URL(r.url).origin!==location.origin)return;
 if(new URL(r.url).pathname.endsWith('version.json'))return;  // always straight from the network
 if(r.mode==='navigate'||r.url.endsWith('/')||r.url.endsWith('index.html')){e.respondWith(fetch(r).then(res=>{const c=res.clone();caches.open(V).then(x=>x.put('index.html',c));return res}).catch(()=>caches.match('index.html')));return}
 if(r.url.endsWith('mp.js')||r.url.endsWith('voice.js')){const k=r.url.endsWith('mp.js')?'mp.js':'voice.js';e.respondWith(fetch(r).then(res=>{const c=res.clone();caches.open(V).then(x=>x.put(k,c));return res}).catch(()=>caches.match(k)));return}
 e.respondWith(caches.match(r).then(m=>m||fetch(r).then(res=>{const c=res.clone();caches.open(V).then(x=>x.put(r,c));return res})))});
