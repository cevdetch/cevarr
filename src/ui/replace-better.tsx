import { asString, escapeHtml } from "./html";
import { librarySectionHead } from "./library-views";

export interface ReplaceBetterPageOptions {
  readonly heading: string;
  readonly releaseTitle: string;
  readonly reason: string;
  /** Where the choice is posted, with what the refused form carried. */
  readonly action: string;
  readonly fields: readonly (readonly [string, string])[];
  /** Nothing can be imported without the tick. */
  readonly required: boolean;
  readonly backHref: string;
  readonly backLabel: string;
}

/** Asks before an import by hand that would put worse files in the place of better ones. */
export function replaceBetterPage(options: ReplaceBetterPageOptions): string {
  const { heading, releaseTitle, reason, action, fields, required, backHref, backLabel } = options;
  return asString(
    <article class="card">
      {librarySectionHead(heading)}
      <p class="confirm__text mt-4">{escapeHtml(releaseTitle)}</p>
      <p class="mt-4">{escapeHtml(reason)}.</p>
      <p>
        {required
          ? "Tick the box to import it anyway. The better files are deleted."
          : "Without the tick they are left out and the others are imported. With it, the better files are deleted."}
      </p>
      <form method="post" action={escapeHtml(action)} class="form mt-4">
        {fields.map(([name, value]) =>
          asString(<input name={escapeHtml(name)} value={escapeHtml(value)} type="hidden" />),
        )}
        <input name="asked" value="1" type="hidden" />
        <label class="checkbox">
          <input name="replaceBetter" type="checkbox" required={required ? true : undefined} />
          <span>Replace the better file</span>
        </label>
        <div class="form__actions">
          <a href={escapeHtml(backHref)} class="button button--ghost">
            {backLabel}
          </a>
          <button type="submit" class="button button--primary">
            Import
          </button>
        </div>
      </form>
    </article>,
  );
}
