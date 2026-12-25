import { describe, expect, test } from "bun:test";
import { eventLabel } from "../../src/ui/history-details";
import { formatDate, timeElement } from "../../src/ui/html";

describe("formatDate", () => {
  test.each([
    ["1964-05-17", "17 May 1964"],
    ["1997-04", "Apr 1997"],
    ["1989", "1989"],
    ["unknown", "unknown"],
    [null, "—"],
  ])("reads %s", (value, expected) => {
    expect(formatDate(value)).toBe(expected);
  });

  test("keeps a calendar day whatever the time zone", () => {
    expect(formatDate("1964-05-17", "Pacific/Pago_Pago")).toBe("17 May 1964");
  });

  test("places a moment in the time zone", () => {
    expect(formatDate("2026-03-01T23:30:00.000Z", "Europe/Istanbul")).toBe("2 Mar 2026");
  });
});

describe("timeElement", () => {
  test("shows the day and keeps the exact time", () => {
    expect(timeElement("Sun, 01 Mar 2026 23:30:00 +0000", "Europe/Istanbul")).toBe(
      '<time datetime="2026-03-01T23:30:00.000Z" title="2 Mar 2026, 02:30">2 Mar 2026</time>',
    );
  });

  test("shows text that is not a date as it is", () => {
    expect(timeElement("<soon>", "UTC")).toBe("&lt;soon&gt;");
  });
});

describe("eventLabel", () => {
  test.each([
    ["grab", "Grabbed"],
    ["import", "Imported"],
    ["upgrade", "Upgraded"],
    ["retry", "Found another release"],
    ["failure", "Failed"],
    ["renamed", "Renamed"],
  ])("names %s", (eventType, label) => {
    expect(eventLabel(eventType)).toBe(label);
  });
});
