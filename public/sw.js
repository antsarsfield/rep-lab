// Service worker: lets phones offer "Install app" and shows reminder notifications.
// Always uses the network (the app keeps its own offline copy of your diary), so updates show straight away.
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (e) => e.waitUntil(self.clients.claim()));
self.addEventListener("fetch", () => {});

self.addEventListener("push", (e) => {
  let m = {};
  try { m = e.data ? e.data.json() : {}; } catch { m = { body: e.data && e.data.text() }; }
  e.waitUntil(self.registration.showNotification(m.title || "Rep Lab", {
    body: m.body || "",
    icon: "/icons/icon-192.png",
    badge: "/icons/icon-192.png",
    tag: m.tag || "rl",
    data: { url: m.url || "/" },
  }));
});

self.addEventListener("notificationclick", (e) => {
  e.notification.close();
  const url = new URL((e.notification.data && e.notification.data.url) || "/", self.location.origin).href;
  e.waitUntil((async () => {
    const all = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    for (const c of all) { if ("focus" in c) { await c.focus(); if ("navigate" in c) await c.navigate(url).catch(() => {}); return; } }
    if (self.clients.openWindow) await self.clients.openWindow(url);
  })());
});
