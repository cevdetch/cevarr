import { afterEach, describe, expect, test } from "bun:test";
import { channelEvents, fieldKey } from "../../src/core/notifications/settings";
import { bootLibraryApp, flashOf } from "../fixtures/library-app";
import type { LibraryApp } from "../fixtures/library-app";
import { sendTo, startReceiver } from "../fixtures/notifications";
import type { Receiver } from "../fixtures/notifications";

const PAGE = "/settings?section=notifications";
const apps: LibraryApp[] = [];
const receivers: Receiver[] = [];

afterEach(async () => {
  for (const app of apps.splice(0)) {
    app.close();
  }
  await Promise.all(receivers.splice(0).map(async (receiver) => receiver.stop()));
});

async function boot(): Promise<{ readonly app: LibraryApp; readonly receiver: Receiver }> {
  const app = await bootLibraryApp();
  const receiver = startReceiver();
  apps.push(app);
  receivers.push(receiver);
  return { app, receiver };
}

async function send(
  app: LibraryApp,
  action: string,
  form: readonly (readonly [string, string])[] = [],
): Promise<string> {
  const response = await app.post(`/settings/notifications/${action}`, form);
  expect(response.headers.get("location")).toBe(PAGE);
  return flashOf(response);
}

const TICKED = [
  ["event-import", "on"],
  ["event-health", "on"],
] as const;

describe("Settings, Notifications", () => {
  test("has every channel off at first", async () => {
    const { app } = await boot();
    const { html } = await app.get(PAGE);

    for (const name of ["ntfy", "Discord", "Webhook"]) {
      expect(html).toContain(`Set up ${name}`);
    }
    expect(html).not.toContain("Send a test");
  });

  test("saves a channel, masks its token and keeps it when left blank", async () => {
    const { app, receiver } = await boot();
    const place = [
      ["server", `${receiver.url}/`],
      ["topic", "cevarr"],
    ] as const;
    expect(await send(app, "ntfy", [...place, ["token", "tk_long_1234"], ...TICKED])).toContain("Saved.");
    expect(channelEvents(app.settings, "ntfy")).toEqual(["import", "health"]);
    const { html } = await app.get(PAGE);
    expect(html).toContain("********1234");
    expect(html).not.toContain("tk_long");

    await send(app, "ntfy", [...place, ["token", ""], ...TICKED]);
    expect(await send(app, "ntfy/test")).toContain("Test message sent to ntfy.");
    expect(receiver.received).toEqual([
      {
        path: "/",
        authorization: "Bearer tk_long_1234",
        body: {
          topic: "cevarr",
          title: "Test message",
          message: "Notifications from Cevarr arrive here.",
          tags: ["white_check_mark"],
        },
      },
    ]);
  });

  test("stores nothing of a form with a wrong field", async () => {
    const { app, receiver } = await boot();
    const message = await send(app, "ntfy", [
      ["server", receiver.url],
      ["topic", "no spaces please"],
    ]);

    expect(message).toContain("ntfy cannot use what is in the field Topic.");
    expect(app.settings.get(fieldKey("ntfy", "server"))).toBe("");
  });

  test("says what is still needed, and when nothing is ticked", async () => {
    const { app, receiver } = await boot();
    expect(await send(app, "ntfy", [["server", receiver.url], ...TICKED])).toContain(
      "ntfy sends you nothing until these are filled in: Topic.",
    );
    expect(await send(app, "webhook", [["url", receiver.url]])).toContain("nothing is ticked");
  });

  test("shows why the last message was not sent", async () => {
    const { app, receiver } = await boot();
    sendTo(app.settings, receiver.url);
    receiver.answers.push(new Response("", { status: 410 }));
    expect(await send(app, "webhook/test")).toContain("Not sent. Webhook: it answered with HTTP 410.");
    const failing = await app.get(PAGE);
    expect(failing.html).toContain("Last message not sent.");

    await send(app, "webhook/test");
    const working = await app.get(PAGE);
    expect(working.html).not.toContain("Last message not sent.");
  });

  test("removes all that is saved of a channel", async () => {
    const { app, receiver } = await boot();
    sendTo(app.settings, receiver.url);
    expect(await send(app, "webhook/remove")).toContain("Webhook is off");
    expect(app.settings.getSecret(fieldKey("webhook", "url")) ?? "").toBe("");
    expect(await send(app, "webhook/test")).toContain("Webhook is not set up.");
    expect(receiver.received).toEqual([]);
  });

  test("knows no other channel", async () => {
    const { app } = await boot();
    expect(await send(app, "pigeon", [["url", "x"]])).toContain("There is no such channel.");
  });
});
