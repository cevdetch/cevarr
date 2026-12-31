/* Service worker for Web Push notifications only: no fetch handler, no caching, no offline mode. */
(function serviceWorker() {
  const DEFAULT_URL = "/requests";

  function safeUrl(value) {
    if (typeof value !== "string" || !value.startsWith("/")) {
      return DEFAULT_URL;
    }
    try {
      const { origin } = globalThis.location;
      const parsed = new URL(value, origin);
      if (parsed.origin !== origin || !parsed.pathname.startsWith("/") || parsed.pathname.startsWith("//")) {
        return DEFAULT_URL;
      }
      return `${parsed.pathname}${parsed.search}${parsed.hash}`;
    } catch {
      return DEFAULT_URL;
    }
  }

  function sameOrigin(winUrl) {
    try {
      return new URL(winUrl).origin === globalThis.location.origin;
    } catch {
      return false;
    }
  }

  function readPayload(data) {
    if (!data) {
      return { title: "Cevarr", body: "You have a new notification.", url: DEFAULT_URL };
    }
    try {
      const parsed = data.json();
      const title = typeof parsed?.title === "string" && parsed.title !== "" ? parsed.title : "Cevarr";
      const body = typeof parsed?.body === "string" ? parsed.body : "";
      return { title, body, url: safeUrl(parsed?.url) };
    } catch {
      return { title: "Cevarr", body: "You have a new notification.", url: DEFAULT_URL };
    }
  }

  async function openTarget(target) {
    const absolute = new URL(target, globalThis.location.origin).href;
    const windows = await globalThis.clients.matchAll({ type: "window", includeUncontrolled: true });
    const existing = windows.find((win) => sameOrigin(win.url));
    if (existing) {
      try {
        const navigated = "navigate" in existing ? await existing.navigate(absolute) : existing;
        return await (navigated || existing).focus();
      } catch {
        /* fall back to openWindow when an uncontrolled or restricted tab rejects navigate/focus */
      }
    }
    return globalThis.clients.openWindow(absolute);
  }

  globalThis.addEventListener("push", (event) => {
    const payload = readPayload(event.data);
    event.waitUntil(
      globalThis.registration.showNotification(payload.title, {
        body: payload.body,
        icon: "/img/icon-192.png",
        badge: "/img/icon-192.png",
        data: { url: payload.url },
      }),
    );
  });

  globalThis.addEventListener("notificationclick", (event) => {
    event.notification.close();
    event.waitUntil(openTarget(safeUrl(event.notification.data?.url)));
  });
})();
