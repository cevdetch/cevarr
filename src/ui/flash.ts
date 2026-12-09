import { escapeHtml } from "./html";

export type FlashType = "success" | "error" | "info";

export interface Flash {
  readonly type: FlashType;
  readonly message: string;
}

const FLASH_COOKIE = "cevarr_flash";
const FLASH_MAX_AGE_SECONDS = 5;

export function readCookie(cookieHeader: string | null, name: string): string | undefined {
  if (cookieHeader === null) {
    return undefined;
  }
  for (const part of cookieHeader.split(";")) {
    const [rawName, ...rest] = part.split("=");
    if (rawName?.trim() === name) {
      const value = rest.join("=").trim();
      return value === "" ? undefined : decodeURIComponent(value);
    }
  }
  return undefined;
}

export function readFlash(cookieHeader: string | null): Flash | undefined {
  const raw = readCookie(cookieHeader, FLASH_COOKIE);
  if (raw === undefined) {
    return undefined;
  }
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (typeof parsed !== "object" || parsed === null) {
      return undefined;
    }
    const { type } = parsed as { type?: unknown };
    const { message } = parsed as { message?: unknown };
    if (
      typeof message !== "string" ||
      message === "" ||
      (type !== "success" && type !== "error" && type !== "info")
    ) {
      return undefined;
    }
    return { type, message };
  } catch {
    return undefined;
  }
}

export function flashBanner(flash: Flash): string {
  const role = flash.type === "error" ? "alert" : "status";
  return `<div class="flash flash--${flash.type}" role="${role}" data-flash><span class="flash__mark" aria-hidden="true"></span><p class="flash__text">${escapeHtml(flash.message)}</p></div>`;
}

export function flashCookie(flash: Flash): string {
  return `${FLASH_COOKIE}=${encodeURIComponent(
    JSON.stringify(flash),
  )}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${String(FLASH_MAX_AGE_SECONDS)}`;
}

export function clearFlashCookie(): string {
  return `${FLASH_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`;
}

export function redirectWithFlash(path: string, flash: Flash): Response {
  const response = new Response(null, {
    status: 303,
    headers: { location: path },
  });
  response.headers.append("Set-Cookie", flashCookie(flash));
  return response;
}

export function injectFlash(html: string, flash: Flash): string {
  if (html.includes("data-flash")) {
    return html;
  }
  const marker = '<div class="page">';
  if (!html.includes(marker)) {
    return html;
  }
  return html.replace(marker, `${flashBanner(flash)}${marker}`);
}
