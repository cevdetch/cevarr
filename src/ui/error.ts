import { escapeHtml } from "./layout";

export function errorPage(title: string, message: string): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtml(title)} — Cevarr</title>
  <link rel="stylesheet" href="/css/app.css" />
</head>
<body>
  <a href="#content" class="shell__skip-link">Skip to content</a>

  <div class="shell">
    <header class="shell__topbar">
      <div class="shell__topbar__brand">Cevarr</div>
    </header>

    <main class="shell__content" id="content" style="padding: var(--space-4);">
      <h1 class="shell__content__title">${escapeHtml(title)}</h1>
      <p>${escapeHtml(message)}</p>
      <a href="/" class="button button--primary">Return home</a>
    </main>
  </div>
</body>
</html>`;
}
