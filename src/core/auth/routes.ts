import type { Elysia, AnyElysia } from "elysia";
import type { Database } from "bun:sqlite";
import type { Logger } from "../logging";
import { redirectTo } from "../errors";
import { loginRateLimiter } from "./rate-limiter";
import { authPage } from "../../ui/layout";
import { escapeHtml } from "../../ui/html";

export interface AuthRoutesDeps {
  readonly db: Readonly<Database>;
  readonly logger: Logger;
  readonly appName?: string;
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

function formValue(form: { readonly get: (name: string) => unknown }, name: string): string {
  const value = form.get(name);
  if (value === null || typeof value !== "string") {
    return "";
  }
  return value;
}

const COOKIE_OPTIONS = `Path=/; HttpOnly; SameSite=Lax; Max-Age=${30 * 24 * 60 * 60}`;

function credentialsForm(options: {
  readonly action: string;
  readonly submitLabel: string;
  readonly username?: string;
  readonly autocomplete: "username" | "current-password" | "new-password";
  readonly error?: string;
  readonly hint?: string;
}): string {
  return `<form method="post" action="${escapeHtml(options.action)}" class="form">
    ${
      options.error === undefined
        ? ""
        : `<p class="form__error" role="alert">${escapeHtml(options.error)}</p>`
    }
    <div class="form__field">
      <label class="form__label" for="username">Username</label>
      <input
        id="username"
        name="username"
        class="form__control"
        autocomplete="username"
        value="${escapeHtml(options.username ?? "")}"
        required
        autofocus
      />
    </div>
    <div class="form__field">
      <label class="form__label" for="password">Password</label>
      <input
        id="password"
        name="password"
        type="password"
        class="form__control"
        autocomplete="${options.autocomplete}"
        required
      />
      ${options.hint === undefined ? "" : `<p class="form__hint">${escapeHtml(options.hint)}</p>`}
    </div>
    <div class="form__actions">
      <button type="submit" class="button button--primary">${escapeHtml(options.submitLabel)}</button>
    </div>
  </form>`;
}

export function withAuthRoutes(app: Elysia, deps: AuthRoutesDeps): AnyElysia {
  return app
    .get("/setup", (): Response => {
      if (!deps.setupRequired()) {
        return redirectTo("/login");
      }
      return authPage({
        title: "Set up Cevarr",
        kicker: "First run",
        appName: deps.appName,
        body: `<p class="auth__footer" style="text-align:left;margin-bottom:1.25rem">
          Create the single administrator account. It is stored locally; Cevarr does not
          call home.
        </p>${credentialsForm({
          action: "/setup",
          submitLabel: "Create admin",
          autocomplete: "new-password",
          hint: "Use at least eight characters. There is no password reset; keep it safe.",
        })}`,
      });
    })
    .post("/setup", async ({ request }): Promise<Response> => {
      if (!deps.setupRequired()) {
        return redirectTo("/login");
      }
      const form = await request.formData();
      const username = formValue(form, "username").trim();
      const password = formValue(form, "password");
      if (username === "" || password.length < 8) {
        return authPage({
          title: "Set up Cevarr",
          kicker: "First run",
          appName: deps.appName,
          status: 400,
          body: credentialsForm({
            action: "/setup",
            submitLabel: "Create admin",
            username,
            autocomplete: "new-password",
            error: "Enter a username and a password of at least eight characters.",
            hint: "Use at least eight characters. There is no password reset; keep it safe.",
          }),
        });
      }
      const { sessionId, csrfToken } = await deps.createAdmin(username, password);
      deps.logger.info("admin created", { username });
      const response = redirectTo("/");
      response.headers.set("Set-Cookie", `cevarr_session=${sessionId}; ${COOKIE_OPTIONS}`);
      response.headers.append("Set-Cookie", `cevarr_csrf=${csrfToken}; ${COOKIE_OPTIONS}`);
      return response;
    })
    .get("/login", (): Response => {
      if (deps.setupRequired()) {
        return redirectTo("/setup");
      }
      const limited = loginRateLimiter.isLimited("unknown");
      return authPage({
        title: "Log in",
        kicker: "Return to the darkroom",
        appName: deps.appName,
        status: limited ? 429 : 200,
        body: credentialsForm({
          action: "/login",
          submitLabel: "Log in",
          autocomplete: "current-password",
          error: limited ? "Too many attempts. Wait a minute and try again." : undefined,
        }),
      });
    })
    .post("/login", async ({ request }): Promise<Response> => {
      if (deps.setupRequired()) {
        return redirectTo("/setup");
      }
      const ip = "unknown";
      if (loginRateLimiter.isLimited(ip)) {
        return authPage({
          title: "Log in",
          kicker: "Return to the darkroom",
          appName: deps.appName,
          status: 429,
          body: credentialsForm({
            action: "/login",
            submitLabel: "Log in",
            autocomplete: "current-password",
            error: "Too many attempts. Wait a minute and try again.",
          }),
        });
      }
      const form = await request.formData();
      const username = formValue(form, "username").trim();
      const password = formValue(form, "password");
      const userId = await deps.authenticate(username, password);
      if (userId === null) {
        loginRateLimiter.recordFailure(ip);
        return authPage({
          title: "Log in",
          kicker: "Return to the darkroom",
          appName: deps.appName,
          status: 401,
          body: credentialsForm({
            action: "/login",
            submitLabel: "Log in",
            username,
            autocomplete: "current-password",
            error: "Invalid username or password.",
          }),
        });
      }
      loginRateLimiter.recordSuccess(ip);
      const { sessionId, csrfToken } = deps.createSession(userId);
      const response = redirectTo("/");
      response.headers.set("Set-Cookie", `cevarr_session=${sessionId}; ${COOKIE_OPTIONS}`);
      response.headers.append("Set-Cookie", `cevarr_csrf=${csrfToken}; ${COOKIE_OPTIONS}`);
      return response;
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
