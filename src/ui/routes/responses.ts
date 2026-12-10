import type { SettingsService } from "../../core/settings";
import { escapeHtml } from "../html";
import { shellPage } from "../layout";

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
): Response {
  return htmlResponse(
    shellPage(body, {
      title,
      active,
      subtitle,
      settings: deps.settings,
    }),
    status,
  );
}

// eslint-disable-next-line eslint/max-params -- errorPage carries deps, title, message and status
export function errorPage(
  deps: ShellResponseDeps,
  title: string,
  message: string,
  status: number,
): Response {
  return page(
    deps,
    `<div class="card card--quiet">
      <p class="error-code">${String(status)}</p>
      <h2 class="card__title">${escapeHtml(title)}</h2>
      <p class="error-message">${escapeHtml(message)}</p>
      <a class="button" href="/">Back to dashboard</a>
    </div>`,
    title,
    "/",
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
