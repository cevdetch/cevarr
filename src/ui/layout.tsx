import { readCoreSettings } from "../core/core-settings";
import type { NavEntry, NavGroup } from "../core/modules";
import type { SettingsService } from "../core/settings";
import { flashBanner } from "./flash";
import { asString, cx, escapeHtml } from "./html";
import { icon, iconSprite } from "./icons";
import { LIBRARY_MODULES, libraryFor } from "../core/libraries";

export interface Crumb {
  readonly href: string;
  readonly label: string;
}

export interface ShellOptions {
  readonly title: string;
  readonly active: string;
  readonly subtitle?: string;
  /** The page one level up, shown above the title. */
  /** The pages above this one, outermost first. */
  readonly crumb?: Crumb | readonly Crumb[];
  readonly flash?: {
    readonly type: "success" | "error" | "info";
    readonly message: string;
    readonly action?: { readonly href: string; readonly label: string; readonly method?: "post" };
  };
  readonly settings?: SettingsService;
  readonly nav?: readonly NavEntry[];
  /** The part of the help page that explains this page. */
  readonly help?: HelpSection;
}

export type HelpSection = "setup" | "decides" | "queue" | "importing" | "books" | "undo" | "words" | "keyboard";

type IconEntry = NavEntry & {
  readonly icon: string;
  /** Shown beside the label, unless nothing waits. */
  readonly waiting?: number;
};

const DASHBOARD: IconEntry = { href: "/", label: "Dashboard", icon: "dashboard" };
const WANTED: IconEntry = { href: "/wanted", label: "Wanted", icon: "wanted" };
const CALENDAR: IconEntry = { href: "/calendar", label: "Calendar", icon: "calendar" };

const ACTIVITY_NAV: readonly IconEntry[] = [
  { href: "/queue", label: "Queue", icon: "queue" },
  { href: "/history", label: "History", icon: "history" },
];

const SYSTEM_NAV: readonly IconEntry[] = [
  { href: "/scan", label: "Scan", icon: "scan" },
  { href: "/media-servers", label: "Media servers", icon: "server" },
  { href: "/settings", label: "Settings", icon: "settings" },
];

const GROUP_LABELS: Record<NavGroup, string> = {
  library: "Library",
  activity: "Activity",
  system: "System",
};

const LIBRARY_PATHS: readonly string[] = [
  ...LIBRARY_MODULES.map((module) => libraryFor(module).basePath),
  // One entry for both book libraries.
  "/books",
];

const moduleNavigation = new WeakMap<SettingsService, readonly NavEntry[]>();

export function registerModuleNavigation(settings: SettingsService, nav: readonly NavEntry[]): void {
  moduleNavigation.set(settings, nav);
}

const requestCounts = new WeakMap<SettingsService, () => number | null>();

/** How many requests wait for the admin; null keeps the page out of the navigation. */
export function registerRequestCount(settings: SettingsService, count: () => number | null): void {
  requestCounts.set(settings, count);
}

/** Whether an active module has this page in the navigation. */
export function hasModulePage(settings: SettingsService, href: string): boolean {
  return (moduleNavigation.get(settings) ?? []).some((entry) => entry.href === href);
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
  if (value.includes("anime")) {
    return "anime";
  }
  if (value.includes("music")) {
    return "music";
  }
  if (value.includes("subtitle")) {
    return "subtitles";
  }
  if (value.includes("book")) {
    return "books";
  }
  return "movies";
}

// The add form of the first enabled library, movies first, so the `a` shortcut opens
// "Add a title" rather than a list. The dashboard when no library is enabled.
function addTargetHref(navigation: readonly NavEntry[]): string {
  const href = LIBRARY_PATHS.find((path) => navigation.some((entry) => entry.href === path));
  return href === undefined ? "/" : `${href}/add`;
}

function isActive(active: string, href: string): boolean {
  if (href === "/") {
    return active === "/";
  }
  // The two book libraries share one entry.
  const paths = href === "/books" ? [href, "/ebooks", "/audiobooks"] : [href];
  return paths.some((path) => active === path || active.startsWith(`${path}/`) || active.startsWith(`${path}?`));
}

function renderLink(entry: IconEntry, active: string): string {
  const selected = isActive(active, entry.href);
  const { waiting = 0 } = entry;
  return asString(
    <li>
      <a
        class={cx("nav__link", selected && "nav__link--current")}
        href={escapeHtml(entry.href)}
        aria-current={selected ? "page" : undefined}
        title={escapeHtml(entry.label)}
      >
        {icon(entry.icon, "nav__icon")}
        <span class="nav__text">{escapeHtml(entry.label)}</span>
        {waiting === 0 ? undefined : (
          <span class="nav__count">
            {String(waiting)}
            <span class="visually-hidden"> waiting</span>
          </span>
        )}
      </a>
    </li>,
  );
}

function renderGroup(active: string, group: NavGroup, entries: readonly IconEntry[]): string {
  const label = GROUP_LABELS[group];
  return asString(
    <div class="nav__group">
      <p class="nav__heading" id={`nav-${group}`}>
        {label}
      </p>
      <ul class="nav__list" aria-labelledby={`nav-${group}`}>
        {entries.map((entry) => renderLink(entry, active))}
      </ul>
    </div>,
  );
}

/** Library pages keep their library order; other module entries follow the core ones. */
function renderNav(active: string, nav: readonly NavEntry[], waiting: number | null): string {
  const modules = nav.map((entry) => ({ ...entry, icon: moduleIcon(entry) }));
  const inGroup = (group: NavGroup): readonly IconEntry[] =>
    modules.filter((entry) => (entry.group ?? "library") === group);
  const library = inGroup("library");
  const libraries = LIBRARY_PATHS.flatMap((path) => library.filter((entry) => entry.href === path));
  const others = library.filter((entry) => !LIBRARY_PATHS.includes(entry.href));
  return [
    renderGroup(active, "library", [
      DASHBOARD,
      ...libraries,
      ...(libraries.length > 0 ? [WANTED] : []),
      CALENDAR,
      ...others,
    ]),
    renderGroup(active, "activity", [
      ...ACTIVITY_NAV,
      ...(waiting === null ? [] : [{ href: "/requests", label: "Requests", icon: "requests", waiting }]),
      ...inGroup("activity"),
    ]),
    renderGroup(active, "system", [...SYSTEM_NAV, ...inGroup("system")]),
  ].join("");
}

function themeBootScript(): string {
  return `<script src="/js/theme.js"></script>`;
}

export function documentPage(options: {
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

/** The zone that times are shown in. */
export function timezoneOf(settings: SettingsService): string {
  return readCoreSettings(settings).timezone;
}

function breadcrumb(crumb: ShellOptions["crumb"]): string | undefined {
  if (crumb === undefined) {
    return undefined;
  }
  const links = [crumb].flat();
  return asString(
    <nav class="page-head__crumb" aria-label="Breadcrumb">
      {links.map((link, index) =>
        asString(
          <>
            {index === 0 ? undefined : (
              <span class="page-head__sep" aria-hidden="true">
                /
              </span>
            )}
            <a class="back-link" href={escapeHtml(link.href)}>
              {escapeHtml(link.label)}
            </a>
          </>,
        ),
      )}
    </nav>,
  );
}

export function themeToggle(): string {
  return asString(
    <button
      type="button"
      class="icon-button theme-toggle"
      data-theme-toggle
      aria-label="Switch to light theme"
      title="Switch theme"
    >
      {icon("moon", "theme-toggle__moon")}
      {icon("sun", "theme-toggle__sun")}
    </button>,
  );
}

export function logoutButton(): string {
  return asString(
    <form method="post" action="/logout" class="inline-form">
      <button type="submit" class="icon-button" aria-label="Log out" title="Log out">
        {icon("logout")}
      </button>
    </form>,
  );
}

export function shellPage(body: string, options: ShellOptions): string {
  const { title, active, subtitle, crumb, flash, settings, help } = options;
  const appName = settings === undefined ? "Cevarr" : readCoreSettings(settings).appName;
  const navigation = navigationFor(options);
  const waiting = settings === undefined ? null : (requestCounts.get(settings)?.() ?? null);
  const addHref = addTargetHref(navigation);
  const flashHtml = flash ? flashBanner(flash) : "";

  const bodyHtml = asString(
    <div class="shell" data-add-href={escapeHtml(addHref)}>
      <header class="topbar">
        <button
          type="button"
          class="icon-button nav-toggle"
          data-nav-toggle
          aria-label="Open navigation"
          aria-controls="site-nav"
          aria-expanded="false"
          title="Menu"
        >
          {icon("menu")}
        </button>
        <a class="brand" href="/" aria-label={`${escapeHtml(appName)} dashboard`}>
          <span class="brand__mark" aria-hidden="true"></span>
          <span class="brand__name">{escapeHtml(appName)}</span>
          <span class="brand__meta">Contact desk</span>
        </a>

        <form class="search" role="search" action="/search" method="get" data-search-form>
          <label class="visually-hidden" for="global-search">
            Search library
          </label>
          <span class="search__icon" aria-hidden="true">
            {icon("search")}
          </span>
          <input
            class="search__input"
            id="global-search"
            name="q"
            type="search"
            placeholder="Search titles (Q)"
            autocomplete="off"
            spellcheck="false"
            role="combobox"
            aria-expanded="false"
            aria-controls="global-search-results"
            aria-autocomplete="list"
            data-search-input
          />
          <div
            class="search__results"
            id="global-search-results"
            role="listbox"
            aria-label="Search results"
            data-search-results
            hidden
          ></div>
          <button type="submit" class="visually-hidden" tabindex={-1}>
            Search
          </button>
        </form>

        <div class="topbar__actions">
          {themeToggle()}
          <a class="icon-button" href="/settings" aria-label="Settings" title="Settings">
            {icon("settings")}
          </a>
          {logoutButton()}
        </div>
      </header>

      <aside class="sidebar" id="site-nav">
        <nav class="nav" aria-label="Main navigation">
          {renderNav(active, navigation, waiting)}
        </nav>
        <div class="sidebar__foot">
          <button
            type="button"
            class="sidebar__hint"
            data-shortcuts-open
            aria-haspopup="dialog"
            aria-controls="shortcuts-dialog"
            title="Keyboard shortcuts (?)"
          >
            <kbd class="kbd">?</kbd>
            <span>Keyboard shortcuts</span>
          </button>
          <a class="sidebar__hint" href="/help" aria-current={active === "/help" ? "page" : undefined}>
            Help
          </a>
        </div>
      </aside>
      <div class="shell__backdrop" data-nav-backdrop aria-hidden="true"></div>

      <main class="content" id="content" tabindex={-1}>
        <header class="page-head">
          {breadcrumb(crumb)}
          <h1 class="page-head__title">{escapeHtml(title)}</h1>
          {subtitle === undefined && help === undefined ? undefined : (
            <p class={subtitle === undefined ? "page-head__subtitle page-head__subtitle--bare" : "page-head__subtitle"}>
              {subtitle === undefined ? undefined : escapeHtml(subtitle)}{" "}
              {help === undefined ? undefined : (
                <a class="page-head__help" href={`/help#${help}`}>
                  Help
                </a>
              )}
            </p>
          )}
        </header>
        {flashHtml}
        <div class="page">{body}</div>
      </main>

      <dialog class="shortcuts" id="shortcuts-dialog" data-shortcuts-dialog aria-labelledby="shortcuts-title">
        <div class="section-head">
          <h2 class="card__title" id="shortcuts-title">
            Keyboard shortcuts
          </h2>
        </div>
        <dl class="shortcuts__list">
          <div class="shortcuts__row">
            <dt>
              <kbd class="kbd">Q</kbd>
            </dt>
            <dd>Focus search</dd>
          </div>
          <div class="shortcuts__row">
            <dt>
              <kbd class="kbd">J</kbd>
            </dt>
            <dd>Open queue</dd>
          </div>
          <div class="shortcuts__row">
            <dt>
              <kbd class="kbd">C</kbd>
            </dt>
            <dd>Open calendar</dd>
          </div>
          <div class="shortcuts__row">
            <dt>
              <kbd class="kbd">?</kbd>
            </dt>
            <dd>Show this list</dd>
          </div>
          <div class="shortcuts__row">
            <dt>
              <kbd class="kbd">Esc</kbd>
            </dt>
            <dd>Close dialog / cancel</dd>
          </div>
          <div class="shortcuts__row">
            <dt>
              <kbd class="kbd">F</kbd>
            </dt>
            <dd>Filter failed queue</dd>
          </div>
          <div class="shortcuts__row">
            <dt>
              <kbd class="kbd">A</kbd>
            </dt>
            <dd>Add a title</dd>
          </div>
        </dl>
        <div class="shortcuts__switch">
          <label class="shortcuts__label">
            <input type="checkbox" data-shortcuts-switch aria-describedby="shortcuts-switch-hint" /> Use single-key
            shortcuts
          </label>
          <p class="form__hint" id="shortcuts-switch-hint">
            Kept in this browser. When off, only Esc still works.
          </p>
        </div>
        <a class="shortcuts__help" href="/help#keyboard">
          Help
        </a>
        <form method="dialog" class="shortcuts__close">
          <button class="button">Close</button>
        </form>
      </dialog>

      <dialog
        class="confirm-dialog"
        id="confirm-dialog"
        data-confirm-dialog
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="confirm-text"
        aria-describedby="confirm-detail"
      >
        <h2 class="confirm__text" id="confirm-text"></h2>
        <div class="confirm__detail" id="confirm-detail" data-confirm-body hidden></div>
        <div class="confirm-dialog__actions">
          <button type="button" class="button button--ghost" data-confirm-cancel>
            Cancel
          </button>
          <span data-confirm-slot></span>
        </div>
      </dialog>
    </div>,
  );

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
  /** The line above the heading; an empty one leaves it out. */
  readonly kicker?: string;
  readonly status?: number;
}): Response {
  const appName = options.appName ?? "Cevarr";
  const kicker = options.kicker ?? "Self-hosted media desk";
  const bodyHtml = asString(
    <div class="auth">
      <main class="auth__panel" id="content" tabindex={-1}>
        <div class="auth__brand">
          <span class="brand__mark" aria-hidden="true"></span>
          <span>{escapeHtml(appName)}</span>
        </div>
        {kicker === "" ? undefined : <p class="auth__kicker">{escapeHtml(kicker)}</p>}
        <h1 class="auth__title">{escapeHtml(options.title)}</h1>
        {options.body}
      </main>
      <p class="auth__footer">Runs locally. Indexers and TMDB are external services you configure.</p>
    </div>,
  );
  return new Response(
    documentPage({
      title: options.title,
      appName,
      bodyClass: "auth-body",
      body: bodyHtml,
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
