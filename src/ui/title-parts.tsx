import { asString, escapeHtml, timeElement } from "./html";

/** One fact of a title page; without a value there is nothing to show. */
export function fact(
  label: string,
  value: string | null | undefined,
  options: { readonly mono?: boolean } = {},
): string {
  if (value === null || value === undefined || value === "") {
    return "";
  }
  return asString(
    <>
      <span class="facts__label">{label}</span>
      <span class={options.mono === true ? "facts__value mono" : "facts__value"}>{escapeHtml(value)}</span>
    </>,
  );
}

export function dateFact(label: string, value: string | null | undefined): string {
  if (value === null || value === undefined || value === "") {
    return "";
  }
  return asString(
    <>
      <span class="facts__label">{label}</span>
      <span class="facts__value">{timeElement(value)}</span>
    </>,
  );
}

/** The facts that are seldom needed, folded away below the others. */
export function foldedFacts(...facts: readonly string[]): string {
  return asString(
    <details class="facts-more">
      <summary>More details</summary>
      <div class="facts">{facts.join("")}</div>
    </details>,
  );
}

/** The actions of a title that are seldom needed, folded away beside the others. */
export function moreMenu(...actions: readonly string[]): string {
  return asString(
    <details class="more">
      <summary class="button button--ghost">More</summary>
      <div class="more__actions">{actions.join("")}</div>
    </details>,
  );
}

/** A button of the menu that sends a form. */
export function menuForm(action: string, label: string): string {
  return asString(
    <form method="post" action={action}>
      <button type="submit" class="button">
        {label}
      </button>
    </form>,
  );
}

export function menuLink(href: string, label: string, options: { readonly danger?: boolean } = {}): string {
  return asString(
    <a href={href} class={options.danger === true ? "button button--danger-ghost" : "button"}>
      {label}
    </a>,
  );
}
