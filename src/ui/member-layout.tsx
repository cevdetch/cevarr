import { readCoreSettings } from "../core/core-settings";
import type { SettingsService } from "../core/settings";
import { sourceNotice } from "./credits";
import { asString, escapeHtml } from "./html";
import { documentPage, logoutButton, themeToggle } from "./layout";

const MEMBER_NAV = [
  { href: "/requests", label: "Requests" },
  { href: "/account", label: "Account" },
] as const;

export interface MemberPageOptions {
  readonly title: string;
  /** The entry of the navigation the page belongs to. */
  readonly active: (typeof MEMBER_NAV)[number]["href"];
  readonly settings: SettingsService;
  readonly status?: number;
}

/** A page for members: no library navigation, search or settings, which they cannot open. */
export function memberPage(body: string, options: MemberPageOptions): Response {
  const { title, active, settings, status } = options;
  const { appName } = readCoreSettings(settings);
  const bodyHtml = asString(
    <div class="member-shell">
      <header class="topbar">
        <a class="brand" href="/" aria-label={`${escapeHtml(appName)} start page`}>
          <img class="brand__mark" src="/img/icon.svg" alt="" width="16" height="16" />
          <span class="brand__name">{escapeHtml(appName)}</span>
        </a>
        <nav class="member-nav" aria-label="Main">
          {MEMBER_NAV.map(({ href, label }) =>
            asString(
              <a class="member-nav__link" href={href} aria-current={href === active ? "page" : undefined}>
                {label}
              </a>,
            ),
          ).join("")}
        </nav>
        <div class="topbar__actions">
          {themeToggle()}
          {logoutButton()}
        </div>
      </header>
      <main class="content" id="content" tabindex={-1}>
        <header class="page-head">
          <h1 class="page-head__title">{escapeHtml(title)}</h1>
        </header>
        <div class="page">
          {body}
          {sourceNotice()}
        </div>
      </main>
    </div>,
  );
  return new Response(documentPage({ title, appName, bodyClass: "shell-body", body: bodyHtml }), {
    status: status ?? 200,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      vary: "Cookie",
    },
  });
}
