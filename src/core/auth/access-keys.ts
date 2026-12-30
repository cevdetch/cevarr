import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { SettingsService } from "../settings";

/** What another program can be let into without an account; each has a key of its own. */
export type AccessKey = "api" | "calendar";

/** Each setting holds the fingerprint of its key and when it was made; it is empty while the key is off. */
const STORED_IN: Readonly<Record<AccessKey, string>> = {
  api: "access.api",
  calendar: "access.calendar",
};

const KEY_BYTES = 32;

/** Where the read-only API is. */
export const API_ROOT = "/api/v1/";

/** Where calendar apps read what comes out. */
export const CALENDAR_FEED = "/calendar.ics";

/** Addresses that ask for a key of their own instead of a signed-in account. */
export function opensWithKey(pathname: string): boolean {
  return pathname === CALENDAR_FEED || pathname.startsWith(API_ROOT);
}

export function isAccessKey(value: string): value is AccessKey {
  return Object.hasOwn(STORED_IN, value);
}

/** The key is long and random, so a plain hash is enough to keep it unreadable. */
function fingerprint(key: string): string {
  return createHash("sha256").update(key).digest("hex");
}

function stored(settings: SettingsService, name: AccessKey): { readonly hash: string; readonly since: string } | null {
  const [hash = "", since = ""] = (settings.getSecret(STORED_IN[name]) ?? "").split(" ");
  return hash === "" ? null : { hash, since };
}

/** Makes a new key in place of the one before. It can be read only now. */
export function createAccessKey(settings: SettingsService, name: AccessKey): string {
  const key = randomBytes(KEY_BYTES).toString("base64url");
  settings.set(STORED_IN[name], `${fingerprint(key)} ${new Date().toISOString()}`);
  return key;
}

export function removeAccessKey(settings: SettingsService, name: AccessKey): void {
  settings.set(STORED_IN[name], "");
}

/** When the key in use was made; null while there is none. */
export function accessKeySince(settings: SettingsService, name: AccessKey): string | null {
  return stored(settings, name)?.since ?? null;
}

export function acceptsAccessKey(settings: SettingsService, name: AccessKey, key: string | null): boolean {
  const expected = stored(settings, name);
  if (expected === null || key === null || key === "") {
    return false;
  }
  const given = Buffer.from(fingerprint(key));
  const wanted = Buffer.from(expected.hash);
  return given.length === wanted.length && timingSafeEqual(given, wanted);
}
