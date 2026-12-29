import { readCoreSettings } from "../core/core-settings";
import type { SettingsService } from "../core/settings";
import { asString, escapeHtml } from "./html";
import { documentPage, logoutButton, themeToggle } from "./layout";

export interface MemberPageOptions {
  readonly title: string;
  readonly settings: SettingsService;
  readonly status?: number;
}

/** A page for members: no library navigation, search or settings, which they cannot open. */
export function memberPage(body: string, options: MemberPageOptions): Response {
  const { title, settings, status } = options;
  const { appName } = readCoreSettings(settings);
  const bodyHtml = asString(
    <div class="member-shell">
      <header class="topbar">
        <a class="brand" href="/" aria-label={`${escapeHtml(appName)} start page`}>
          <span class="brand__mark" aria-hidden="true"></span>
          <span class="brand__name">{escapeHtml(appName)}</span>
        </a>
        <div class="topbar__actions">
          {themeToggle()}
          {logoutButton()}
        </div>
      </header>
      <main class="content" id="content" tabindex={-1}>
        <header class="page-head">
          <h1 class="page-head__title">{escapeHtml(title)}</h1>
        </header>
        <div class="page">{body}</div>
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
