import type { Elysia, AnyElysia } from "elysia";
import type { Database } from "bun:sqlite";
import type { Logger } from "../logging";
import { HttpError, redirectTo } from "../errors";
import { loginRateLimiter } from "./rate-limiter";

export interface AuthRoutesDeps {
  readonly db: Readonly<Database>;
  readonly logger: Logger;
  readonly setupRequired: () => boolean;
  readonly createAdmin: (
    username: string,
    password: string,
  ) => Promise<{ readonly sessionId: string; readonly csrfToken: string }>;
  readonly authenticate: (username: string, password: string) => Promise<string | null>;
  readonly createSession: (userId: string) => {
    readonly sessionId: string;
    readonly csrfToken: string;
  };
}

function formPage(body: string): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Cevarr</title>
  <link rel="stylesheet" href="/css/app.css" />
</head>
<body>
  <a href="#content" class="shell__skip-link">Skip to content</a>

  <div class="shell">
    <header class="shell__topbar">
      <div class="shell__topbar__brand">Cevarr</div>
    </header>

    <aside class="shell__sidebar">
      <nav class="shell__sidebar__nav" aria-label="Main navigation">
        <a href="/setup" class="shell__sidebar__nav-link">Setup</a>
        <a href="/login" class="shell__sidebar__nav-link">Log in</a>
      </nav>
    </aside>

    <main class="shell__content" id="content" style="padding: var(--space-4);">
      ${body}
    </main>
  </div>
</body>
</html>`;
}

function formValue(form: { readonly get: (name: string) => unknown }, name: string): string {
  const value = form.get(name);
  if (value === null || typeof value !== "string") {
    return "";
  }
  return value;
}

const COOKIE_OPTIONS = `Path=/; HttpOnly; SameSite=Lax; Max-Age=${30 * 24 * 60 * 60}`;

export function withAuthRoutes(app: Elysia, deps: AuthRoutesDeps): AnyElysia {
  return app
    .get("/setup", (): Response => {
      if (!deps.setupRequired()) {
        return redirectTo("/login");
      }
      return new Response(
        formPage(
          `<h1 class="shell__content__title">Setup</h1><form method="post" class="form"><div class="form__field"><label class="form__label" for="username">Username</label><input id="username" name="username" class="form__control" required /></div><div class="form__field"><label class="form__label" for="password">Password</label><input id="password" name="password" type="password" class="form__control" required /></div><button type="submit" class="button button--primary">Create admin</button></form>`,
        ),
        {
          status: 200,
          headers: { "content-type": "text/html; charset=utf-8" },
        },
      );
    })
    .post("/setup", async ({ request }): Promise<Response> => {
      if (!deps.setupRequired()) {
        return redirectTo("/login");
      }
      const form = await request.formData();
      const username = formValue(form, "username");
      const password = formValue(form, "password");
      if (username === "" || password === "") {
        throw new HttpError("Username and password are required", 400);
      }
      const { sessionId, csrfToken } = await deps.createAdmin(username, password);
      deps.logger.info("admin created", { username });
      const response = redirectTo("/");
      response.headers.set("Set-Cookie", `cevarr_session=${sessionId}; ${COOKIE_OPTIONS}`);
      response.headers.append("Set-Cookie", `cevarr_csrf=${csrfToken}; ${COOKIE_OPTIONS}`);
      return response;
    })
    .get("/login", (): Response => {
      if (!deps.setupRequired()) {
        const limited = loginRateLimiter.isLimited("unknown");
        return new Response(
          formPage(
            `<h1 class="shell__content__title">Log in</h1><form method="post" class="form"><div class="form__field"><label class="form__label" for="username">Username</label><input id="username" name="username" class="form__control" required /></div><div class="form__field"><label class="form__label" for="password">Password</label><input id="password" name="password" type="password" class="form__control" required /></div>${limited ? `<p class="form__error">Too many login attempts. Try again later.</p>` : ""}<button type="submit" class="button button--primary">Log in</button></form>`,
          ),
          {
            status: limited ? 429 : 200,
            headers: { "content-type": "text/html; charset=utf-8" },
          },
        );
      }
      return redirectTo("/setup");
    })
    .post("/login", async ({ request }): Promise<Response> => {
      if (!deps.setupRequired()) {
        const ip = "unknown";
        if (loginRateLimiter.isLimited(ip)) {
          throw new HttpError("Too many login attempts. Try again later.", 429);
        }
        const form = await request.formData();
        const username = formValue(form, "username");
        const password = formValue(form, "password");
        const userId = await deps.authenticate(username, password);
        if (userId === null) {
          loginRateLimiter.recordFailure(ip);
          throw new HttpError("Invalid username or password", 401);
        }
        loginRateLimiter.recordSuccess(ip);
        const { sessionId, csrfToken } = deps.createSession(userId);
        const response = redirectTo("/");
        response.headers.set("Set-Cookie", `cevarr_session=${sessionId}; ${COOKIE_OPTIONS}`);
        response.headers.append("Set-Cookie", `cevarr_csrf=${csrfToken}; ${COOKIE_OPTIONS}`);
        return response;
      }
      return redirectTo("/setup");
    })
    .post("/logout", (): Response => {
      const response = redirectTo("/login");
      response.headers.append(
        "Set-Cookie",
        "cevarr_session=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0",
      );
      response.headers.append(
        "Set-Cookie",
        "cevarr_csrf=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0",
      );
      return response;
    });
}
