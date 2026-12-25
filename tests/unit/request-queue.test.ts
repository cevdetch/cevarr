import { describe, expect, test } from "bun:test";
import { createRequestQueue } from "../../src/core/metadata/request-queue";
import type { RequestQueueOptions } from "../../src/core/metadata/request-queue";

function fakeClock(): Pick<RequestQueueOptions, "now" | "sleep"> {
  let time = 0;
  return {
    now: (): number => time,
    sleep: async (ms: number): Promise<void> => {
      time += ms;
    },
  };
}

describe("request queue", () => {
  test("runs one task at a time with spaced starts", async () => {
    const clock = fakeClock();
    const queue = createRequestQueue({ spacingMs: 1100, ...clock });
    const log: string[] = [];
    async function task(name: string): Promise<string> {
      log.push(`start ${name} ${clock.now()}`);
      await Promise.resolve();
      log.push(`end ${name}`);
      return name;
    }
    const results = await Promise.all([
      queue.run(async () => task("a")),
      queue.run(async () => task("b")),
    ]);
    expect(results).toEqual(["a", "b"]);
    expect(log).toEqual(["start a 0", "end a", "start b 1100", "end b"]);
  });

  test("lets urgent tasks go before waiting ones", async () => {
    const queue = createRequestQueue({ spacingMs: 10, ...fakeClock() });
    const order: string[] = [];
    const add = async (name: string, urgent: boolean): Promise<number> =>
      queue.run(async () => order.push(name), { urgent });
    await Promise.all([add("a", false), add("b", false), add("c", true)]);
    // The first pick is made as soon as "a" is queued, before the others arrive.
    expect(order).toEqual(["a", "c", "b"]);
  });

  test("keeps going after a failing task", async () => {
    const queue = createRequestQueue({ spacingMs: 10, ...fakeClock() });
    const failing = queue.run(async () => {
      throw new Error("boom");
    });
    const next = queue.run(async () => "ok");
    await expect(failing).rejects.toThrow("boom");
    expect(await next).toBe("ok");
    expect(await queue.run(async () => "again")).toBe("again");
  });
});
