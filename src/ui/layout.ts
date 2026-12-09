import type { NavEntry } from "../core/modules";
import type { SettingsService } from "../core/settings";
import { escapeHtml, cx } from "./html";
import { icon, iconSprite } from "./icons";

export interface ShellOptions {
  readonly title: string;
  readonly active: string;
  readonly subtitle?: string;
  readonly flash?: { readonly type: "success" | "error" | "info"; readonly message: string };
  readonly settings?: SettingsService;
  readonly nav?: readonly NavEntry[];
}

const PRIMARY_NAV: readonly (NavEntry & { readonly icon: string })[] = [
  { href: "/", label: "Dashboard", icon: "dashboard" },
  { href: "/calendar", label: "Calendar", icon: "calendar" },
  { href: "/queue", label: "Queue", icon: "queue" },
  { href: "/history", label: "History", icon: "history" },
];

const SYSTEM_NAV: readonly (NavEntry & { readonly icon: string })[] = [
  { href: "/scan", label: "Scan", icon: "scan" },
  { href: "/settings", label: "Settings", icon: "settings" },
];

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

function moduleIcon(entry: NavEntry): string {
  const value = `${entry.href} ${entry.label}`.toLowerCase();
  if (value.includes("tv") || value.includes("series") || value.includes("show")) {
    return "tv";
  }
  return "movies";
}

function isActive(active: string, href: string): boolean {
  if (href === "/") {
    return active === "/";
  }
  return active === href || active.startsWith(`${href}/`) || active.startsWith(`${href}?`);
}

function renderLink(entry: NavEntry & { readonly icon: string }, active: string): string {
  const selected = isActive(active, entry.href);
  return `
    <li>
      <a
        class="${cx("nav__link", selected && "nav__link--current")}"
        href="${escapeHtml(entry.href)}"
        ${selected ? 'aria-current="page"' : ""}
        title="${escapeHtml(entry.label)}"
      >
        ${icon(entry.icon, "nav__icon")}
        <span class="nav__text">${escapeHtml(entry.label)}</span>
      </a>
    </li>
  `;
}

function renderNav(active: string, nav: readonly NavEntry[]): string {
  const modules = nav.map((entry) => ({ ...entry, icon: moduleIcon(entry) }));
  return `
    <div class="nav__group">
      <p class="nav__heading" id="nav-library">Library</p>
      <ul class="nav__list" aria-labelledby="nav-library">
        ${PRIMARY_NAV.map((entry) => renderLink(entry, active)).join("")}
        ${modules.map((entry) => renderLink(entry, active)).join("")}
      </ul>
    </div>
    <div class="nav__group">
      <p class="nav__heading" id="nav-system">System</p>
      <ul class="nav__list" aria-labelledby="nav-system">
        ${SYSTEM_NAV.map((entry) => renderLink(entry, active)).join("")}
      </ul>
    </div>
  `;
}

function pageCode(active: string): string {
  const codes: readonly (readonly [string, string])[] = [
    ["/movies/add", "Library / Acquire"],
    ["/movies", "Library / Movies"],
    ["/tv/add", "Library / Acquire"],
    ["/tv", "Library / TV"],
    ["/calendar", "Operations / Calendar"],
    ["/queue", "Operations / Queue"],
    ["/history", "Operations / History"],
    ["/scan", "System / Scan"],
    ["/settings", "System / Settings"],
    ["/search", "Operations / Search"],
    ["/", "Operations / Overview"],
  ];
  const match = codes.find(([prefix]) => isActive(active, prefix));
  return (match?.[1] ?? "Operations").toUpperCase();
}

function themeBootScript(): string {
  return `<script>(function(){var d=document.documentElement;d.classList.add("js");try{var t=localStorage.getItem("cevarr-theme");if(t==="light"||t==="dark"){d.dataset.colorScheme=t}}catch(e){}})()</script>`;
}

function documentPage(options: {
  readonly title: string;
  readonly appName: string;
  readonly bodyClass: string;
  readonly body: string;
  readonly head?: string;
}): string {
  const { title, appName, bodyClass, body, head } = options;
  return `<!DOCTYPE html>
<html lang="en" data-color-scheme="dark">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta name="color-scheme" content="dark light" />
  <meta name="theme-color" content="#0d0f0e" />
  <title>${escapeHtml(title)} — ${escapeHtml(appName)}</title>
  <link rel="stylesheet" href="/css/app.css" />
  ${themeBootScript()}
  ${head ?? ""}
</head>
<body class="${escapeHtml(bodyClass)}">
  <a href="#content" class="skip-link">Skip to content</a>
  ${iconSprite()}
  ${body}
  <script src="/js/app.js" defer></script>
</body>
</html>`;
}

export function shellPage(body: string, options: ShellOptions): string {
  const { title, active, subtitle, flash, settings } = options;
  const appName = settings?.get("app.name") ?? "Cevarr";
  const navigation = navigationFor(options);
  const flashHtml = flash
    ? `<div class="flash flash--${flash.type}" role="${flash.type === "error" ? "alert" : "status"}" data-flash><span class="flash__mark" aria-hidden="true"></span><p class="flash__text">${escapeHtml(flash.message)}</p></div>`
    : "";

  const bodyHtml = `
  <div class="shell">
    <header class="topbar">
      <a class="brand" href="/" aria-label="${escapeHtml(appName)} dashboard">
        <span class="brand__mark" aria-hidden="true"></span>
        <span class="brand__name">${escapeHtml(appName)}</span>
        <span class="brand__meta">Contact desk</span>
      </a>

      <form class="search" role="search" action="/search" method="get" data-search-form>
        <label class="visually-hidden" for="global-search">Search library</label>
        <span class="search__icon" aria-hidden="true">${icon("search")}</span>
        <input
          class="search__input"
          id="global-search"
          name="q"
          type="search"
          placeholder="Search titles"
          autocomplete="off"
          spellcheck="false"
          role="combobox"
          aria-expanded="false"
          aria-controls="global-search-results"
          aria-autocomplete="list"
          data-search-input
        />
        <div class="search__results" id="global-search-results" role="listbox" aria-label="Search results" data-search-results hidden></div>
        <button type="submit" class="visually-hidden">Search</button>
      </form>

      <div class="topbar__actions">
        <button type="button" class="icon-button theme-toggle" data-theme-toggle aria-label="Switch to light theme" title="Switch theme">
          ${icon("moon", "theme-toggle__moon")}
          ${icon("sun", "theme-toggle__sun")}
        </button>
        <a class="icon-button" href="/settings" aria-label="Settings" title="Settings">${icon("settings")}</a>
        <form method="post" action="/logout" class="inline-form">
          <button type="submit" class="icon-button" aria-label="Log out" title="Log out">${icon("logout")}</button>
        </form>
      </div>
    </header>

    <aside class="sidebar">
      <nav class="nav" aria-label="Main navigation">
        ${renderNav(active, navigation)}
      </nav>
      <p class="sidebar__stamp" aria-hidden="true">CEV / 01</p>
    </aside>

    <main class="content" id="content" tabindex="-1">
      <header class="page-head">
        <p class="page-head__code">${escapeHtml(pageCode(active))}</p>
        <h1 class="page-head__title">${escapeHtml(title)}</h1>
        ${subtitle === undefined ? "" : `<p class="page-head__subtitle">${escapeHtml(subtitle)}</p>`}
      </header>
      ${flashHtml}
      <div class="page">${body}</div>
    </main>
  </div>
  `;

  return documentPage({ title, appName, bodyClass: "shell-body", body: bodyHtml });
}

export function htmlPage(body: string, options: ShellOptions): Response {
  return new Response(shellPage(body, options), {
    status: 200,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      vary: "Cookie",
    },
  });
}

export function authPage(options: {
  readonly title: string;
  readonly body: string;
  readonly appName?: string;
  readonly kicker?: string;
  readonly status?: number;
}): Response {
  const appName = options.appName ?? "Cevarr";
  const kicker = options.kicker ?? "Self-hosted media desk";
  const body = `
  <div class="auth">
    <main class="auth__panel" id="content" tabindex="-1">
      <div class="auth__brand">
        <span class="brand__mark" aria-hidden="true"></span>
        <span>${escapeHtml(appName)}</span>
      </div>
      <p class="auth__kicker">${escapeHtml(kicker)}</p>
      <h1 class="auth__title">${escapeHtml(options.title)}</h1>
      ${options.body}
    </main>
    <p class="auth__footer">One admin. One library. No external services required.</p>
  </div>
  `;
  return new Response(
    documentPage({
      title: options.title,
      appName,
      bodyClass: "auth-body",
      body,
    }),
    {
      status: options.status ?? 200,
      headers: {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
      },
    },
  );
}
