import type { NavEntry } from "../core/modules";
import type { SettingsService } from "../core/settings";

export interface ShellOptions {
  readonly title: string;
  readonly active: string;
  readonly flash?: { readonly type: "success" | "error" | "info"; readonly message: string };
  readonly settings?: SettingsService;
  readonly nav?: readonly NavEntry[];
}

const PRIMARY_NAV = [
  { href: "/", label: "Dashboard" },
  { href: "/calendar", label: "Calendar" },
  { href: "/queue", label: "Queue" },
  { href: "/history", label: "History" },
] as const;

const SETTINGS_NAV = { href: "/settings", label: "Settings" } as const;

const moduleNavigation = new WeakMap<SettingsService, readonly NavEntry[]>();

export function registerModuleNavigation(
  settings: SettingsService,
  nav: readonly NavEntry[],
): void {
  moduleNavigation.set(settings, nav);
}

function navigationFor(options: ShellOptions): readonly NavEntry[] {
  if (options.nav !== undefined) {
    return options.nav;
  }
  if (options.settings === undefined) {
    return [];
  }
  return moduleNavigation.get(options.settings) ?? [];
}

export function escapeHtml(value: unknown): string {
  if (value === null || value === undefined) {
    return "";
  }
  if (typeof value !== "string" && typeof value !== "number" && typeof value !== "boolean") {
    return "";
  }
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");
}

function renderNav(active: string, nav: readonly NavEntry[]): string {
  const items = [...PRIMARY_NAV, ...nav, SETTINGS_NAV].map(
    (item) => `
      <a
        href="${escapeHtml(item.href)}"
        class="shell__sidebar__nav-link${item.href === active ? " active" : ""}"
        aria-current="${item.href === active ? "page" : undefined}"
      >
        <span>${escapeHtml(item.label)}</span>
      </a>
    `,
  );

  return items.join("");
}

export function shellPage(body: string, options: ShellOptions): string {
  const { title, active, flash, settings } = options;
  const appName = settings?.get("app.name") ?? "Cevarr";
  const navigation = navigationFor(options);
  const flashHtml = flash
    ? `<div class="flash flash--${flash.type}" role="alert">${escapeHtml(flash.message)}</div>`
    : "";

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtml(title)} — ${escapeHtml(appName)}</title>
  <link rel="stylesheet" href="/css/app.css" />
</head>
<body>
  <a href="#content" class="shell__skip-link">Skip to content</a>

  <div class="shell">
    <header class="shell__topbar">
      <div class="shell__topbar__brand">${escapeHtml(appName)}</div>
      <div class="shell__topbar__search">
        <label class="visually-hidden" for="topbar-search">Search</label>
        <input
          id="topbar-search"
          type="search"
          placeholder="Search"
          class="form__control"
          aria-label="Search"
        />
      </div>
      <nav class="shell__topbar__actions" aria-label="Admin actions">
        <a href="/settings" class="button">Admin</a>
        <form method="post" action="/logout" style="display:inline">
          <button type="submit" class="button">Log out</button>
        </form>
      </nav>
    </header>

    <aside class="shell__sidebar">
      <nav class="shell__sidebar__nav" aria-label="Main navigation">
        ${renderNav(active, navigation)}
      </nav>
    </aside>

    <main class="shell__content" id="content">
      <h1 class="shell__content__title">${escapeHtml(title)}</h1>
      ${flashHtml}
      ${body}
    </main>
  </div>
</body>
</html>`;
}

export function htmlPage(body: string, options: ShellOptions): Response {
  return new Response(shellPage(body, options), {
    status: 200,
    headers: { "content-type": "text/html; charset=utf-8" },
  });
}
