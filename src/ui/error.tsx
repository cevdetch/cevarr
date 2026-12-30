import { asString, escapeHtml } from "./html";

export function errorPage(title: string, message: string, status: number): string {
  const body = asString(
    <main class="auth" id="content" tabindex="-1">
      <div class="auth__panel">
        <div class="auth__brand">
          <img class="brand__mark" src="/img/icon.svg" alt="" width="16" height="16" />
          <span>Cevarr</span>
        </div>
        <h1 class="auth__title">{escapeHtml(title)}</h1>
        <p class="error-message">{escapeHtml(message)}</p>
        <div class="form__actions">
          <a href="/" class="button button--primary">
            {status === 403 ? "Back to the start page" : "Back to dashboard"}
          </a>
        </div>
        <p class="error-code">Error {String(status)}</p>
      </div>
    </main>,
  );
  return `<!DOCTYPE html>
<html lang="en" data-color-scheme="dark">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta name="color-scheme" content="dark light" />
  <title>${escapeHtml(title)} — Cevarr</title>
  <link rel="stylesheet" href="/css/app.css" />
  <script src="/js/theme.js"></script>
</head>
<body class="auth-body">
  <a href="#content" class="skip-link">Skip to content</a>
  ${body}
</body>
</html>`;
}
