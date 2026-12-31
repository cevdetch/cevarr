import { asString, escapeHtml } from "../html";

/** A rejected add: the reason, and what was typed. */
export interface AddAttempt {
  readonly error: string;
  readonly values: Readonly<Record<string, string>>;
}

/** The add form below a list, open while the list is empty or after a rejected add. */
export function addPanel(options: {
  readonly label: string;
  readonly empty: boolean;
  readonly attempt: AddAttempt | undefined;
  readonly form: string;
}): string {
  const { label, empty, attempt, form } = options;
  return asString(
    <details class="settings-add mt-4" open={empty || attempt !== undefined}>
      <summary class="button settings-add__toggle">{label}</summary>
      {attempt === undefined ? (
        ""
      ) : (
        <p class="form__error mt-4" role="alert">
          {escapeHtml(attempt.error)}
        </p>
      )}
      {form}
    </details>,
  );
}

export function typed(attempt: AddAttempt | undefined, name: string): string {
  return escapeHtml(attempt?.values[name] ?? "");
}
