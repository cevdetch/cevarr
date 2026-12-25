import { asString, escapeHtml } from "./html";
import { librarySectionHead } from "./library-views";

export interface ConfirmImportPageOptions {
  readonly heading: string;
  readonly releaseTitle: string;
  /** Why the files may not be the book. */
  readonly reason: string;
  /** Where the answer is posted, with what the refused form carried. */
  readonly action: string;
  readonly fields: readonly (readonly [string, string])[];
  readonly backHref: string;
  readonly backLabel: string;
}

/** Asks before an import by hand of files that may not be the book. */
export function confirmImportPage(options: ConfirmImportPageOptions): string {
  const { heading, releaseTitle, reason, action, fields, backHref, backLabel } = options;
  return asString(
    <article class="card">
      {librarySectionHead(heading)}
      <p class="confirm__text mt-4">{escapeHtml(releaseTitle)}</p>
      <p class="mt-4">{escapeHtml(reason)}</p>
      <p>Tick the box if you have checked the files and want them imported.</p>
      <form method="post" action={escapeHtml(action)} class="form mt-4">
        {fields.map(([name, value]) =>
          asString(<input name={escapeHtml(name)} value={escapeHtml(value)} type="hidden" />),
        )}
        <label class="checkbox">
          <input name="confirmed" type="checkbox" required={true} />
          <span>Import anyway</span>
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
