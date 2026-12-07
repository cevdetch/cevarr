import { describe, expect, test } from "bun:test";
import { createLogger } from "../../src/core/logging";
import { collectingSink, firstLine, parseLogLine } from "../fixtures/logs";

describe("createLogger", () => {
  test("writes one JSON line per entry with time, level, message, and fields", () => {
    const lines: string[] = [];
    const logger = createLogger({
      level: "info",
      now: () => new Date("2026-12-07T12:00:00.000Z"),
      sink: collectingSink(lines),
    });

    logger.info("server started", { port: 3000 });

    expect(lines).toHaveLength(1);
    expect(parseLogLine(firstLine(lines))).toEqual({
      time: "2026-12-07T12:00:00.000Z",
      level: "info",
      msg: "server started",
      port: 3000,
    });
  });

  test("filters entries below the configured level", () => {
    const lines: string[] = [];
    const logger = createLogger({ level: "warn", sink: collectingSink(lines) });

    logger.debug("hidden");
    logger.info("hidden");
    logger.warn("shown");

    expect(lines).toHaveLength(1);
    expect(parseLogLine(firstLine(lines))).toMatchObject({ level: "warn", msg: "shown" });
  });

  test("serializes Error fields", () => {
    const lines: string[] = [];
    const logger = createLogger({ level: "debug", sink: collectingSink(lines) });

    logger.error("query failed", { error: new Error("boom") });

    expect(parseLogLine(firstLine(lines))).toMatchObject({
      level: "error",
      msg: "query failed",
      error: { name: "Error", message: "boom" },
    });
  });

  test("reserved fields cannot overwrite time, level, or message", () => {
    const lines: string[] = [];
    const logger = createLogger({
      level: "info",
      now: () => new Date("2026-12-07T12:00:00.000Z"),
      sink: collectingSink(lines),
    });

    logger.info("real", { level: "debug", msg: "fake", time: "fake" });

    expect(parseLogLine(firstLine(lines))).toMatchObject({
      time: "2026-12-07T12:00:00.000Z",
      level: "info",
      msg: "real",
    });
  });
});
