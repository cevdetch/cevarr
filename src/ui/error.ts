import { escapeHtml } from "./html";

export function errorPage(title: string, message: string): string {
  return `<!DOCTYPE html>
<html lang="en" data-color-scheme="dark">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta name="color-scheme" content="dark light" />
  <title>${escapeHtml(title)} — Cevarr</title>
  <link rel="stylesheet" href="/css/app.css" />
  <script>(function(){try{var t=localStorage.getItem("cevarr-theme");if(t==="light"||t==="dark"){document.documentElement.dataset.colorScheme=t}}catch(e){}})()</script>
</head>
<body class="auth-body">
  <a href="#content" class="skip-link">Skip to content</a>
  <main class="auth" id="content" tabindex="-1">
    <div class="auth__panel">
      <div class="auth__brand">
        <span class="brand__mark" aria-hidden="true"></span>
        <span>Cevarr</span>
      </div>
      <p class="error-code">Error</p>
      <h1 class="auth__title">${escapeHtml(title)}</h1>
      <p class="error-message">${escapeHtml(message)}</p>
      <div class="form__actions">
        <a href="/" class="button button--primary">Return home</a>
      </div>
    </div>
  </main>
</body>
</html>`;
}
