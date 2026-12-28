/* eslint-disable typescript/no-deprecated -- trusted same-origin form parsing */
import type { AnyElysia, Elysia } from "elysia";
import { changePassword, endSessions } from "../../core/auth/account";
import { createAuthService } from "../../core/auth/auth";
import { clientAddress } from "../../core/auth/client-address";
import { MIN_PASSWORD_LENGTH } from "../../core/auth/passwords";
import { loginRateLimiter } from "../../core/auth/rate-limiter";
import { parseSessionId, setSessionCookies } from "../../core/auth/sessions";
import { redirectTo } from "../../core/errors";
import { redirectWithFlash } from "../flash";
import { formValue, page } from "./responses";
import { settingsPage } from "./settings";
import type { SettingsRoutesDeps } from "./settings-routes";

function rejected(deps: SettingsRoutesDeps, status: 400 | 429, error: string): Response {
  const body = settingsPage({
    section: "account",
    settings: deps.settings,
    modules: deps.modules ?? [],
    db: deps.db,
    logger: deps.logger,
    silent: deps.downloadsService.silentClients(),
    attempt: { error, values: {} },
  });
  return page(deps, body, "Settings", "/settings", status, "Wiring, sources and standards");
}

export function withAccountRoutes(app: AnyElysia, deps: SettingsRoutesDeps): AnyElysia {
  const auth = createAuthService();
  const userOf = (request: Request): string | null => {
    const sessionId = parseSessionId(request.headers.get("cookie"));
    return sessionId === undefined ? null : (auth.getSession(deps.db, sessionId)?.userId ?? null);
  };
  return (app as Elysia)
    .post("/settings/account/password", async ({ request, server }): Promise<Response> => {
      const userId = userOf(request);
      if (userId === null) {
        return redirectTo("/login");
      }
      const address = clientAddress(server, request);
      if (loginRateLimiter.isLimited(address)) {
        return rejected(deps, 429, "Too many attempts. Try again in 15 minutes.");
      }
      const form = await request.formData();
      const next = formValue(form, "newPassword") ?? "";
      if (next.length < MIN_PASSWORD_LENGTH) {
        return rejected(deps, 400, "Enter a new password of at least eight characters.");
      }
      if (next !== formValue(form, "repeatPassword")) {
        return rejected(deps, 400, "The two new passwords are not the same.");
      }
      const current = formValue(form, "currentPassword") ?? "";
      const session = await changePassword(deps.db, userId, { current, next });
      if (session === null) {
        loginRateLimiter.recordFailure(address);
        return rejected(deps, 400, "The current password is wrong.");
      }
      loginRateLimiter.recordSuccess(address);
      deps.logger.info("password changed", {});
      const response = redirectWithFlash("/settings?section=account", {
        type: "success",
        message: "Password changed. Every other device is logged out.",
      });
      return setSessionCookies(response, request, session);
    })
    .post("/settings/account/logout", ({ request }): Response => {
      const userId = userOf(request);
      if (userId !== null) {
        endSessions(deps.db, userId);
        deps.logger.info("all sessions ended", {});
      }
      return setSessionCookies(redirectTo("/login"), request, null);
    });
}
