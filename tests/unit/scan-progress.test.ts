import { describe, expect, test } from "bun:test";
import { runInNewContext } from "node:vm";

interface Followed {
  readonly asked: string[];
  readonly shown: string[];
  readonly reloads: number;
  readonly waiting: number;
}

/** Runs the scan script on a page and answers its looks at the server one after the other. */
async function follow(onPage: boolean, answers: (string | null)[]): Promise<Followed> {
  const source = await Bun.file("public/js/app.js").text();
  const script = /\/\/ A scan at work shows[\s\S]*?\n\}\)\(\);\n/u.exec(source)?.[0] ?? "";
  expect(script).not.toBe("");
  const asked: string[] = [];
  const shown: string[] = [];
  const timers: (() => Promise<void>)[] = [];
  let reloads = 0;
  const replies = [...answers];
  const progress = {
    replaceWith: (fresh: string): void => {
      shown.push(fresh);
    },
  };
  runInNewContext(script, {
    document: { querySelector: (): object | null => (onPage ? progress : null) },
    location: {
      pathname: "/scan/1",
      reload: (): void => {
        reloads += 1;
      },
    },
    fetch: async (address: string): Promise<object> => {
      asked.push(address);
      const reply = await Promise.resolve(replies.shift() ?? null);
      if (reply === null) {
        throw new Error("no connection");
      }
      return { ok: true, text: (): string => reply };
    },
    DOMParser: class {
      // eslint-disable-next-line class-methods-use-this -- stands in for the browser's own class
      public readonly parseFromString = (text: string): object => ({
        querySelector: (): string | null => (text === "" ? null : text),
      });
    },
    setTimeout: (task: () => Promise<void>): void => {
      timers.push(task);
    },
  });
  for (const _ of answers) {
    // eslint-disable-next-line no-await-in-loop -- each look starts after the one before it
    await timers.shift()?.();
  }
  return { asked, shown, reloads, waiting: timers.length };
}

describe("a scan at work", () => {
  test("shows how far it is and loads the page again once it is done", async () => {
    const seen = await follow(true, ["3 of 9", "7 of 9", ""]);

    expect(seen.asked).toEqual(["/scan/1", "/scan/1", "/scan/1"]);
    expect(seen.shown).toEqual(["3 of 9", "7 of 9"]);
    expect(seen.reloads).toBe(1);
    expect(seen.waiting).toBe(0);
  });

  test("goes on after a look that failed", async () => {
    const seen = await follow(true, [null, "7 of 9"]);

    expect(seen.shown).toEqual(["7 of 9"]);
    expect(seen.waiting).toBe(1);
  });

  test("asks nothing when no scan runs", async () => {
    const seen = await follow(false, []);

    expect(seen.waiting).toBe(0);
    expect(seen.asked).toEqual([]);
  });
});
