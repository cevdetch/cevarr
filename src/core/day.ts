import { readCoreSettings } from "./core-settings";
import type { SettingsService } from "./settings";

/** One formatter per time zone, as building one is slow. */
const formatters = new Map<string, Intl.DateTimeFormat>();

/** The current day, YYYY-MM-DD, in the given time zone. */
export function todayIn(timeZone: string, now: Date = new Date()): string {
  let formatter = formatters.get(timeZone);
  if (formatter === undefined) {
    formatter = new Intl.DateTimeFormat("en-CA", {
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      timeZone,
    });
    formatters.set(timeZone, formatter);
  }
  return formatter.format(now);
}

/** The current day in the time zone that is set, which air and release dates are read against. */
export function todayFor(settings: SettingsService, now?: Date): string {
  return todayIn(readCoreSettings(settings).timezone, now);
}
