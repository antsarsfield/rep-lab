// Minimal service worker so phones offer "Install app". Always uses the network
// (the app keeps its own offline copy of your diary), so updates show straight away.
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (e) => e.waitUntil(self.clients.claim()));
self.addEventListener("fetch", () => {});
