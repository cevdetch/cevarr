import { afterEach, describe, expect, test } from "bun:test";
import path from "node:path";
import vm from "node:vm";
import { createAuthService } from "../../src/core/auth/auth";
import { addMember, listMembers, setMemberEnabled } from "../../src/core/auth/members";
import { fieldKey } from "../../src/core/notifications/settings";
import { fromBase64Url, toBase64Url, toBytes } from "../../src/core/web-push/base64";
import { WEB_PUSH_PRIVATE_KEY, WEB_PUSH_PUBLIC_KEY } from "../../src/core/web-push/keys";
import { createWebPushDeviceRepository } from "../../src/core/web-push/repository";
import { MAX_DEVICES_PER_USER } from "../../src/core/web-push/service";
import { bootLibraryApp, flashOf } from "../fixtures/library-app";
import type { LibraryApp, Page } from "../fixtures/library-app";
import { startReceiver } from "../fixtures/notifications";
import type { Receiver } from "../fixtures/notifications";
import { setNumber, tmdb } from "../fixtures/requests";
import { decryptJsonPush } from "../fixtures/web-push";

const PUBLIC_DIR = path.join(import.meta.dir, "../../public");
const PUBLIC_DNS = async (): Promise<readonly string[]> => ["93.184.216.34"];

const apps: LibraryApp[] = [];
const receivers: Receiver[] = [];

afterEach(async () => {
  for (const app of apps.splice(0)) {
    app.close();
  }
  await Promise.all(receivers.splice(0).map(async (receiver) => receiver.stop()));
});

interface TestSubscription {
  readonly endpoint: string;
  readonly p256dh: string;
  readonly auth: string;
  readonly privateKey: string;
}

interface CapturedPush {
  readonly url: string;
  readonly body: Uint8Array<ArrayBuffer>;
  readonly headers: Headers;
}

interface TestMember {
  readonly id: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly read: (route: string) => Promise<Page>;
  readonly post: (
    route: string,
    form: readonly (readonly [string, string])[],
    extraHeaders?: Readonly<Record<string, string>>,
  ) => Promise<Response>;
}

interface Setup {
  readonly app: LibraryApp;
  readonly sam: TestMember;
  readonly kim: TestMember;
  readonly captured: CapturedPush[];
  readonly pushResponses: number[];
  readonly statusByUrl: Map<string, number>;
  readonly waitForPushes: (count: number) => Promise<CapturedPush[]>;
}

async function generateTestSubscription(endpoint: string): Promise<TestSubscription> {
  const pair = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
  const publicBytes = toBytes(await crypto.subtle.exportKey("raw", pair.publicKey));
  const jwk = await crypto.subtle.exportKey("jwk", pair.privateKey);
  const auth = new Uint8Array(16);
  crypto.getRandomValues(auth);
  return {
    endpoint,
    p256dh: toBase64Url(publicBytes),
    auth: toBase64Url(auth),
    privateKey: jwk.d ?? "",
  };
}

async function boot(): Promise<Setup> {
  const captured: CapturedPush[] = [];
  const pushResponses: number[] = [];
  const statusByUrl = new Map<string, number>();
  const fakeFetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    let url: string;
    if (typeof input === "string") {
      url = input;
    } else {
      url = input instanceof URL ? input.href : input.url;
    }
    const body = init?.body instanceof Uint8Array ? toBytes(init.body) : new Uint8Array(0);
    captured.push({ url, body, headers: new Headers(init?.headers) });
    return new Response(null, { status: statusByUrl.get(url) ?? pushResponses.shift() ?? 201 });
  };

  const app = await bootLibraryApp({
    metadata: tmdb(),
    publicDir: PUBLIC_DIR,
    webPush: { fetch: fakeFetch, resolveHost: PUBLIC_DNS },
  });
  apps.push(app);
  const auth = createAuthService();
  await auth.createAdmin(app.db, "admin", "correct-horse");
  await addMember(app.db, "kim", "first-secret");
  await addMember(app.db, "sam", "first-secret");
  const members = listMembers(app.db).map((member): TestMember => {
    const headers = { cookie: `cevarr_session=${auth.createSession(app.db, member.id).sessionId}` };
    const read = async (route: string): Promise<Page> => app.get(route, headers);
    return {
      id: member.id,
      headers,
      read,
      post: async (route, form, extraHeaders = {}) => app.post(route, form, { ...headers, ...extraHeaders }),
    };
  });
  const [kim, sam] = members;
  if (kim === undefined || sam === undefined) {
    throw new Error("missing members");
  }
  const waitForPushes = async (count: number): Promise<CapturedPush[]> => {
    const deadline = Date.now() + 2000;
    while (captured.length < count && Date.now() < deadline) {
      // eslint-disable-next-line eslint/no-await-in-loop -- polls in-memory fake push capture
      await Bun.sleep(10);
    }
    return captured;
  };
  return { app, sam, kim, captured, pushResponses, statusByUrl, waitForPushes };
}

async function enableWebPush(app: LibraryApp, subject = "mailto:admin@example.com"): Promise<Response> {
  return app.post("/settings/notifications/web-push", [
    ["enabled", "on"],
    ["subject", subject],
  ]);
}

describe("Web Push off means off", () => {
  test("hides card, script, VAPID keys, service worker, and member push routes while disabled", async () => {
    const { app, sam, captured } = await boot();

    const adminSettings = await app.get("/settings?section=notifications");
    expect(adminSettings.html).toContain("Browser notifications");
    expect(adminSettings.html).toContain(">off<");
    expect(adminSettings.html).not.toContain("webPush.privateKey");

    const accountResponse = await sam.read("/account");
    const accountHtml = accountResponse.html;
    expect(accountHtml).not.toContain("Notifications in this browser");
    expect(accountHtml).not.toContain("/js/web-push.js");
    expect(accountHtml).not.toContain("/account/push");
    expect(accountHtml).not.toContain("data-vapid-key");

    const memberSw = await sam.read("/sw.js");
    expect(memberSw.status).toBe(404);
    const adminSw = await app.get("/sw.js");
    expect(adminSw.status).toBe(404);
    const pushRes = await sam.post("/account/push", []);
    expect(pushRes.status).toBe(404);
    const removeRes = await sam.post("/account/push/remove", [["id", "1"]]);
    expect(removeRes.status).toBe(404);
    const testRes = await sam.post("/account/push/test", []);
    expect(testRes.status).toBe(404);

    await sam.post("/requests", [
      ["library", "movies"],
      ["providerId", "12"],
    ]);
    const itemId = app.addMovie("Alien Two");
    setNumber(app, itemId, "12");
    app.addFile(itemId, "12.mkv");
    app.publish("import.finished", { itemId, mediaFileIds: [], removedPaths: [], sourcePath: "", sources: [] });
    await Bun.sleep(40);
    expect(captured).toEqual([]);
  });
});

describe("admin settings and service worker", () => {
  test("validates subject, generates keys once, never leaks private key, and turns off cleanly", async () => {
    const { app, sam } = await boot();

    const bad = await enableWebPush(app, "http://insecure.example.com");
    expect(flashOf(bad)).toContain("Not saved.");
    const swOff = await sam.read("/sw.js");
    expect(swOff.status).toBe(404);

    const enabled = await enableWebPush(app, "mailto:admin@example.com");
    expect(flashOf(enabled)).toContain("Browser notifications are on.");
    const privateKey = app.settings.getSecret(WEB_PUSH_PRIVATE_KEY) ?? "";
    const publicKey = app.settings.get(WEB_PUSH_PUBLIC_KEY) ?? "";
    expect(privateKey).not.toBe("");
    expect(publicKey).not.toBe("");

    const settingsResponse = await app.get("/settings?section=notifications");
    const settingsHtml = settingsResponse.html;
    expect(settingsHtml).toContain(">on<");
    expect(settingsHtml).not.toContain(privateKey);
    expect(settingsHtml).not.toContain(publicKey);

    const swResponse = await sam.read("/sw.js");
    expect(swResponse.status).toBe(200);
    expect(swResponse.response.headers.get("content-type")).toBe("text/javascript; charset=utf-8");
    expect(swResponse.response.headers.get("cache-control")).toBe("no-store");
    const swText = swResponse.html;
    expect(swText).toContain('addEventListener("push"');
    expect(swText).toContain('addEventListener("notificationclick"');
    expect(swText).not.toContain('addEventListener("fetch"');
    expect(swText).not.toContain("caches.");
    expect(swText).toContain("new URL(winUrl).origin === globalThis.location.origin");
    expect(swText).toContain("parsed.origin !== origin");

    const accountRes = await sam.read("/account");
    const accountHtml = accountRes.html;
    expect(accountHtml).toContain("Notifications in this browser");
    expect(accountHtml).toContain("add Cevarr to the Home Screen first");
    expect(accountHtml).toContain(`data-vapid-key="${publicKey}"`);
    expect(accountHtml).toContain('<script src="/js/web-push.js" defer></script>');
    expect(accountHtml).not.toContain(privateKey);
    expect(accountHtml).toContain('data-device-hashes=""');
    const requestsRes = await sam.read("/requests");
    expect(requestsRes.html).not.toContain("/js/web-push.js");

    const turnedOff = await app.post("/settings/notifications/web-push/remove", []);
    expect(flashOf(turnedOff)).toContain("Browser notifications are off.");
    const swAfterOff = await sam.read("/sw.js");
    expect(swAfterOff.status).toBe(404);
    const offAccountRes = await sam.read("/account");
    const offAccountHtml = offAccountRes.html;
    expect(offAccountHtml).not.toContain("Notifications in this browser");
    expect(offAccountHtml).not.toContain(publicKey);
  });
});

describe("member subscriptions, IDOR defense, and test push", () => {
  test("validates SSRF and keys, enforces ownership, rate-limits test push, and decrypts sent payload", async () => {
    const { app, sam, kim, captured, waitForPushes } = await boot();
    await enableWebPush(app);
    const devices = createWebPushDeviceRepository(app.db);
    const sub = await generateTestSubscription("https://push.example.net/sam-secret-endpoint");
    const privateKey = app.settings.getSecret(WEB_PUSH_PRIVATE_KEY) ?? "";

    // Unsafe endpoint and bad key are refused.
    const unsafe = await sam.post(
      "/account/push",
      [
        ["endpoint", "https://localhost./push"],
        ["p256dh", sub.p256dh],
        ["auth", sub.auth],
      ],
      { accept: "application/json" },
    );
    expect(unsafe.status).toBe(400);
    expect(await unsafe.json()).toMatchObject({ ok: false });

    const badKey = await sam.post(
      "/account/push",
      [
        ["endpoint", sub.endpoint],
        ["p256dh", "not-a-key"],
        ["auth", sub.auth],
      ],
      { accept: "application/json" },
    );
    expect(badKey.status).toBe(400);
    expect(devices.listDevicesForUser(sam.id)).toEqual([]);

    // Admin cannot save a member device.
    await app.post("/account/push", [
      ["endpoint", sub.endpoint],
      ["p256dh", sub.p256dh],
      ["auth", sub.auth],
      ["label", "Admin"],
    ]);
    expect(app.db.query("SELECT id FROM web_push_devices").all()).toEqual([]);

    // Sam subscribes via JSON (matching public/js/web-push.js); label HTML is escaped.
    const subscribed = await sam.post(
      "/account/push",
      [
        ["endpoint", sub.endpoint],
        ["p256dh", sub.p256dh],
        ["auth", sub.auth],
        ["label", "<script>alert(1)</script>"],
      ],
      { accept: "application/json" },
    );
    expect(subscribed.status).toBe(200);
    const [saved] = devices.listDevicesForUser(sam.id);
    expect(saved).toBeDefined();
    const accountRes = await sam.read("/account");
    const accountHtml = accountRes.html;
    expect(accountHtml).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(accountHtml).not.toContain("<script>alert(1)</script>");
    expect(accountHtml).not.toContain(sub.endpoint);
    expect(accountHtml).not.toContain(privateKey);
    const expectedHash = new Bun.CryptoHasher("sha256").update(sub.endpoint).digest("hex");
    expect(accountHtml).toContain(`data-device-hashes="${expectedHash}"`);
    expect(accountHtml).not.toContain(sub.endpoint);

    // Kim cannot remove Sam's device by id or endpoint (IDOR defense).
    const kimById = await kim.post("/account/push/remove", [["id", String(saved?.id)]], {
      accept: "application/json",
    });
    expect(kimById.status).toBe(404);
    const kimByEndpoint = await kim.post("/account/push/remove", [["endpoint", sub.endpoint]], {
      accept: "application/json",
    });
    expect(kimByEndpoint.status).toBe(404);
    expect(devices.listDevicesForUser(sam.id)).toHaveLength(1);

    // Test push succeeds, encrypts end-to-end, marks lastUsedAt, and rate-limits repeats.
    const testFirst = await sam.post("/account/push/test", []);
    expect(flashOf(testFirst)).toContain("Test notification sent.");
    await waitForPushes(1);
    const [firstPush] = captured;
    expect(firstPush?.headers.get("content-encoding")).toBe("aes128gcm");
    expect(await decryptJsonPush(firstPush?.body ?? new Uint8Array(0), sub)).toEqual({
      title: "Test message",
      body: "Browser notifications from Cevarr arrive here.",
      url: "/requests",
    });
    expect(devices.findDeviceById(saved?.id ?? 0)?.lastUsedAt).not.toBeNull();

    const testSecond = await sam.post("/account/push/test", []);
    expect(flashOf(testSecond)).toContain("Wait half a minute");
    expect(captured).toHaveLength(1);

    // Sam removes own device via no-JS form.
    const removed = await sam.post("/account/push/remove", [["id", String(saved?.id)]]);
    expect(flashOf(removed)).toContain("Device removed.");
    expect(devices.listDevicesForUser(sam.id)).toEqual([]);
  });

  test("rejects oversized endpoints and caps saved devices per member while allowing re-subscribe", async () => {
    const { app, sam } = await boot();
    await enableWebPush(app);
    const devices = createWebPushDeviceRepository(app.db);
    const sub = await generateTestSubscription("https://push.example.net/base");

    const tooLong = await sam.post(
      "/account/push",
      [
        ["endpoint", `https://push.example.net/${"a".repeat(2050)}`],
        ["p256dh", sub.p256dh],
        ["auth", sub.auth],
      ],
      { accept: "application/json" },
    );
    expect(tooLong.status).toBe(400);
    expect(await tooLong.json()).toMatchObject({ ok: false, error: "The push service address is too long." });

    const statuses = await Promise.all(
      Array.from({ length: MAX_DEVICES_PER_USER }, async (_, index) => {
        const response = await sam.post(
          "/account/push",
          [
            ["endpoint", `https://push.example.net/d-${String(index)}`],
            ["p256dh", sub.p256dh],
            ["auth", sub.auth],
          ],
          { accept: "application/json" },
        );
        return response.status;
      }),
    );
    expect(statuses.every((status) => status === 200)).toBe(true);
    expect(devices.listDevicesForUser(sam.id)).toHaveLength(MAX_DEVICES_PER_USER);

    const overflow = await sam.post(
      "/account/push",
      [
        ["endpoint", "https://push.example.net/d-overflow"],
        ["p256dh", sub.p256dh],
        ["auth", sub.auth],
      ],
      { accept: "application/json" },
    );
    expect(overflow.status).toBe(400);
    expect(await overflow.json()).toMatchObject({ ok: false });
    expect(devices.listDevicesForUser(sam.id)).toHaveLength(MAX_DEVICES_PER_USER);

    // Updating an already-saved endpoint for the same user still succeeds at the cap.
    const refresh = await sam.post(
      "/account/push",
      [
        ["endpoint", "https://push.example.net/d-0"],
        ["p256dh", sub.p256dh],
        ["auth", sub.auth],
        ["label", "Refreshed"],
      ],
      { accept: "application/json" },
    );
    expect(refresh.status).toBe(200);
    expect(devices.findDeviceByEndpoint("https://push.example.net/d-0")?.label).toBe("Refreshed");
  });

  test("browser script re-enables button on dismissed/denied permission, checks saved hashes/VAPID key, and cleans up failed subscribes", async () => {
    const clientJs = await Bun.file(path.join(PUBLIC_DIR, "js/web-push.js")).text();
    const swJs = await Bun.file(path.join(PUBLIC_DIR, "sw.js")).text();
    const vapidBytes = new Uint8Array(65).fill(7);
    vapidBytes[0] = 0x04;
    const vapidKey = toBase64Url(vapidBytes);
    const otherVapidBytes = new Uint8Array(65).fill(9);
    otherVapidBytes[0] = 0x04;

    const runClient = async (opts: {
      readonly permission: string;
      readonly requestResult?: string;
      readonly deviceHashes: string;
      readonly existingSub: {
        readonly endpoint: string;
        readonly keyBytes: Uint8Array;
        readonly unsubscribed: { count: number };
      } | null;
      readonly fetchResponse?: { readonly ok: boolean; readonly status: number; readonly json: unknown };
    }): Promise<{
      readonly toggle: { hidden: boolean; disabled: boolean; textContent: string; className: string };
      readonly status: { textContent: string; hidden: boolean };
      readonly click: () => Promise<void>;
      readonly createdUnsubscribed: { count: number };
      readonly reloaded: { count: number };
    }> => {
      let clickHandler: (() => void) | null = null;
      const toggle = {
        hidden: true,
        disabled: false,
        textContent: "",
        className: "",
        addEventListener: (_ev: string, fn: () => void): void => {
          clickHandler = fn;
        },
      };
      const status = { textContent: "", hidden: true };
      const form = {
        dataset: {
          vapidKey,
          deviceHashes: opts.deviceHashes,
          swUrl: "/sw.js",
          unsubscribeUrl: "/account/push/remove",
        },
        getAttribute: (): string => "/account/push",
        querySelector: (): { value: string } => ({ value: "tok" }),
      };
      const createdUnsubscribed = { count: 0 };
      const reloaded = { count: 0 };
      interface MockSub {
        readonly endpoint: string;
        readonly options: { readonly applicationServerKey: ArrayBufferLike };
        readonly toJSON: () => {
          readonly endpoint: string;
          readonly keys: { readonly p256dh: string; readonly auth: string };
        };
        readonly unsubscribe: () => Promise<boolean>;
      }
      let activeSub: MockSub | null =
        opts.existingSub === null
          ? null
          : {
              endpoint: opts.existingSub.endpoint,
              options: { applicationServerKey: opts.existingSub.keyBytes.buffer },
              toJSON: (): {
                readonly endpoint: string;
                readonly keys: { readonly p256dh: string; readonly auth: string };
              } => ({
                endpoint: opts.existingSub?.endpoint ?? "",
                keys: { p256dh: "p", auth: "a" },
              }),
              unsubscribe: async (): Promise<boolean> => {
                await Promise.resolve();
                if (opts.existingSub !== null) {
                  opts.existingSub.unsubscribed.count += 1;
                }
                activeSub = null;
                return true;
              },
            };
      const registration = {
        pushManager: {
          getSubscription: async (): Promise<MockSub | null> => {
            await Promise.resolve();
            return activeSub;
          },
          subscribe: async (subOpts: { applicationServerKey: Uint8Array }): Promise<MockSub> => {
            await Promise.resolve();
            activeSub = {
              endpoint: "https://push.example.net/new",
              options: { applicationServerKey: subOpts.applicationServerKey.buffer },
              toJSON: (): {
                readonly endpoint: string;
                readonly keys: { readonly p256dh: string; readonly auth: string };
              } => ({
                endpoint: "https://push.example.net/new",
                keys: { p256dh: "p", auth: "a" },
              }),
              unsubscribe: async (): Promise<boolean> => {
                await Promise.resolve();
                createdUnsubscribed.count += 1;
                activeSub = null;
                return true;
              },
            };
            return activeSub;
          },
        },
      };
      const sandbox = {
        isSecureContext: true,
        atob: globalThis.atob,
        Uint8Array,
        TextEncoder,
        URLSearchParams,
        crypto: globalThis.crypto,
        location: {
          reload: (): void => {
            reloaded.count += 1;
          },
        },
        PushManager: {},
        Notification: {
          permission: opts.permission,
          requestPermission: async (): Promise<string> => {
            await Promise.resolve();
            return opts.requestResult ?? opts.permission;
          },
        },
        navigator: {
          userAgent: "Chrome/120 Linux",
          serviceWorker: {
            getRegistration: async (): Promise<typeof registration> => {
              await Promise.resolve();
              return registration;
            },
            register: async (): Promise<typeof registration> => {
              await Promise.resolve();
              return registration;
            },
            ready: Promise.resolve(registration),
          },
        },
        document: {
          querySelector: (selector: string): unknown => {
            if (selector === "#web-push-form") return form;
            if (selector === "#web-push-toggle") return toggle;
            if (selector === "#web-push-status") return status;
            return null;
          },
        },
        fetch: async (): Promise<{
          readonly ok: boolean;
          readonly status: number;
          readonly json: () => Promise<unknown>;
        }> => {
          await Promise.resolve();
          const res = opts.fetchResponse ?? { ok: true, status: 200, json: { ok: true } };
          return {
            ok: res.ok,
            status: res.status,
            json: async (): Promise<unknown> => {
              await Promise.resolve();
              return res.json;
            },
          };
        },
      };
      Object.assign(sandbox, { globalThis: sandbox });
      vm.runInNewContext(clientJs, sandbox);
      await Bun.sleep(15);
      return {
        toggle,
        status,
        createdUnsubscribed,
        reloaded,
        click: async (): Promise<void> => {
          clickHandler?.();
          await Bun.sleep(20);
        },
      };
    };

    // Dismissing permission prompt must re-enable toggle button.
    const dismissed = await runClient({
      permission: "default",
      requestResult: "default",
      deviceHashes: "",
      existingSub: null,
    });
    expect(dismissed.toggle.textContent).toBe("Enable in this browser");
    await dismissed.click();
    expect(dismissed.toggle.disabled).toBe(false);
    expect(dismissed.status.textContent).toContain("not allowed");

    // Denied permission must also re-enable toggle button.
    const denied = await runClient({ permission: "denied", deviceHashes: "", existingSub: null });
    await denied.click();
    expect(denied.toggle.disabled).toBe(false);
    expect(denied.status.textContent).toContain("blocked");

    // Unsaved browser subscription (e.g. removed in table or other member on shared browser) shows Enable, not Disable.
    const sharedUnsub = { count: 0 };
    const shared = await runClient({
      permission: "granted",
      deviceHashes: "",
      existingSub: {
        endpoint: "https://push.example.net/other-member",
        keyBytes: vapidBytes,
        unsubscribed: sharedUnsub,
      },
    });
    expect(shared.toggle.textContent).toBe("Enable in this browser");

    // Stale VAPID key subscription shows Enable, gets replaced on enable, and unsubscribes newly created sub on postForm failure.
    const staleUnsub = { count: 0 };
    const stale = await runClient({
      permission: "granted",
      deviceHashes: new Bun.CryptoHasher("sha256").update("https://push.example.net/stale").digest("hex"),
      existingSub: { endpoint: "https://push.example.net/stale", keyBytes: otherVapidBytes, unsubscribed: staleUnsub },
      fetchResponse: { ok: false, status: 500, json: { ok: false, error: "Server busy" } },
    });
    expect(stale.toggle.textContent).toBe("Enable in this browser");
    await stale.click();
    expect(staleUnsub.count).toBe(1);
    expect(stale.createdUnsubscribed.count).toBe(1);
    expect(stale.toggle.disabled).toBe(false);
    expect(stale.status.textContent).toBe("Server busy");

    // Saved matching subscription shows Disable and unsubscribes cleanly even on HTTP 404.
    const matchedUnsub = { count: 0 };
    const matched = await runClient({
      permission: "granted",
      deviceHashes: new Bun.CryptoHasher("sha256").update("https://push.example.net/mine").digest("hex"),
      existingSub: { endpoint: "https://push.example.net/mine", keyBytes: vapidBytes, unsubscribed: matchedUnsub },
      fetchResponse: { ok: false, status: 404, json: { ok: false } },
    });
    expect(matched.toggle.textContent).toBe("Disable in this browser");
    await matched.click();
    expect(matchedUnsub.count).toBe(1);
    expect(matched.reloaded.count).toBe(1);

    // Service worker blocks tab/newline open-redirect URLs and keeps same-origin paths.
    const opened: string[] = [];
    const listeners = new Map<string, (event: unknown) => void>();
    const swSandbox = {
      URL,
      location: { origin: "https://cevarr.example" },
      clients: {
        matchAll: async (): Promise<readonly unknown[]> => {
          await Promise.resolve();
          return [];
        },
        openWindow: async (url: string): Promise<void> => {
          await Promise.resolve();
          opened.push(url);
        },
      },
      registration: {
        showNotification: async (): Promise<void> => {
          await Promise.resolve();
        },
      },
      addEventListener: (name: string, fn: (event: unknown) => void): void => {
        listeners.set(name, fn);
      },
    };
    Object.assign(swSandbox, { globalThis: swSandbox });
    vm.runInNewContext(swJs, swSandbox);
    const onClick = listeners.get("notificationclick");
    for (const candidate of [
      "/\t/evil.example",
      "/\n/evil.example",
      "/\r/evil.example",
      String.raw`/\evil.example`,
      "/requests?tab=2",
    ]) {
      let pending: Promise<unknown> = Promise.resolve();
      onClick?.({
        notification: { close: (): void => undefined, data: { url: candidate } },
        waitUntil: (promise: Promise<unknown>): void => {
          pending = promise;
        },
      });
      // eslint-disable-next-line eslint/no-await-in-loop -- sequential event assertions
      await pending;
    }
    expect(opened).toEqual([
      "https://cevarr.example/requests",
      "https://cevarr.example/requests",
      "https://cevarr.example/requests",
      "https://cevarr.example/requests",
      "https://cevarr.example/requests?tab=2",
    ]);

    // Uncontrolled tab whose navigate() rejects with TypeError falls back to openWindow().
    const fallbackOpened: string[] = [];
    let focusedNavigated = 0;
    const swFallbackListeners = new Map<string, (event: unknown) => void>();
    let matchedWindows: readonly unknown[] = [
      {
        url: "https://cevarr.example/account",
        navigate: async (): Promise<unknown> => {
          await Promise.resolve();
          throw new TypeError("Cannot navigate uncontrolled client");
        },
        focus: async (): Promise<void> => {
          await Promise.resolve();
        },
      },
    ];
    const swFallbackSandbox = {
      URL,
      location: { origin: "https://cevarr.example" },
      clients: {
        matchAll: async (): Promise<readonly unknown[]> => {
          await Promise.resolve();
          return matchedWindows;
        },
        openWindow: async (url: string): Promise<void> => {
          await Promise.resolve();
          fallbackOpened.push(url);
        },
      },
      registration: {
        showNotification: async (): Promise<void> => {
          await Promise.resolve();
        },
      },
      addEventListener: (name: string, fn: (event: unknown) => void): void => {
        swFallbackListeners.set(name, fn);
      },
    };
    Object.assign(swFallbackSandbox, { globalThis: swFallbackSandbox });
    vm.runInNewContext(swJs, swFallbackSandbox);
    const onFallbackClick = swFallbackListeners.get("notificationclick");
    let waitFallback: Promise<unknown> = Promise.resolve();
    onFallbackClick?.({
      notification: { close: (): void => undefined, data: { url: "/requests" } },
      waitUntil: (promise: Promise<unknown>): void => {
        waitFallback = promise;
      },
    });
    await waitFallback;
    expect(fallbackOpened).toEqual(["https://cevarr.example/requests"]);

    // Controlled tab that navigates returns the navigated window and focuses it without opening a new tab.
    matchedWindows = [
      {
        url: "https://cevarr.example/account",
        navigate: async (): Promise<unknown> => {
          await Promise.resolve();
          return {
            focus: async (): Promise<void> => {
              await Promise.resolve();
              focusedNavigated += 1;
            },
          };
        },
        focus: async (): Promise<void> => {
          await Promise.resolve();
        },
      },
    ];
    let waitFocused: Promise<unknown> = Promise.resolve();
    onFallbackClick?.({
      notification: { close: (): void => undefined, data: { url: "/requests" } },
      waitUntil: (promise: Promise<unknown>): void => {
        waitFocused = promise;
      },
    });
    await waitFocused;
    expect(focusedNavigated).toBe(1);
    expect(fallbackOpened).toEqual(["https://cevarr.example/requests"]);
    expect(fromBase64Url(vapidKey).byteLength).toBe(65);
  });
});

describe("member delivery for ready and refused requests", () => {
  test("delivers ready and refused notifications, prunes gone 404/410 devices, and skips disabled members", async () => {
    const { app, sam, kim, captured, pushResponses, waitForPushes } = await boot();
    const receiver = startReceiver();
    receivers.push(receiver);
    app.settings.set(fieldKey("ntfy", "server"), receiver.url);
    await enableWebPush(app);

    const samSub = await generateTestSubscription("https://push.example.net/sam-device");
    const kimSub = await generateTestSubscription("https://push.example.net/kim-device");
    await sam.post("/account/notifications", [["topic", "sam-ntfy"]]);
    await sam.post("/account/push", [
      ["endpoint", samSub.endpoint],
      ["p256dh", samSub.p256dh],
      ["auth", samSub.auth],
      ["label", "Sam phone"],
    ]);
    await kim.post("/account/push", [
      ["endpoint", kimSub.endpoint],
      ["p256dh", kimSub.p256dh],
      ["auth", kimSub.auth],
      ["label", "Kim phone"],
    ]);

    // Ready notification goes only to Sam.
    await sam.post("/requests", [
      ["library", "movies"],
      ["providerId", "12"],
    ]);
    const itemId = app.addMovie("Alien Two");
    setNumber(app, itemId, "12");
    app.addFile(itemId, "12.mkv");
    app.publish("import.finished", { itemId, mediaFileIds: [], removedPaths: [], sourcePath: "", sources: [] });
    await waitForPushes(1);
    expect(captured).toHaveLength(1);
    expect(captured[0]?.url).toBe(samSub.endpoint);
    expect(await decryptJsonPush(captured[0]?.body ?? new Uint8Array(0), samSub)).toEqual({
      title: "Alien Two (1979) is ready",
      body: "You asked for it.",
      url: "/requests",
    });

    // Refused request notifies Sam on both Web Push and ntfy with reason.
    await sam.post("/requests", [
      ["library", "movies"],
      ["providerId", "13"],
    ]);
    const requestRow = app.db
      .query<{ id: number }, [string]>("SELECT id FROM requests WHERE provider_id = ?")
      .get("13");
    const refuseResponse = await app.post(`/requests/${String(requestRow?.id)}/refuse`, [
      ["reason", "Already on Blu-ray"],
    ]);
    expect(flashOf(refuseResponse)).toContain("is refused");
    await waitForPushes(2);
    expect(captured[1]?.url).toBe(samSub.endpoint);
    expect(await decryptJsonPush(captured[1]?.body ?? new Uint8Array(0), samSub)).toEqual({
      title: "Alien Three (1979) was refused",
      body: "Already on Blu-ray",
      url: "/requests",
    });
    await receiver.arrived(2);
    expect(receiver.received.map(({ body }) => body)).toContainEqual({
      topic: "sam-ntfy",
      title: "Alien Three (1979) was refused",
      message: "Already on Blu-ray",
      tags: ["raising_hand"],
    });

    // HTTP 410 prunes expired device automatically and reports cleanly on test push.
    pushResponses.push(410);
    const goneTest = await sam.post("/account/push/test", []);
    expect(flashOf(goneTest)).toContain("That browser is no longer registered and was removed.");
    expect(createWebPushDeviceRepository(app.db).listDevicesForUser(sam.id)).toEqual([]);

    // Disabled member who already has a pending request receives nothing when it arrives.
    const kimReq = await kim.post("/requests", [
      ["library", "movies"],
      ["providerId", "11"],
    ]);
    expect(kimReq.status).toBe(303);
    expect(
      app.db.query<{ id: number }, [string]>("SELECT id FROM requests WHERE provider_id = ?").get("11"),
    ).not.toBeNull();
    setMemberEnabled(app.db, kim.id, false);
    const kimItem = app.addMovie("Alien");
    setNumber(app, kimItem, "11");
    app.addFile(kimItem, "11.mkv");
    app.publish("import.finished", {
      itemId: kimItem,
      mediaFileIds: [],
      removedPaths: [],
      sourcePath: "",
      sources: [],
    });
    await Bun.sleep(40);
    expect(captured).toHaveLength(3);
  });

  test("prunes HTTP 404/410 expired devices during delivery while keeping healthy and transient-error devices", async () => {
    const { app, sam, captured, statusByUrl, waitForPushes } = await boot();
    await enableWebPush(app);
    const devices = createWebPushDeviceRepository(app.db);
    const healthy = await generateTestSubscription("https://push.example.net/healthy");
    const gone404 = await generateTestSubscription("https://push.example.net/gone-404");
    const transient500 = await generateTestSubscription("https://push.example.net/temp-500");

    for (const [sub, label] of [
      [healthy, "Healthy"],
      [gone404, "Expired"],
      [transient500, "TempError"],
    ] as const) {
      // eslint-disable-next-line eslint/no-await-in-loop -- preserve deterministic device order
      await sam.post("/account/push", [
        ["endpoint", sub.endpoint],
        ["p256dh", sub.p256dh],
        ["auth", sub.auth],
        ["label", label],
      ]);
    }

    await sam.post("/requests", [
      ["library", "movies"],
      ["providerId", "12"],
    ]);
    const itemId = app.addMovie("Alien Two");
    setNumber(app, itemId, "12");
    app.addFile(itemId, "12.mkv");
    statusByUrl.set(healthy.endpoint, 201);
    statusByUrl.set(gone404.endpoint, 404);
    statusByUrl.set(transient500.endpoint, 500);
    app.publish("import.finished", { itemId, mediaFileIds: [], removedPaths: [], sourcePath: "", sources: [] });
    await waitForPushes(3);
    const deadline = Date.now() + 1000;
    while (devices.listDevicesForUser(sam.id).length > 2 && Date.now() < deadline) {
      // eslint-disable-next-line eslint/no-await-in-loop -- wait for post-fetch deleteDevice
      await Bun.sleep(10);
    }
    expect(captured).toHaveLength(3);
    expect(devices.listDevicesForUser(sam.id).map((device) => device.endpoint)).toEqual([
      healthy.endpoint,
      transient500.endpoint,
    ]);

    // Test push with one success and one 410 reports both and prunes the gone one.
    statusByUrl.set(transient500.endpoint, 410);
    const mixedTest = await sam.post("/account/push/test", []);
    expect(flashOf(mixedTest)).toContain("Test sent to 1 browser. 1 expired browser was removed.");
    expect(devices.listDevicesForUser(sam.id).map((device) => device.endpoint)).toEqual([healthy.endpoint]);
  });
});
