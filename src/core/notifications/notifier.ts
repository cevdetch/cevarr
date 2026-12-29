import { setTimeout as wait } from "node:timers/promises";
import type { Logger } from "../logging";
import type { SettingsService } from "../settings";
import { createTaskQueue } from "../task-queue";
import type { TaskQueue } from "../task-queue";
import { deliver } from "./deliver";
import type { Delivery } from "./deliver";
import { channelEvents, channelValues, isSetUp, NOTIFICATION_CHANNELS } from "./settings";
import type { Notification, NotificationAdapter, NotificationEvent } from "./types";

/** Messages about the same kind of event that come this close together become one. */
const GATHER_MS = 10_000;
const RETRY_AFTER_MS: readonly number[] = [15_000, 60_000, 5 * 60_000];
/** The services take about 4,000 characters, and a phone shows far less. */
const MOST_CHARACTERS = 1500;
const MOST_TITLE_CHARACTERS = 200;
const MOST_LISTED = 10;

const TOGETHER: Readonly<Record<NotificationEvent, string>> = {
  request: "requests",
  import: "imports",
  failure: "downloads need attention",
  health: "problems",
};

const TEST_MESSAGE: Notification = {
  event: "import",
  title: "Test message",
  message: "Notifications from Cevarr arrive here.",
};

export interface Notifier {
  /** Sends the message shortly, to every channel that wants its kind. Never throws. */
  readonly tell: (notification: Notification) => void;
  /** Whether any channel wants this kind, so that nothing is worked out for no one. */
  readonly wants: (event: NotificationEvent) => boolean;
  /** Sends one message to a channel at once. */
  readonly test: (adapter: NotificationAdapter) => Promise<Delivery>;
  /** Why the last message did not get through; null once one does. */
  readonly errorOf: (channelId: string) => string | null;
  /** After a channel was changed. */
  readonly forgetError: (channelId: string) => void;
  /** Ends the waiting and the running requests, before the database closes. */
  readonly stop: () => void;
}

export interface NotifierOptions {
  readonly settings: SettingsService;
  readonly logger: Logger;
  readonly gatherMs?: number;
  readonly retryAfterMs?: readonly number[];
}

function clip(text: string, most: number): string {
  return text.length > most ? `${text.slice(0, most - 1)}…` : text;
}

/** One message for all; each gives its title to a list. */
function together(notifications: readonly Notification[]): Notification | null {
  const [first] = notifications;
  if (first === undefined || notifications.length === 1) {
    return first ?? null;
  }
  const listed = notifications.slice(0, MOST_LISTED).map(({ title }) => title);
  const others = notifications.length - listed.length;
  return {
    event: first.event,
    title: `${String(notifications.length)} ${TOGETHER[first.event]}`,
    message: [...listed, ...(others > 0 ? [`and ${String(others)} more`] : [])].join("\n"),
  };
}

interface Gathering {
  readonly add: (notification: Notification) => void;
  readonly stop: () => void;
}

/** Holds back each message for a moment, to send those of one kind as one. */
function createGathering(gatherMs: number, send: (notification: Notification) => void): Gathering {
  const gathered = new Map<NotificationEvent, Notification[]>();
  const timers = new Set<ReturnType<typeof setTimeout>>();
  let stopped = false;
  return {
    add(notification): void {
      const { event } = notification;
      const waiting = gathered.get(event);
      if (stopped) {
        return;
      }
      if (waiting !== undefined) {
        waiting.push(notification);
        return;
      }
      const started = [notification];
      gathered.set(event, started);
      const timer = setTimeout(() => {
        timers.delete(timer);
        gathered.delete(event);
        const message = together(started);
        if (message !== null) {
          send(message);
        }
      }, gatherMs);
      timer.unref();
      timers.add(timer);
    },
    stop(): void {
      stopped = true;
      for (const timer of timers) {
        clearTimeout(timer);
      }
    },
  };
}

export function createNotifier(options: NotifierOptions): Notifier {
  const { settings, logger, gatherMs = GATHER_MS, retryAfterMs = RETRY_AFTER_MS } = options;
  const stopping = new AbortController();
  const errors = new Map<string, string>();
  const queues = new Map<string, TaskQueue>();

  function takers(event: NotificationEvent): readonly NotificationAdapter[] {
    return NOTIFICATION_CHANNELS.filter(
      (adapter) => isSetUp(settings, adapter) && channelEvents(settings, adapter.id).includes(event),
    );
  }

  async function send(adapter: NotificationAdapter, { event, title, message }: Notification): Promise<Delivery> {
    const request = adapter.request(channelValues(settings, adapter), {
      event,
      title: clip(title, MOST_TITLE_CHARACTERS),
      message: clip(message, MOST_CHARACTERS),
    });
    const delivery = await deliver(adapter, request, stopping.signal);
    if (delivery.ok) {
      errors.delete(adapter.id);
    } else {
      errors.set(adapter.id, delivery.reason);
    }
    return delivery;
  }

  /** Tries again for a while; a channel that was turned off meanwhile gets nothing. */
  async function sendSurely(adapter: NotificationAdapter, notification: Notification): Promise<void> {
    const { signal } = stopping;
    try {
      for (const delay of [0, ...retryAfterMs]) {
        if (delay > 0) {
          // eslint-disable-next-line eslint/no-await-in-loop -- the next try waits for its turn
          await wait(delay, undefined, { signal, ref: false });
        }
        if (signal.aborted || !takers(notification.event).includes(adapter)) {
          return;
        }
        // eslint-disable-next-line eslint/no-await-in-loop -- one try after the other
        const delivery = await send(adapter, notification);
        if (delivery.ok) {
          return;
        }
        if (!delivery.passing) {
          break;
        }
      }
      if (!signal.aborted) {
        logger.warn("notification not sent", { channel: adapter.id, reason: errors.get(adapter.id) });
      }
    } catch (error) {
      if (!signal.aborted) {
        logger.error("sending a notification failed", { channel: adapter.id, error });
      }
    }
  }

  const gathering = createGathering(gatherMs, (notification) => {
    for (const adapter of takers(notification.event)) {
      const queue = queues.get(adapter.id) ?? createTaskQueue();
      queues.set(adapter.id, queue);
      queue.add(async () => {
        await sendSurely(adapter, notification);
      });
    }
  });

  return {
    tell: gathering.add,
    wants: (event) => takers(event).length > 0,
    test: async (adapter) => {
      const delivery = await send(adapter, TEST_MESSAGE);
      return delivery;
    },
    errorOf: (channelId) => errors.get(channelId) ?? null,
    forgetError(channelId): void {
      errors.delete(channelId);
    },
    stop(): void {
      stopping.abort();
      gathering.stop();
    },
  };
}
