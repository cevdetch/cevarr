import { asString, escapeHtml } from "../html";
import { formValue } from "./responses";

const MIN_CHOICES = 3;
const ORDINALS = ["First", "Second", "Third"];

export interface Choice {
  readonly value: string;
  readonly label: string;
}

/** One list per chosen value, best first, with a free one behind them. */
export function orderedChoices(options: {
  /** Start of the field names; a number follows. */
  readonly field: string;
  /** Start of the element ids; a number follows. */
  readonly id: string;
  /** What is chosen, as in "First choice". */
  readonly noun: string;
  /** What an empty first list means. */
  readonly nothing: string;
  readonly choices: readonly Choice[];
  readonly chosen: readonly string[];
}): readonly string[] {
  const { field, id: idStart, noun, nothing, choices, chosen } = options;
  const count = Math.max(MIN_CHOICES, chosen.length + 1);
  return Array.from({ length: count }, (_, index): string => {
    const id = `${idStart}-${String(index)}`;
    const entries = choices.map(({ value, label }): string =>
      asString(
        <option value={escapeHtml(value)} selected={value === chosen[index] ? true : undefined}>
          {escapeHtml(label)}
        </option>,
      ),
    );
    return asString(
      <div class="form__field">
        <label class="form__label" for={id}>
          {`${ORDINALS[index] ?? `${String(index + 1)}th`} ${noun}`}
        </label>
        <select id={id} name={`${field}_${String(index)}`} class="form__control">
          <option value="">{index === 0 ? nothing : "None"}</option>
          {entries}
        </select>
      </div>,
    );
  });
}

/** The chosen values, best first. A form without the fields keeps the stored ones. */
export function readOrderedChoices(
  form: { readonly get: (name: string) => unknown },
  options: {
    readonly field: string;
    readonly choices: readonly Choice[];
    readonly stored: readonly string[];
  },
): readonly string[] {
  const { field, choices, stored } = options;
  if (formValue(form, `${field}_0`) === null) {
    return stored;
  }
  const known = new Set(choices.map(({ value }) => value));
  const chosen = new Set<string>();
  for (let index = 0; ; index += 1) {
    const value = formValue(form, `${field}_${String(index)}`);
    if (value === null) {
      return [...chosen];
    }
    if (known.has(value)) {
      chosen.add(value);
    }
  }
}
