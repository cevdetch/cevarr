import { setTimeout as wait } from "node:timers/promises";
import type { Logger } from "../logging";
import type { SettingsService } from "../settings";
import { createTaskQueue } from "../task-queue";
import type { TaskQueue } from "../task-queue";
import { deliver } from "./deliver";
import type { Delivery } from "./deliver";
import { channelEvents, channelValues, isSetUp, NOTIFICATION_CHANNELS } from "./settings";
import type { ChannelValues, Notification, NotificationAdapter, NotificationEvent } from "./types";

/** Messages about the same kind of event that come this close together become one. */
const GATHER_MS = 10_000;
const RETRY_AFTER_MS: readonly number[] = [15_000, 60_000, 5 * 60_000];
/** The services take about 4,000 characters, and a phone shows far less. */
const MOST_CHARACTERS = 1500;
const MOST_TITLE_CHARACTERS = 200;
const MOST_LISTED = 10;

const TOGETHER: Readonly<Record<NotificationEvent, string>> = {
  request: "requests",
  report: "problem reports",
  import: "imports",
  failure: "downloads need attention",
  health: "problems",
};

const TEST_MESSAGE: Notification = {
  event: "import",
  title: "Test message",
  message: "Notifications from Cevarr arrive here.",
};

/** One place that messages go to. */
export interface Recipient {
  readonly id: string;
  readonly adapter: NotificationAdapter;
  /** Read before each try; null when nothing is to be sent there any more. */
  readonly values: () => ChannelValues | null;
}

export interface Notifier {
  /** Sends the message shortly, to every channel that wants its kind. Never throws. */
  readonly tell: (notification: Notification) => void;
  /** Whether any channel wants this kind, so that nothing is worked out for no one. */
  readonly wants: (event: NotificationEvent) => boolean;
  /** Sends the message shortly, to this recipient alone. The words stand for several titles. Never throws. */
  readonly tellOne: (recipient: Recipient, notification: Notification, several: string) => void;
  /** Sends one message to a channel at once. */
  readonly test: (adapter: NotificationAdapter) => Promise<Delivery>;
  readonly testOne: (recipient: Recipient) => Promise<Delivery>;
  /** Why the last message did not get through; null once one does. */
  readonly errorOf: (recipientId: string) => string | null;
  /** After a recipient was changed. */
  readonly forgetError: (recipientId: string) => void;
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
  const wellFormed = text.toWellFormed();
  if (wellFormed.length <= most) {
    return wellFormed;
  }
  const base = most - 1;
  const end = base > 0 && (wellFormed.codePointAt(base - 1) ?? 0) > 65_535 ? base - 1 : base;
  return `${wellFormed.slice(0, end)}…`;
}

/** One message for all; each gives its title to a list. */
function together(notifications: readonly Notification[], several: string): Notification | null {
  const [first] = notifications;
  if (first === undefined || notifications.length === 1) {
    return first ?? null;
  }
  const listed = notifications.slice(0, MOST_LISTED).map(({ title }) => title);
  const others = notifications.length - listed.length;
  return {
    event: first.event,
    title: `${String(notifications.length)} ${several}`,
    message: [...listed, ...(others > 0 ? [`and ${String(others)} more`] : [])].join("\n"),
  };
}

interface Destination {
  /** Messages with the same key are sent as one. */
  readonly key: string;
  /** What several messages are called, after their number. */
  readonly several: string;
  readonly send: (notification: Notification) => void;
}

interface Gathering {
  readonly add: (destination: Destination, notification: Notification) => void;
  readonly stop: () => void;
}

/** Holds back each message for a moment, to send those that belong together as one. */
function createGathering(gatherMs: number): Gathering {
  const gathered = new Map<string, Notification[]>();
  const timers = new Set<ReturnType<typeof setTimeout>>();
  let stopped = false;
  return {
    add({ key, several, send }, notification): void {
      const waiting = gathered.get(key);
      if (stopped) {
        return;
      }
      if (waiting !== undefined) {
        waiting.push(notification);
        return;
      }
      const started = [notification];
      gathered.set(key, started);
      const timer = setTimeout(() => {
        timers.delete(timer);
        gathered.delete(key);
        const message = together(started, several);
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

interface Sender {
  readonly send: (recipient: Recipient, notification: Notification) => Promise<Delivery>;
  /** Sends after what the recipient still waits for, and tries again for a while. */
  readonly sendSurely: (recipient: Recipient, notification: Notification) => void;
  readonly errors: Map<string, string>;
}

function createSender(logger: Logger, signal: AbortSignal, retryAfterMs: readonly number[]): Sender {
  const errors = new Map<string, string>();
  const queues = new Map<string, TaskQueue>();

  async function send({ id, adapter, values }: Recipient, notification: Notification): Promise<Delivery> {
    const entered = values();
    if (entered === null) {
      return { ok: false, reason: `${adapter.name} is not set up.`, passing: false };
    }
    const { event, title, message } = notification;
    const request = adapter.request(entered, {
      event,
      title: clip(title, MOST_TITLE_CHARACTERS),
      message: clip(message, MOST_CHARACTERS),
    });
    const delivery = await deliver(adapter, request, signal);
    if (delivery.ok) {
      errors.delete(id);
    } else {
      errors.set(id, delivery.reason);
    }
    return delivery;
  }

  /** A recipient that was turned off meanwhile gets nothing. */
  async function trySeveralTimes(recipient: Recipient, notification: Notification): Promise<void> {
    try {
      for (const delay of [0, ...retryAfterMs]) {
        if (delay > 0) {
          // eslint-disable-next-line eslint/no-await-in-loop -- the next try waits for its turn
          await wait(delay, undefined, { signal, ref: false });
        }
        if (signal.aborted || recipient.values() === null) {
          return;
        }
        // eslint-disable-next-line eslint/no-await-in-loop -- one try after the other
        const delivery = await send(recipient, notification);
        if (delivery.ok) {
          return;
        }
        if (!delivery.passing) {
          break;
        }
      }
      if (!signal.aborted) {
        logger.warn("notification not sent", { channel: recipient.id, reason: errors.get(recipient.id) });
      }
    } catch (error) {
      if (!signal.aborted) {
        logger.error("sending a notification failed", { channel: recipient.id, error });
      }
    }
  }

  return {
    send,
    sendSurely(recipient, notification): void {
      const queue = queues.get(recipient.id) ?? createTaskQueue();
      queues.set(recipient.id, queue);
      queue.add(async () => {
        await trySeveralTimes(recipient, notification);
      });
    },
    errors,
  };
}

export function createNotifier(options: NotifierOptions): Notifier {
  const { settings, logger, gatherMs = GATHER_MS, retryAfterMs = RETRY_AFTER_MS } = options;
  const stopping = new AbortController();
  const { send, sendSurely, errors } = createSender(logger, stopping.signal, retryAfterMs);
  const gathering = createGathering(gatherMs);

  function takes(adapter: NotificationAdapter, event: NotificationEvent): boolean {
    return isSetUp(settings, adapter) && channelEvents(settings, adapter.id).includes(event);
  }

  function tellChannels(notification: Notification): void {
    const { event } = notification;
    for (const adapter of NOTIFICATION_CHANNELS.filter((channel) => takes(channel, event))) {
      const values = (): ChannelValues | null => (takes(adapter, event) ? channelValues(settings, adapter) : null);
      sendSurely({ id: adapter.id, adapter, values }, notification);
    }
  }

  return {
    tell(notification): void {
      const { event } = notification;
      gathering.add({ key: event, several: TOGETHER[event], send: tellChannels }, notification);
    },
    tellOne(recipient, notification, several): void {
      const toRecipient = (message: Notification): void => {
        sendSurely(recipient, message);
      };
      gathering.add({ key: `${recipient.id} ${notification.event}`, several, send: toRecipient }, notification);
    },
    wants: (event) => NOTIFICATION_CHANNELS.some((adapter) => takes(adapter, event)),
    test: async (adapter) => {
      const values = (): ChannelValues => channelValues(settings, adapter);
      const delivery = await send({ id: adapter.id, adapter, values }, TEST_MESSAGE);
      return delivery;
    },
    testOne: async (recipient) => {
      const delivery = await send(recipient, TEST_MESSAGE);
      return delivery;
    },
    errorOf: (recipientId) => errors.get(recipientId) ?? null,
    forgetError(recipientId): void {
      errors.delete(recipientId);
    },
    stop(): void {
      stopping.abort();
      gathering.stop();
    },
  };
}
