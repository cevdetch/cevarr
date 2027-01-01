import { LIBRARY_MODULES, libraryFor } from "../core/libraries";
import type { NavEntry, NavGroup } from "../core/modules";
import { asString, cx, escapeHtml } from "./html";
import { icon } from "./icons";

type IconEntry = NavEntry & {
  readonly icon: string;
  /** Shown beside the label, unless nothing waits. */
  readonly waiting?: number;
};

const DASHBOARD: IconEntry = { href: "/", label: "Dashboard", icon: "dashboard" };
const WANTED: IconEntry = { href: "/wanted", label: "Wanted", icon: "wanted" };
const WATCHED: IconEntry = { href: "/watched", label: "Watched", icon: "watched" };
const CALENDAR: IconEntry = { href: "/calendar", label: "Calendar", icon: "calendar" };

const QUEUE: IconEntry = { href: "/queue", label: "Queue", icon: "queue" };

const ACTIVITY_NAV: readonly IconEntry[] = [QUEUE, { href: "/history", label: "History", icon: "history" }];

const SYSTEM_NAV: readonly IconEntry[] = [
  { href: "/scan", label: "Scan", icon: "scan" },
  { href: "/media-servers", label: "Media servers", icon: "server" },
  { href: "/system", label: "Health", icon: "health" },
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
export function addTargetHref(navigation: readonly NavEntry[]): string {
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

function waitingCount(waiting: number, className: string): string | undefined {
  return waiting === 0
    ? undefined
    : asString(
        <span class={className}>
          {String(waiting)}
          <span class="visually-hidden"> waiting</span>
        </span>,
      );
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
        {waitingCount(waiting, "nav__count")}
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

function withIcon(entry: NavEntry): IconEntry {
  return { ...entry, icon: moduleIcon(entry) };
}

/** The library pages of this installation, in library order. */
function librariesIn(nav: readonly NavEntry[]): readonly IconEntry[] {
  return LIBRARY_PATHS.flatMap((path) => nav.filter((entry) => entry.href === path).map((entry) => withIcon(entry)));
}

function requestsEntry(waiting: number): IconEntry {
  return { href: "/requests", label: "Requests", icon: "requests", waiting };
}

/** Library pages keep their library order; other module entries follow the core ones. */
export function renderNav(
  active: string,
  nav: readonly NavEntry[],
  options: { readonly waiting: number | null; readonly showWatched?: boolean },
): string {
  const { waiting, showWatched = false } = options;
  const modules = nav.map((entry) => withIcon(entry));
  const inGroup = (group: NavGroup): readonly IconEntry[] =>
    modules.filter((entry) => (entry.group ?? "library") === group);
  const library = inGroup("library");
  const libraries = librariesIn(nav);
  const others = library.filter((entry) => !LIBRARY_PATHS.includes(entry.href));
  return [
    renderGroup(active, "library", [
      DASHBOARD,
      ...libraries,
      ...(libraries.length > 0 ? [WANTED] : []),
      ...(showWatched ? [WATCHED] : []),
      CALENDAR,
      ...others,
    ]),
    renderGroup(active, "activity", [
      ...ACTIVITY_NAV,
      ...(waiting === null ? [] : [requestsEntry(waiting)]),
      ...inGroup("activity"),
    ]),
    renderGroup(active, "system", [...SYSTEM_NAV, ...inGroup("system")]),
  ].join("");
}

interface Tab {
  readonly entry: IconEntry;
  readonly current: boolean;
}

function renderTab({ entry, current }: Tab): string {
  return asString(
    <li>
      <a
        class={cx("tabbar__link", current && "tabbar__link--current")}
        href={escapeHtml(entry.href)}
        aria-current={current ? "page" : undefined}
      >
        {icon(entry.icon)}
        <span>{escapeHtml(entry.label)}</span>
        {waitingCount(entry.waiting ?? 0, "tabbar__count")}
      </a>
    </li>,
  );
}

/** The bar at the bottom of a phone; its last button opens the whole navigation. */
export function tabBar(active: string, nav: readonly NavEntry[], waiting: number | null): string {
  const libraries = librariesIn(nav);
  const [library] = libraries;
  const plain = (entry: IconEntry): Tab => ({ entry, current: isActive(active, entry.href) });
  const last = waiting === null ? WANTED : requestsEntry(waiting);
  const tabs: readonly Tab[] = [
    plain({ ...DASHBOARD, label: "Home" }),
    ...(library === undefined
      ? []
      : [
          {
            entry: { ...library, label: "Library" },
            current: libraries.some((entry) => isActive(active, entry.href)),
          },
        ]),
    plain(QUEUE),
    ...(library === undefined && waiting === null ? [] : [plain(last)]),
  ];
  const elsewhere = !tabs.some((tab) => tab.current);
  return asString(
    <nav class="tabbar" aria-label="Quick navigation">
      <ul class="tabbar__list">
        {tabs.map((tab) => renderTab(tab))}
        <li>
          <button
            type="button"
            class={cx("tabbar__link", elsewhere && "tabbar__link--current")}
            data-nav-toggle
            aria-controls="site-nav"
            aria-expanded="false"
          >
            {icon("menu")}
            <span>More</span>
          </button>
        </li>
      </ul>
    </nav>,
  );
}

/** Switches between the libraries on a phone, where the bar has one entry for all of them. */
export function libraryStrip(active: string, nav: readonly NavEntry[]): string | undefined {
  const libraries = librariesIn(nav);
  if (libraries.length < 2 || !libraries.some((entry) => isActive(active, entry.href))) {
    return undefined;
  }
  return asString(
    <nav class="library-strip" aria-label="Libraries">
      {libraries.map((entry) =>
        asString(
          <a
            class="library-strip__link"
            href={escapeHtml(entry.href)}
            aria-current={isActive(active, entry.href) ? "page" : undefined}
          >
            {escapeHtml(entry.label)}
          </a>,
        ),
      )}
    </nav>,
  );
}
