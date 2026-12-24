/* Abre la app sin señal. Guarda dos cosas: la página y las tres librerías de Firebase.
   - La página sale siempre de la red; la copia se usa solo si la red no contesta en 3 s. Por eso no hay versión que subir.
   - Las librerías no cambian para una misma versión (viene en ?fb=, desde index.html): copia primero.
   Datos y login de Firebase pasan directo: Firestore ya guarda lo pendiente y lo sube al volver la señal. */
const FB = new URL(self.location).searchParams.get('fb');
const CACHE = 'garage-' + FB;   // el prefijo importa: Rutina-Gym comparte el origen drbac91.github.io
const LIBS = ['app', 'auth', 'firestore'].map(n => `https://www.gstatic.com/firebasejs/${FB}/firebase-${n}.js`);
const PAGINA = ['./', './index.html'].map(p => new URL(p, self.location).pathname);

const guardar = async (clave, res) => { if (res.ok) await (await caches.open(CACHE)).put(clave, res.clone()); return res; };
const lib = async url => (await caches.match(url)) || guardar(url, await fetch(url));

self.addEventListener('install', e => {
  e.waitUntil(Promise.all([fetch('./', { cache: 'reload' }).then(r => { if (!r.ok) throw new Error(r.status); return guardar('./', r); }), ...LIBS.map(lib)]).then(() => self.skipWaiting()));
});
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k.startsWith('garage-') && k !== CACHE).map(k => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener('fetch', e => {
  if (LIBS.includes(e.request.url)) return e.respondWith(lib(e.request.url));
  if (e.request.mode !== 'navigate' || !PAGINA.includes(new URL(e.request.url).pathname)) return;
  const red = fetch(e.request).then(r => guardar('./', r));
  e.waitUntil(red.then(() => Promise.all(LIBS.map(lib))).catch(() => {}));   // si algo borró las copias, se rehacen al abrir con señal
  e.respondWith((async () => {
    const copia = await caches.match('./');
    if (!copia) return red;
    const r = await Promise.race([red.catch(() => null), new Promise(ok => setTimeout(ok, 3000))]);
    return r && r.ok ? r : copia;
  })());
});
