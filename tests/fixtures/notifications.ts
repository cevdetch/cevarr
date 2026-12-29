import { fieldKey } from "../../src/core/notifications/settings";
import type { SettingsService } from "../../src/core/settings";

export interface ReceivedMessage {
  readonly path: string;
  readonly authorization: string | null;
  readonly body: unknown;
}

export interface Receiver {
  readonly url: string;
  readonly received: ReceivedMessage[];
  /** What it answers with, one after the other; 200 when there is nothing left. */
  readonly answers: Response[];
  /** Waits until so many messages are there. */
  readonly arrived: (count: number) => Promise<readonly ReceivedMessage[]>;
  readonly stop: () => Promise<void>;
}

/** Stands in for ntfy and for the address of a webhook. */
export function startReceiver(): Receiver {
  const received: ReceivedMessage[] = [];
  const answers: Response[] = [];
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request): Promise<Response> {
      const body: unknown = await request.json();
      received.push({
        path: new URL(request.url).pathname,
        authorization: request.headers.get("authorization"),
        body,
      });
      return answers.shift() ?? new Response("ok");
    },
  });
  return {
    url: `http://127.0.0.1:${String(server.port)}`,
    received,
    answers,
    async arrived(count): Promise<readonly ReceivedMessage[]> {
      const end = Date.now() + 3000;
      while (received.length < count && Date.now() < end) {
        // eslint-disable-next-line eslint/no-await-in-loop -- looks again until the message is there
        await Bun.sleep(5);
      }
      return received;
    },
    async stop(): Promise<void> {
      await server.stop(true);
    },
  };
}

/** Turns the webhook on. */
export function sendTo(settings: SettingsService, address: string): void {
  settings.set(fieldKey("webhook", "url"), address);
}
