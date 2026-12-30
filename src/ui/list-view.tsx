import { readCookie } from "./flash";
import { asString, cx, escapeHtml } from "./html";

/** How the libraries show their titles: as pictures, or as rows. */
export type ListView = "grid" | "list";

const VIEWS: readonly (readonly [ListView, string])[] = [
  ["grid", "Grid"],
  ["list", "List"],
];
const VIEW_COOKIE = "cevarr_view";
const REMEMBERED_SECONDS = 365 * 24 * 60 * 60;

function viewNamed(name: string | null | undefined): ListView | null {
  return VIEWS.find(([view]) => view === name)?.[0] ?? null;
}

function askedView(request: Request): ListView | null {
  return viewNamed(new URL(request.url).searchParams.get("view"));
}

/** The view the address asks for, else the last one this browser chose. */
export function listView(request: Request): ListView {
  return askedView(request) ?? viewNamed(readCookie(request.headers.get("cookie"), VIEW_COOKIE)) ?? "grid";
}

/** Remembers the view an address asked for, for every library. */
export function rememberView(response: Response, request: Request): Response {
  const asked = askedView(request);
  if (asked !== null) {
    response.headers.append(
      "Set-Cookie",
      `${VIEW_COOKIE}=${asked}; Path=/; Max-Age=${String(REMEMBERED_SECONDS)}; HttpOnly; SameSite=Lax`,
    );
  }
  return response;
}

/** Switches between the views; `href` is the address of the list as it is shown now. */
export function viewSwitch(current: ListView, href: string): string {
  return asString(
    <nav class="chips view-switch" aria-label="View">
      {VIEWS.map(([view, label]) =>
        asString(
          <a
            class={cx("chip", view === current && "chip--current")}
            href={escapeHtml(`${href}${href.includes("?") ? "&" : "?"}view=${view}`)}
            aria-current={view === current ? "true" : undefined}
          >
            {label}
          </a>,
        ),
      )}
    </nav>,
  );
}
