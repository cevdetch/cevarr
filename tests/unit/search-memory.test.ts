import { describe, expect, test } from "bun:test";
import { createSearchMemory } from "../../src/ui/search-memory";

const SEARCH = { found: [], failedIndexers: ["Slow"], pendingIndexers: [] };
const MINUTE = 60_000;

describe("the memory of manual searches", () => {
  test("forgets a search after ten minutes", () => {
    const clock = { now: 0 };
    const memory = createSearchMemory(() => clock.now);
    memory.keep("a", SEARCH);

    clock.now = 10 * MINUTE - 1;
    expect(memory.get("a")?.failedIndexers).toEqual(["Slow"]);
    clock.now = 10 * MINUTE;
    expect(memory.get("a")).toBeNull();
  });

  test("keeps only the latest twenty", () => {
    const memory = createSearchMemory(() => 0);
    for (let index = 0; index <= 20; index += 1) {
      memory.keep(String(index), SEARCH);
    }

    expect(memory.get("0")).toBeNull();
    expect(memory.get("1")).not.toBeNull();
    expect(memory.get("20")).not.toBeNull();
  });
});
