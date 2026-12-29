import { asString, escapeHtml } from "./html";

/** The line for the .env file of the Compose stack. */
export function composeLineNote(profiles: readonly string[]): string {
  return asString(
    <>
      <p class="form__hint">
        With Docker Compose, one line in <code>.env</code> chooses these modules and starts what
        they need. Swap a service for another one you prefer, then run{" "}
        <code>docker compose up -d</code>.
      </p>
      <code class="auth__note__path">COMPOSE_PROFILES={escapeHtml(profiles.join(","))}</code>
    </>,
  );
}
