import { asString, escapeHtml } from "./html";

export type FlashType = "success" | "error" | "info";

export interface FlashAction {
  readonly href: string;
  readonly label: string;
  readonly method?: "post";
}

export interface Flash {
  readonly type: FlashType;
  readonly message: string;
  readonly action?: FlashAction;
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
      try {
        return value === "" ? undefined : decodeURIComponent(value);
      } catch {
        return undefined;
      }
    }
  }
  return undefined;
}

function isSafeActionHref(href: string): boolean {
  // Browsers read a backslash as a slash and drop tabs and line breaks.
  return /^\/(?!\/)[^\\\t\r\n]*$/u.test(href);
}

/** The cookie is not signed, so a button of a message reaches only what messages offer. */
function isPostAction(href: string): boolean {
  return /^\/(?:undo\/[\w-]+|recycled\/(?:\d+|group\/[\w-]+)\/restore|queue\/\d+\/[a-z]+|watched\/unkeep\/(?:item:[1-9]\d*|season:[1-9]\d*:[1-9]\d*))(?:\?status=[a-z]+)?$/u.test(
    href,
  );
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
    if (typeof message !== "string" || message === "" || (type !== "success" && type !== "error" && type !== "info")) {
      return undefined;
    }
    const { action } = parsed as { action?: unknown };
    if (
      action !== undefined &&
      typeof action === "object" &&
      action !== null &&
      "href" in action &&
      "label" in action
    ) {
      const a = action as Record<string, unknown>;
      if (
        typeof a.href === "string" &&
        typeof a.label === "string" &&
        (a.method === "post" ? isPostAction(a.href) : isSafeActionHref(a.href))
      ) {
        return {
          type,
          message,
          action: {
            href: a.href,
            label: a.label,
            method: a.method === "post" ? "post" : undefined,
          },
        };
      }
    }
    return { type, message };
  } catch {
    return undefined;
  }
}

// The element types list autofocus for form controls only; it is a global attribute.
const AUTOFOCUS = { autofocus: true };

export function flashBanner(flash: Flash): string {
  let action: string | undefined;
  if (flash.action?.method === "post") {
    action = asString(
      <form method="post" action={escapeHtml(flash.action.href)} class="inline-form">
        <button type="submit" class="button button--small">
          {escapeHtml(flash.action.label)}
        </button>
      </form>,
    );
  } else if (flash.action !== undefined) {
    action = asString(
      <a class="button button--small" href={escapeHtml(flash.action.href)}>
        {escapeHtml(flash.action.label)}
      </a>,
    );
  }
  return asString(
    // Focus lands on the message and reads it; a live region would say it a second time.
    <div
      class={`flash flash--${flash.type}`}
      role="group"
      aria-labelledby="flash-text"
      tabindex="-1"
      {...AUTOFOCUS}
      data-flash
    >
      <span class="flash__mark" aria-hidden="true"></span>
      <p class="flash__text" id="flash-text">
        {escapeHtml(flash.message)}
      </p>
      {action}
      <button
        type="button"
        class="flash__dismiss"
        data-flash-dismiss
        aria-label="Dismiss message"
        title="Dismiss message"
      >
        ×
      </button>
    </div>,
  );
}

function flashCookie(flash: Flash): string {
  return `${FLASH_COOKIE}=${encodeURIComponent(
    JSON.stringify(flash),
  )}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${String(FLASH_MAX_AGE_SECONDS)}`;
}

/** The Undo button of a message, when the change can be undone. */
export function undoAction(token: string | null, label = "Undo"): Pick<Flash, "action"> {
  return token === null ? {} : { action: { href: `/undo/${token}`, label, method: "post" } };
}

/** A button that brings back what a removal put in the recycle folder; none when nothing went there. */
export function putBackAction(recycledId: number | null): Pick<Flash, "action"> {
  return recycledId === null
    ? {}
    : { action: { href: `/recycled/${String(recycledId)}/restore`, label: "Put back", method: "post" } };
}

/** A button that brings back every title deleted together in one recycle group. */
export function putBackGroupAction(group: string | null): Pick<Flash, "action"> {
  return group === null
    ? {}
    : { action: { href: `/recycled/group/${group}/restore`, label: "Put back all", method: "post" } };
}

/** A button that puts a kept watched title or season back on the watched list. */
export function unkeepWatchedAction(key: string): Pick<Flash, "action"> {
  return { action: { href: `/watched/unkeep/${key}`, label: "Undo", method: "post" } };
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
  // A replacer function keeps "$" sequences in the message literal.
  return html.replace(marker, () => `${flashBanner(flash)}${marker}`);
}
