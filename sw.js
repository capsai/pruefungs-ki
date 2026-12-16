// App offline verfügbar machen. Das KI-Modell speichert WebLLM selbst.
const V = "pk-v1";
const SHELL = ["./", "index.html", "app.js", "worker.js", "lib/web-llm.js", "lib/marked.js", "manifest.webmanifest", "icon-192.png", "icon-512.png"];
self.addEventListener("install", (e) => { e.waitUntil(caches.open(V).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting())); });
self.addEventListener("activate", (e) => { e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k.startsWith("pk-") && k !== V).map((k) => caches.delete(k)))).then(() => self.clients.claim())); });
self.addEventListener("fetch", (e) => {
  const u = new URL(e.request.url);
  if (u.origin !== location.origin || e.request.method !== "GET") return;
  const net = (key) => fetch(e.request).then((r) => { if (r.ok) { const cl = r.clone(); caches.open(V).then((c) => c.put(key, cl)); } return r; });
  if (u.pathname.endsWith("notes.enc")) {
    const key = new Request(u.origin + u.pathname);
    e.respondWith(net(key).catch(() => caches.match(key)));
    return;
  }
  // App-Dateien: zuerst Netz (für Updates), sonst Cache
  e.respondWith(net(e.request).catch(() => caches.match(e.request, { ignoreSearch: true })));
});
