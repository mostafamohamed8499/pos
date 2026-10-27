// Minimal service worker so the app is installable as a PWA.
// No fetch handling or caching yet: offline-first (IndexedDB + sync) is Phase 4.
self.addEventListener("install", () => {
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(self.clients.claim());
});
