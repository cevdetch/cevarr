import { afterEach, describe, expect, test } from "bun:test";
import { createLogger, createSettingsService, runMigrations } from "../../src/core";
import { createNotifier } from "../../src/core/notifications/notifier";
import type { Notifier } from "../../src/core/notifications/notifier";
import { eventsKey, NOTIFICATION_SETTINGS } from "../../src/core/notifications/settings";
import type { Notification } from "../../src/core/notifications/types";
import { webhook } from "../../src/core/notifications/webhook";
import type { SettingsService } from "../../src/core/settings";
import { createTestDatabase } from "../fixtures/database";
import { collectingSink } from "../fixtures/logs";
import { loadCoreMigrations } from "../fixtures/migrations";
import { sendTo, startReceiver } from "../fixtures/notifications";
import type { Receiver } from "../fixtures/notifications";

const ends: (() => Promise<void> | void)[] = [];

afterEach(async () => {
  for (const end of ends.splice(0)) {
    // eslint-disable-next-line eslint/no-await-in-loop -- the notifier ends before its database
    await end();
  }
});

interface Setup {
  readonly settings: SettingsService;
  readonly receiver: Receiver;
  readonly notifier: Notifier;
  readonly logs: string[];
}

function setup(options: { readonly gatherMs?: number; readonly retryAfterMs?: readonly number[] } = {}): Setup {
  const database = createTestDatabase("cevarr-notifier-");
  runMigrations(database.db, loadCoreMigrations());
  const settings = createSettingsService(database.db, NOTIFICATION_SETTINGS);
  const receiver = startReceiver();
  const logs: string[] = [];
  const logger = createLogger({ level: "debug", sink: collectingSink(logs) });
  const notifier = createNotifier({ settings, logger, gatherMs: 0, retryAfterMs: [1, 1], ...options });
  ends.push(notifier.stop, receiver.stop, database.close);
  sendTo(settings, `${receiver.url}/my-key`);
  return { settings, receiver, notifier, logs };
}

function imported(title: string): Notification {
  return { event: "import", title, message: "1080p" };
}

/** Long enough for a message that should not come. */
async function settle(): Promise<void> {
  await Bun.sleep(60);
}

describe("a message", () => {
  test("goes to the channel that is set up", async () => {
    const { receiver, notifier } = setup();
    notifier.tell(imported("Film"));

    expect(await receiver.arrived(1)).toEqual([
      { path: "/my-key", authorization: null, body: { event: "import", title: "Film", message: "1080p" } },
    ]);
  });

  test("goes nowhere without an address", async () => {
    const { settings, receiver, notifier } = setup();
    sendTo(settings, "");
    expect(notifier.wants("import")).toBe(false);
    notifier.tell(imported("Film"));
    await settle();

    expect(receiver.received).toEqual([]);
  });

  test("goes nowhere when its kind is not ticked", async () => {
    const { settings, receiver, notifier } = setup();
    settings.set(eventsKey("webhook"), "failure,health");
    expect(notifier.wants("import")).toBe(false);
    expect(notifier.wants("health")).toBe(true);
    notifier.tell(imported("Film"));
    await settle();

    expect(receiver.received).toEqual([]);
  });

  test("is one with the others of its kind that come right after it", async () => {
    const { receiver, notifier } = setup({ gatherMs: 20 });
    for (let number = 1; number <= 12; number += 1) {
      notifier.tell(imported(`Film ${String(number)}`));
    }
    notifier.tell({ event: "health", title: "Cevarr has a problem", message: "Disk" });
    await receiver.arrived(2);
    await settle();

    const bodies = receiver.received.map(({ body }) => body);
    expect(bodies).toHaveLength(2);
    const listed = Array.from({ length: 10 }, (_, index) => `Film ${String(index + 1)}`);
    expect(bodies).toContainEqual({
      event: "import",
      title: "12 imports",
      message: [...listed, "and 2 more"].join("\n"),
    });
    expect(bodies).toContainEqual({ event: "health", title: "Cevarr has a problem", message: "Disk" });
  });

  test("is cut when it is too long without splitting an emoji", async () => {
    const { receiver, notifier } = setup();
    notifier.tell({ event: "failure", title: "t".repeat(500), message: "m".repeat(5000) });
    const [first] = await receiver.arrived(1);

    expect(first?.body).toEqual({
      event: "failure",
      title: `${"t".repeat(199)}…`,
      message: `${"m".repeat(1499)}…`,
    });

    receiver.received.length = 0;
    notifier.tell({
      event: "report",
      title: `${"t".repeat(198)}🎬extra`,
      message: `${"m".repeat(1498)}🎬extra`,
    });
    const [second] = await receiver.arrived(1);
    const body = second?.body as { readonly title: string; readonly message: string };
    expect(body.title.isWellFormed()).toBe(true);
    expect(body.title).toBe(`${"t".repeat(198)}…`);
    expect(body.message.isWellFormed()).toBe(true);
    expect(body.message).toBe(`${"m".repeat(1498)}…`);
  });
});

describe("a channel that does not take the message", () => {
  test("gets it again when the trouble can pass", async () => {
    const { receiver, notifier } = setup();
    receiver.answers.push(new Response("", { status: 503 }), new Response("", { status: 429 }));
    notifier.tell(imported("Film"));

    expect(await receiver.arrived(3)).toHaveLength(3);
    await settle();
    expect(notifier.errorOf("webhook")).toBeNull();
  });

  test("does not get it again after a refusal, until the next message", async () => {
    const { receiver, notifier, logs } = setup();
    receiver.answers.push(new Response("", { status: 404 }));
    notifier.tell(imported("Film"));
    await receiver.arrived(1);
    await settle();

    expect(receiver.received).toHaveLength(1);
    expect(notifier.errorOf("webhook")).toBe("Webhook: it answered with HTTP 404.");
    expect(logs.join("\n")).toContain("notification not sent");

    notifier.tell(imported("Other"));
    await receiver.arrived(2);
    await settle();
    expect(notifier.errorOf("webhook")).toBeNull();
  });

  test("is not followed to another address", async () => {
    const { receiver, notifier } = setup();
    const elsewhere = startReceiver();
    ends.push(elsewhere.stop);
    receiver.answers.push(new Response("", { status: 307, headers: { location: elsewhere.url } }));
    const delivery = await notifier.test(webhook);

    expect(delivery).toMatchObject({ ok: false, passing: false });
    expect(elsewhere.received).toEqual([]);
  });

  test("never has its address in the log or in the reason", async () => {
    const { receiver, notifier, logs } = setup();
    await receiver.stop();
    notifier.tell(imported("Film"));
    const delivery = await notifier.test(webhook);
    await settle();

    expect(delivery).toEqual({ ok: false, reason: "Webhook could not be reached.", passing: true });
    expect(logs.join("\n")).toContain("Webhook could not be reached.");
    expect(logs.join("\n")).not.toContain("my-key");
    expect(logs.join("\n")).not.toContain("127.0.0.1");
  });

  test("gets nothing more once it was turned off", async () => {
    const { settings, receiver, notifier } = setup({ retryAfterMs: [40] });
    receiver.answers.push(new Response("", { status: 500 }));
    notifier.tell(imported("Film"));
    await receiver.arrived(1);
    sendTo(settings, "");
    await settle();

    expect(receiver.received).toHaveLength(1);
  });
});

test("after the end nothing is sent", async () => {
  const { receiver, notifier, logs } = setup({ gatherMs: 20 });
  notifier.tell(imported("Film"));
  notifier.stop();
  notifier.tell({ event: "health", title: "Late", message: "" });
  await settle();

  expect(receiver.received).toEqual([]);
  expect(logs).toEqual([]);
});
