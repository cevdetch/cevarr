import { MIN_PASSWORD_LENGTH } from "../../core/auth/passwords";
import { asString, escapeHtml } from "../html";

function passwordField(options: {
  readonly name: string;
  readonly label: string;
  readonly autocomplete: "current-password" | "new-password";
  readonly hint?: string;
}): string {
  const { name, label, autocomplete, hint } = options;
  return asString(
    <div class="form__field">
      <label class="form__label" for={name}>
        {escapeHtml(label)}
      </label>
      <input
        id={name}
        name={name}
        type="password"
        class="form__control"
        autocomplete={autocomplete}
        minlength={autocomplete === "new-password" ? MIN_PASSWORD_LENGTH : undefined}
        aria-describedby={hint === undefined ? undefined : `${name}-hint`}
        required
      />
      {hint === undefined ? undefined : (
        <p class="form__hint" id={`${name}-hint`}>
          {escapeHtml(hint)}
        </p>
      )}
    </div>,
  );
}

function passwordForm(error?: string): string {
  return asString(
    <form method="post" action="/account/password" class="form">
      {error === undefined ? undefined : (
        <p class="form__error" role="alert">
          {escapeHtml(error)}
        </p>
      )}
      {passwordField({
        name: "currentPassword",
        label: "Current password",
        autocomplete: "current-password",
      })}
      {passwordField({
        name: "newPassword",
        label: "New password",
        autocomplete: "new-password",
        hint: "At least eight characters. Every other device is logged out.",
      })}
      {passwordField({
        name: "repeatPassword",
        label: "New password again",
        autocomplete: "new-password",
      })}
      <div class="form__actions">
        <button type="submit" class="button button--primary">
          Change password
        </button>
      </div>
    </form>,
  );
}

export function accountSettings(error?: string, signsInWithJellyfin = false): string {
  return asString(
    <article class="card">
      <div class="section-head">
        <h2 class="card__title">Account</h2>
      </div>
      {signsInWithJellyfin ? (
        <p>You sign in with your Jellyfin password. To change it, change it in Jellyfin.</p>
      ) : (
        passwordForm(error)
      )}
      <h3 class="card__title mt-4">Log out everywhere</h3>
      <p class="text-muted">Ends every session, this one included.</p>
      <form method="post" action="/account/logout" class="form mt-4">
        <div class="form__actions">
          <button type="submit" class="button">
            Log out everywhere
          </button>
        </div>
      </form>
    </article>,
  );
}
