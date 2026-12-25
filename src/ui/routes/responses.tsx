import type { SettingsService } from "../../core/settings";
import { asString, escapeHtml } from "../html";
import { shellPage } from "../layout";
import type { ShellOptions } from "../layout";
import { LIBRARY_MODULES, libraryFor } from "../../core/libraries";

export interface ShellResponseDeps {
  readonly settings: SettingsService;
}

export function htmlResponse(body: string, status: number): Response {
  return new Response(body, {
    status,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      vary: "Cookie",
    },
  });
}

// eslint-disable-next-line eslint/max-params -- page assembles shell responses; grouping params would add indirection
export function page(
  deps: ShellResponseDeps,
  body: string,
  title: string,
  active: string,
  status = 200,
  subtitle?: string,
  crumb?: ShellOptions["crumb"],
  help?: ShellOptions["help"],
): Response {
  return htmlResponse(
    shellPage(body, {
      title,
      active,
      subtitle,
      crumb,
      help,
      settings: deps.settings,
    }),
    status,
  );
}

const ACTIVE_PREFIXES = [
  "/recently-deleted",
  "/calendar",
  "/wanted",
  "/settings",
  "/subtitles",
  "/history",
  "/queue",
  "/scan",
  ...LIBRARY_MODULES.map((module) => libraryFor(module).basePath),
] as const;

function activeForHref(href: string): string {
  const pathname = href.split(/[?#]/u)[0] ?? href;
  // Undo history is reached from History.
  if (pathname === "/recently-deleted") {
    return "/history";
  }
  const match = ACTIVE_PREFIXES.find(
    (prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`),
  );
  return match ?? "/";
}

// eslint-disable-next-line eslint/max-params -- errorPage carries deps, title, message, status, recovery action, and the highlighted section
export function errorPage(
  deps: ShellResponseDeps,
  title: string,
  message: string,
  status: number,
  recovery?: { readonly href: string; readonly label: string },
  active?: string,
): Response {
  const action = recovery ?? { href: "/", label: "Back to dashboard" };
  return page(
    deps,
    asString(
      <article class="card">
        <h2 class="card__title visually-hidden">{escapeHtml(title)}</h2>
        <p class="error-message">{escapeHtml(message)}</p>
        <div class="form__actions mt-4">
          <a class="button button--primary" href={escapeHtml(action.href)}>
            {escapeHtml(action.label)}
          </a>
          {action.href === "/" ? undefined : (
            <a class="button button--ghost" href="/">
              Back to dashboard
            </a>
          )}
        </div>
        <p class="error-code">Error {String(status)}</p>
      </article>,
    ),
    title,
    active ?? activeForHref(action.href),
    status,
  );
}

export function formValue(
  form: { readonly get: (name: string) => unknown },
  name: string,
): string | null {
  const value = form.get(name);
  return typeof value === "string" ? value : null;
}
