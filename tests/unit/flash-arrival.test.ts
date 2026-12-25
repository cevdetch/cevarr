import { describe, expect, test } from "bun:test";
import { runInNewContext } from "node:vm";

interface Arrival {
  /** The address's fragment. */
  readonly hash: string;
  /** Whether something already holds focus. */
  readonly focused?: boolean;
  /** Where the message ends and the row it points at begins. */
  readonly flashBottom?: number;
  readonly rowTop?: number;
}

/** Runs what the browser script does once a page with a message has loaded. */
async function arrive(arrival: Arrival): Promise<{ took: number; scrolled: number[] }> {
  const source = await Bun.file("public/js/app.js").text();
  const listener = /^addEventListener\("load", [\s\S]*?^\}\);$/mu.exec(source)?.[0] ?? "";
  const seen = { took: 0, scrolled: [] as number[] };
  const flash = {
    focus: (): void => {
      seen.took += 1;
    },
    getBoundingClientRect: (): object => ({ bottom: arrival.flashBottom ?? 0 }),
  };
  const row = { getBoundingClientRect: (): object => ({ top: arrival.rowTop ?? 0 }) };
  const body = {};
  runInNewContext(listener, {
    addEventListener: (_: string, loaded: () => void): void => {
      loaded();
    },
    document: {
      body,
      activeElement: arrival.focused === true ? {} : body,
      querySelector: (selector: string): object => (selector === "[data-flash]" ? flash : row),
    },
    location: { hash: arrival.hash },
    scrollBy: ({ top }: { top: number }): void => {
      seen.scrolled.push(top);
    },
  });
  return seen;
}

describe("a message on the page that loaded", () => {
  test("takes focus when going to a row dropped it", async () => {
    const seen = await arrive({ hash: "#failed-release" });

    expect(seen.took).toBe(1);
  });

  test("leaves focus where something else holds it", async () => {
    const seen = await arrive({ hash: "", focused: true });

    expect(seen.took).toBe(0);
  });

  test("is scrolled clear of the row it would cover", async () => {
    const seen = await arrive({ hash: "#failed-release", flashBottom: 200, rowTop: 150 });

    expect(seen.scrolled).toEqual([-58]);
  });

  test.each([
    { hash: "#failed-release", flashBottom: 100, rowTop: 150 },
    { hash: "#wanted-3", flashBottom: 200, rowTop: 150 },
  ])("does not scroll for %o", async (arrival) => {
    const seen = await arrive(arrival);

    expect(seen.scrolled).toEqual([]);
  });
});
