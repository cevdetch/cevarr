/* eslint-disable typescript/no-deprecated -- trusted same-origin form parsing */
import type { AnyElysia, Elysia } from "elysia";
import type { Database } from "bun:sqlite";
import type { Logger } from "../logging";
import { redirectTo } from "../errors";
import { clientAddress } from "./client-address";
import type { TrustedProxies } from "./client-address";
import { MIN_PASSWORD_LENGTH } from "./passwords";
import { loginRateLimiter } from "./rate-limiter";
import { parseSessionId, setSessionCookies } from "./sessions";
import { SignInUnavailableError } from "./sign-in";
import { composeLineNote } from "../../ui/compose-line";
import { authPage } from "../../ui/layout";
import { asString, escapeHtml } from "../../ui/html";

export interface AuthRoutesDeps {
  readonly db: Readonly<Database>;
  readonly databasePath: string;
  readonly logger: Logger;
  readonly appName?: string;
  readonly trustedProxies?: TrustedProxies;
  readonly availableModules: readonly {
    readonly id: string;
    readonly name: string;
    readonly offByDefault?: boolean;
  }[];
  readonly currentModules: () => readonly string[];
  /** The variable that chose the modules; setup then only shows them. */
  readonly modulesSetBy?: string | null;
  /** The COMPOSE_PROFILES that fit the modules chosen in setup; null when there is no need. */
  readonly suggestedProfiles?: () => readonly string[] | null;
  /** Names of modules that were chosen in setup and start with the next start of Cevarr. */
  readonly waitingModules?: () => readonly string[];
  readonly writeModules: (modules: readonly string[]) => void;
  readonly setupRequired: () => boolean;
  readonly createAdmin: (
    username: string,
    password: string,
  ) => Promise<{ readonly sessionId: string; readonly csrfToken: string }>;
  /** Rejects with a SignInUnavailableError when the password could not be checked. */
  readonly authenticate: (username: string, password: string) => Promise<string | null>;
  readonly createSession: (userId: string) => {
    readonly sessionId: string;
    readonly csrfToken: string;
  };
  readonly destroySession: (sessionId: string) => void;
}

function formValue(form: { readonly get: (name: string) => unknown }, name: string): string {
  const value = form.get(name);
  if (value === null || typeof value !== "string") {
    return "";
  }
  return value;
}

function moduleSelection(deps: AuthRoutesDeps, selected: readonly string[]): string {
  const setBy = deps.modulesSetBy ?? null;
  if (setBy !== null) {
    const names = deps.availableModules.filter((module) => selected.includes(module.id)).map((module) => module.name);
    return asString(
      <div class="form__field">
        <p class="form__label">Modules</p>
        <p>{escapeHtml(names.join(", "))}</p>
        <p class="form__hint">
          Chosen with <code>{setBy}</code>. Queue, history and settings are always available.
        </p>
      </div>,
    );
  }
  return asString(
    <fieldset class="form__field">
      <legend class="form__label">Modules</legend>
      <p class="form__hint">Choose the media areas to mount. Queue, history and settings are always available.</p>
      <div class="form__choices">
        {deps.availableModules.map((module) =>
          asString(
            <label class="checkbox">
              <input
                type="checkbox"
                name="modules"
                value={module.id}
                checked={selected.includes(module.id) ? true : undefined}
              />
              <span>{escapeHtml(module.name)}</span>
            </label>,
          ),
        )}
      </div>
    </fieldset>,
  );
}

function initialModules(deps: AuthRoutesDeps): readonly string[] {
  const current = deps.currentModules();
  if (current.length > 0) {
    return current;
  }
  return deps.availableModules.filter((module) => module.offByDefault !== true).map((module) => module.id);
}

function recoveryNote(databasePath: string, lead: string): string {
  return asString(
    <div class="auth__note" id="password-recovery" aria-labelledby="password-recovery-title">
      <p class="auth__note__title" id="password-recovery-title">
        If you lose the password
      </p>
      <p class="auth__note__text">
        Set a new one with this command where Cevarr runs. In Docker, put <code>docker compose exec cevarr</code> before
        it.
      </p>
      <code class="auth__note__path">./cevarr reset-password</code>
      <p class="auth__note__text">
        {escapeHtml(lead)} Stop Cevarr, copy the file somewhere safe, then start it again. Restoring the copy brings
        back everything in it; changes saved after the copy are lost. The copy holds saved credentials, so keep it
        private.
      </p>
      <p class="auth__note__label">Database file</p>
      <code class="auth__note__path">{escapeHtml(databasePath)}</code>
    </div>,
  );
}

function credentialsForm(options: {
  readonly action: string;
  readonly submitLabel: string;
  readonly username?: string;
  readonly autocomplete: "username" | "current-password" | "new-password";
  readonly error?: string;
  readonly hint?: string;
  readonly recoveryHtml?: string;
  readonly modulesHtml?: string;
}): string {
  const describedBy = [
    options.hint === undefined ? "" : "password-hint",
    options.recoveryHtml === undefined ? "" : "password-recovery",
  ]
    .filter((value) => value !== "")
    .join(" ");
  return asString(
    <form method="post" action={options.action} class="form">
      {options.error === undefined ? undefined : (
        <p class="form__error" role="alert">
          {escapeHtml(options.error)}
        </p>
      )}
      <div class="form__field">
        <label class="form__label" for="username">
          Username
        </label>
        <input
          id="username"
          name="username"
          class="form__control"
          autocomplete="username"
          value={options.username ?? ""}
          required
          autofocus
        />
      </div>
      <div class="form__field">
        <label class="form__label" for="password">
          Password
        </label>
        <input
          id="password"
          name="password"
          type="password"
          class="form__control"
          autocomplete={options.autocomplete}
          aria-describedby={describedBy === "" ? undefined : describedBy}
          required
        />
        {options.hint === undefined ? undefined : (
          <p class="form__hint" id="password-hint">
            {escapeHtml(options.hint)}
          </p>
        )}
        {options.recoveryHtml ?? ""}
      </div>
      {options.modulesHtml ?? ""}
      <div class="form__actions">
        <button type="submit" class="button button--primary">
          {escapeHtml(options.submitLabel)}
        </button>
      </div>
    </form>,
  );
}

/** The account that signed in, or the page that says why there is none. */
async function checkLogin(
  deps: AuthRoutesDeps,
  { username, password, address }: { readonly username: string; readonly password: string; readonly address: string },
): Promise<{ readonly userId: string } | Response> {
  function refuse(status: 401 | 503, error: string): Response {
    return authPage({
      title: "Log in",
      kicker: "",
      appName: deps.appName,
      status,
      body: credentialsForm({
        action: "/login",
        submitLabel: "Log in",
        username,
        autocomplete: "current-password",
        error,
      }),
    });
  }
  try {
    const userId = await deps.authenticate(username, password);
    if (userId !== null) {
      return { userId };
    }
  } catch (error) {
    if (error instanceof SignInUnavailableError) {
      return refuse(503, error.message);
    }
    throw error;
  }
  deps.logger.warn("login failed", { address });
  return refuse(401, "Invalid username or password.");
}

export function withAuthRoutes(app: Elysia, deps: AuthRoutesDeps): AnyElysia {
  const passwordHint = "Use at least eight characters.";
  const setupRecovery = recoveryNote(deps.databasePath, "After you create the admin, back up this file.");
  return app
    .get("/setup", (): Response => {
      if (!deps.setupRequired()) {
        return redirectTo("/login");
      }
      const selected = initialModules(deps);
      return authPage({
        title: "Set up Cevarr",
        kicker: "First run",
        appName: deps.appName,
        body: asString(
          <>
            <p class="auth__footer" style="text-align:left;margin-bottom:1.25rem">
              Create the single administrator account. It is stored locally; Cevarr does not call home.
            </p>
            {credentialsForm({
              action: "/setup",
              submitLabel: "Create admin",
              autocomplete: "new-password",
              hint: passwordHint,
              recoveryHtml: setupRecovery,
              modulesHtml: moduleSelection(deps, selected),
            })}
          </>,
        ),
      });
    })
    .post("/setup", async ({ request }): Promise<Response> => {
      if (!deps.setupRequired()) {
        return redirectTo("/login");
      }
      const form = await request.formData();
      const username = formValue(form, "username").trim();
      const password = formValue(form, "password");
      const availableIds = new Set(deps.availableModules.map((module) => module.id));
      const fixed = (deps.modulesSetBy ?? null) !== null;
      const chosen = fixed ? deps.currentModules() : form.getAll("modules");
      const selected = chosen
        .filter((value): value is string => typeof value === "string")
        .filter((value) => availableIds.has(value));
      const selectedUnique = [...new Set(selected)];

      if (username === "" || password.length < MIN_PASSWORD_LENGTH) {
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
            hint: passwordHint,
            recoveryHtml: setupRecovery,
            modulesHtml: moduleSelection(deps, selectedUnique),
          }),
        });
      }

      if (selectedUnique.length === 0) {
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
            error: "Select at least one module.",
            hint: passwordHint,
            recoveryHtml: setupRecovery,
            modulesHtml: moduleSelection(deps, selectedUnique),
          }),
        });
      }

      try {
        deps.writeModules(selectedUnique);
      } catch (error) {
        deps.logger.error("failed to write module config", { error });
        return authPage({
          title: "Set up Cevarr",
          kicker: "First run",
          appName: deps.appName,
          status: 500,
          body: credentialsForm({
            action: "/setup",
            submitLabel: "Try again",
            username,
            autocomplete: "new-password",
            error: "The module configuration could not be saved. Check the data directory.",
            hint: passwordHint,
            recoveryHtml: setupRecovery,
            modulesHtml: moduleSelection(deps, selectedUnique),
          }),
        });
      }

      let created;
      try {
        created = await deps.createAdmin(username, password);
      } catch (error) {
        if (deps.setupRequired()) {
          throw error;
        }
        return redirectTo("/login");
      }
      deps.logger.info("admin created", { username, modules: selectedUnique });
      return setSessionCookies(redirectTo("/setup/complete"), request, created);
    })
    .get("/setup/complete", (): Response => {
      if (deps.setupRequired()) {
        return redirectTo("/setup");
      }
      const profiles = deps.suggestedProfiles?.() ?? null;
      const waiting = deps.waitingModules?.() ?? [];
      return authPage({
        title: "Admin created",
        kicker: "Setup complete",
        appName: deps.appName,
        body: asString(
          <>
            <p class="auth__intro">The admin account is ready. One last thing before the dashboard:</p>
            {recoveryNote(deps.databasePath, "Back up this file now.")}
            {profiles === null ? undefined : (
              <div class="auth__note mt-4">
                <p class="auth__note__title">Services for your modules</p>
                {composeLineNote(profiles)}
              </div>
            )}
            {waiting.length === 0 ? undefined : (
              <div class="auth__note mt-4">
                <p class="auth__note__title">Restart Cevarr once</p>
                <p class="auth__note__text">{escapeHtml(waiting.join(", "))} starts after a restart.</p>
              </div>
            )}
            <div class="form__actions mt-4">
              <a class="button button--primary" href="/">
                Open the dashboard
              </a>
            </div>
          </>,
        ),
      });
    })
    .get("/login", ({ request, server }): Response => {
      if (deps.setupRequired()) {
        return redirectTo("/setup");
      }
      const address = clientAddress(server, request, deps.trustedProxies);
      const limited = loginRateLimiter.isLimited(address);
      return authPage({
        title: "Log in",
        kicker: "",
        appName: deps.appName,
        status: limited ? 429 : 200,
        body: credentialsForm({
          action: "/login",
          submitLabel: "Log in",
          autocomplete: "current-password",
          error: limited ? "Too many attempts. Try again in 15 minutes." : undefined,
        }),
      });
    })
    .post("/login", async ({ request, server }): Promise<Response> => {
      if (deps.setupRequired()) {
        return redirectTo("/setup");
      }
      const address = clientAddress(server, request, deps.trustedProxies);
      const form = await request.formData();
      const username = formValue(form, "username").trim();
      const password = formValue(form, "password");
      if (!loginRateLimiter.take(address)) {
        return authPage({
          title: "Log in",
          kicker: "",
          appName: deps.appName,
          status: 429,
          body: credentialsForm({
            action: "/login",
            submitLabel: "Log in",
            autocomplete: "current-password",
            error: "Too many attempts. Try again in 15 minutes.",
          }),
        });
      }
      const checked = await checkLogin(deps, { username, password, address });
      if (checked instanceof Response) {
        return checked;
      }
      loginRateLimiter.clear(address);
      return setSessionCookies(redirectTo("/"), request, deps.createSession(checked.userId));
    })
    .post("/logout", ({ request }): Response => {
      const sessionId = parseSessionId(request.headers.get("cookie"));
      if (sessionId !== undefined) {
        deps.destroySession(sessionId);
      }
      return setSessionCookies(redirectTo("/login"), request, null);
    });
}
