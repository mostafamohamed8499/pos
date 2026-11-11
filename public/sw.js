// Service worker: lets the till load with no internet after one online visit.
// - The till pages (/sell, /sell/setup): network first (4 s), else the last copy that loaded.
// - Build assets (/_next/static, hashed): cache first, kept across versions, so a cached page
//   always finds the scripts it was built with.
// - Product images: cached as seen (stale while revalidate), at most 500.
// Data never goes through these caches: the till keeps its own database (IndexedDB) and the
// Supabase API is always called live.
const SHELL = "pos-shell-v1";
const STATIC = "pos-static";
const IMAGES = "pos-images";
const TILL_PAGES = ["/sell", "/sell/setup"];
const MAX_STATIC = 1500;
const MAX_IMAGES = 500;

self.addEventListener("install", () => {
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      const keep = new Set([SHELL, STATIC, IMAGES]);
      for (const name of await caches.keys()) if (!keep.has(name)) await caches.delete(name);
      await self.clients.claim();
    })(),
  );
});

// The page posts the assets it loaded (some came before this worker controlled it).
self.addEventListener("message", (event) => {
  const data = event.data || {};
  if (data.type === "cache-urls" && Array.isArray(data.urls)) {
    event.waitUntil(
      (async () => {
        const cache = await caches.open(STATIC);
        for (const url of data.urls) {
          const u = new URL(url, self.location.origin);
          if (u.origin !== self.location.origin || !u.pathname.startsWith("/_next/static/")) continue;
          // Already cached: put it back at the end, so trimming never drops what the till page loads.
          const hit = await cache.match(u.href);
          if (hit) {
            await cache.delete(u.href);
            await cache.put(u.href, hit);
            continue;
          }
          try {
            const res = await fetch(u.href, { credentials: "same-origin" });
            if (res.ok) await cache.put(u.href, res);
          } catch {
            // offline: it'll be cached the next time it's fetched
          }
        }
        await trim(STATIC, MAX_STATIC);
      })(),
    );
  }
  // A till page reached by an in-app navigation (after pairing or sign-in) never passed through the
  // navigate handler below, so the page asks for its document to be kept.
  if (data.type === "cache-page" && TILL_PAGES.includes(data.path)) {
    event.waitUntil(
      (async () => {
        try {
          const res = await fetch(data.path, { credentials: "same-origin" });
          if (res.ok && !res.redirected && res.type === "basic") await (await caches.open(SHELL)).put(data.path, res);
        } catch {
          // offline: the copy already cached (if any) stays
        }
      })(),
    );
  }
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  if (req.mode === "navigate" && TILL_PAGES.includes(url.pathname)) {
    event.respondWith(tillPage(req, url.pathname));
  } else if (url.pathname.startsWith("/_next/static/") || url.pathname.startsWith("/icons/") || url.pathname === "/manifest.webmanifest") {
    event.respondWith(cacheFirst(req, STATIC));
  } else if (url.pathname.startsWith("/_next/image")) {
    event.respondWith(staleWhileRevalidate(event, req, IMAGES));
  }
});

async function tillPage(req, path) {
  const cache = await caches.open(SHELL);
  try {
    const res = await withTimeout(fetch(req), 4000);
    // Only a real page is kept (not the login redirect of a signed-out visit).
    if (res.ok && !res.redirected && res.type === "basic") await cache.put(path, res.clone());
    return res;
  } catch {
    const cached = (await cache.match(path)) || (await cache.match("/sell"));
    return cached || new Response(OFFLINE_HTML, { status: 503, headers: { "Content-Type": "text/html; charset=utf-8" } });
  }
}

async function cacheFirst(req, name) {
  const cache = await caches.open(name);
  const hit = await cache.match(req);
  if (hit) return hit;
  const res = await fetch(req);
  if (res.ok) {
    await cache.put(req, res.clone());
    void trim(name, MAX_STATIC);
  }
  return res;
}

async function staleWhileRevalidate(event, req, name) {
  const cache = await caches.open(name);
  const hit = await cache.match(req);
  const update = fetch(req)
    .then(async (res) => {
      if (res.ok) {
        await cache.put(req, res.clone());
        await trim(name, MAX_IMAGES);
      }
      return res;
    })
    .catch(() => hit);
  if (hit) {
    event.waitUntil(update);
    return hit;
  }
  return (await update) || Response.error();
}

async function trim(name, max) {
  const cache = await caches.open(name);
  const keys = await cache.keys();
  for (let i = 0; i < keys.length - max; i++) await cache.delete(keys[i]);
}

function withTimeout(promise, ms) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("timeout")), ms);
    promise.then(
      (v) => (clearTimeout(timer), resolve(v)),
      (e) => (clearTimeout(timer), reject(e)),
    );
  });
}

const OFFLINE_HTML = `<!doctype html><html lang="ar" dir="rtl"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Offline</title><body style="font-family:system-ui;padding:2rem;max-width:32rem;margin:auto">
<h1>لا يوجد اتصال بالإنترنت</h1><p>افتح الكاشير مرة واحدة وأنت متصل ليعمل بعدها بدون إنترنت.</p>
<p dir="ltr">No internet. Open the till once while online so it works offline afterwards.</p></body></html>`;
