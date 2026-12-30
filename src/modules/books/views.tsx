import type { BookTitle } from "../../core/books/merge";
import type { BookFormat } from "../../core/books/repository";
import type { ItemStatus } from "../../core/releases/wanted";
import { languageName, LANGUAGES } from "../../core/languages";
import { asString, badge, cx, escapeHtml } from "../../ui/html";
import type { Choice, Choices } from "../../ui/library-choices";
import { formValue } from "../../ui/routes/responses";
import { plainText } from "./plain-text";
import { ORIGINAL_LANGUAGE } from "./settings";

export const FORMATS: readonly BookFormat[] = ["ebook", "audiobook"];

export const FORMAT_NAMES: Readonly<Record<BookFormat, string>> = {
  ebook: "Ebook",
  audiobook: "Audiobook",
};

const ROOT_FOLDERS_HREF = "/settings?section=root-folders";

export function languageLabel(code: string): string {
  return languageName(code) ?? code;
}

/** The two lists of the module: books and authors. */
export function bookTabs(current: "books" | "authors"): string {
  const tabs = [
    { id: "books", href: "/books", label: "Books" },
    { id: "authors", href: "/books/authors", label: "Authors" },
  ];
  return asString(
    <nav class="chips mb-4" aria-label="Books and authors">
      {tabs.map((tab) =>
        asString(
          <a
            class={cx("chip", tab.id === current && "chip--current")}
            href={tab.href}
            aria-current={tab.id === current ? "page" : undefined}
          >
            {tab.label}
          </a>,
        ),
      )}
    </nav>,
  );
}

/** The address of a cover, or null when the book has none. */
export function coverSrc(coverId: number | null): string | null {
  return coverId === null ? null : `/books/covers/${String(coverId)}`;
}

/** A cover served by Cevarr; a plain mark stands in for one that is not there. */
export function cover(coverId: number | null, className: "cover" | "thumb"): string {
  return asString(
    <img
      class={className === "cover" ? "cover cover--book" : "book-thumb"}
      src={coverSrc(coverId ?? 0) ?? ""}
      alt=""
      width={className === "cover" ? "220" : "40"}
      height={className === "cover" ? "330" : "60"}
      loading="lazy"
    />,
  );
}

/** How one format of a book stands, in words. */
export function formatBadge(state: { readonly status: ItemStatus; readonly failed: boolean } | null): string {
  if (state === null) {
    return badge("missing", "Not wanted");
  }
  if (state.failed) {
    return badge("failed", "Download failed");
  }
  const words: Readonly<Record<ItemStatus, string>> = {
    available: "In library",
    downloading: "Downloading",
    wanted: "Wanted",
    upcoming: "Not out yet",
    missing: "Not wanted",
  };
  return badge(state.status, words[state.status]);
}

export function errorLine(message: string | null): string {
  return message === null
    ? ""
    : asString(
        <p class="form__error" role="alert">
          {escapeHtml(message)}
        </p>,
      );
}

/** A description from Open Library, one element per paragraph. */
export function description(text: string): string {
  return plainText(text)
    .split("\n\n")
    .filter((paragraph) => paragraph !== "")
    .map((paragraph) => asString(<p class="detail__overview">{escapeHtml(paragraph)}</p>))
    .join("");
}

export function selectField(options: {
  readonly name: string;
  readonly label: string;
  readonly choices: readonly { readonly value: string; readonly label: string }[];
  readonly selected: string;
  readonly hint?: string;
}): string {
  const { name, label, choices, selected, hint } = options;
  return asString(
    <div class="form__field">
      <label class="form__label" for={name}>
        {label}
      </label>
      <select id={name} name={name} class="form__control">
        {choices.map((choice) =>
          asString(
            <option value={escapeHtml(choice.value)} selected={choice.value === selected ? true : undefined}>
              {escapeHtml(choice.label)}
            </option>,
          ),
        )}
      </select>
      {hint === undefined ? undefined : <p class="form__hint">{escapeHtml(hint)}</p>}
    </div>,
  );
}

export function textField(options: {
  readonly name: string;
  readonly label: string;
  readonly value: string;
  readonly required?: boolean;
  readonly hint?: string;
}): string {
  const { name, label, value, required = false, hint } = options;
  return asString(
    <div class="form__field">
      <label class="form__label" for={name}>
        {label}
      </label>
      <input
        id={name}
        name={name}
        type="text"
        class="form__control"
        value={escapeHtml(value)}
        autocomplete="off"
        required={required ? true : undefined}
      />
      {hint === undefined ? undefined : <p class="form__hint">{escapeHtml(hint)}</p>}
    </div>,
  );
}

export function checkbox(options: {
  readonly name: string;
  readonly label: string;
  readonly value?: string;
  readonly checked: boolean;
}): string {
  const { name, label, value, checked } = options;
  return asString(
    <label class="checkbox">
      <input name={name} type="checkbox" value={value} checked={checked ? true : undefined} />
      <span>{escapeHtml(label)}</span>
    </label>,
  );
}

export interface LanguageFields {
  /** One per language an edition exists in. */
  readonly titles: readonly BookTitle[];
  readonly originalLanguage: string | null;
  /** The title of the work, for a language without one of its own. */
  readonly fallbackTitle: string;
  /** A code, "other", or null for nothing chosen. */
  readonly selected: string | null;
  readonly otherLanguage: string;
  readonly title: string;
  /** The default language of the settings, listed right after the original. */
  readonly preferred: string;
}

export const OTHER_LANGUAGE = "other";

/** What is chosen before the reader chooses, going by the default language. */
export function preselectedLanguage(
  wanted: string,
  { titles, originalLanguage }: Pick<LanguageFields, "titles" | "originalLanguage">,
): Pick<LanguageFields, "selected" | "otherLanguage"> {
  if (wanted === ORIGINAL_LANGUAGE) {
    return { selected: originalLanguage, otherLanguage: "" };
  }
  const offered = wanted === originalLanguage || titles.some(({ language }) => language === wanted);
  return offered ? { selected: wanted, otherLanguage: "" } : { selected: OTHER_LANGUAGE, otherLanguage: wanted };
}

export function languageOptions(first: string): { value: string; label: string }[] {
  return [{ value: "", label: first }, ...LANGUAGES.map(({ code, name }) => ({ value: code, label: name }))];
}

function radio(value: string, label: string, selected: string | null): string {
  return asString(
    <label class="checkbox">
      <input type="radio" name="language" value={escapeHtml(value)} checked={value === selected ? true : undefined} />
      <span>{escapeHtml(label)}</span>
    </label>,
  );
}

/** The languages editions exist in, the original one, and any other with a typed title. */
export function languageChoice(fields: LanguageFields): string {
  const { titles, originalLanguage, fallbackTitle, selected } = fields;
  const original = titles.find(({ language }) => language === originalLanguage);
  const rank = (code: string): number => (code === fields.preferred ? 0 : 1);
  const rest = titles
    .filter(({ language }) => language !== originalLanguage)
    .toSorted(
      (left, right) =>
        rank(left.language) - rank(right.language) ||
        languageLabel(left.language).localeCompare(languageLabel(right.language), "en"),
    );
  return asString(
    <>
      <fieldset class="form__field form__group">
        <legend class="form__label">Book language</legend>
        {originalLanguage === null
          ? undefined
          : radio(
              originalLanguage,
              `${languageLabel(originalLanguage)} (original): ${original?.title ?? fallbackTitle}`,
              selected,
            )}
        {rest.map(({ language, title }) => radio(language, `${languageLabel(language)}: ${title}`, selected))}
        {radio(OTHER_LANGUAGE, "Another language", selected)}
        {selected === null && originalLanguage === null ? (
          <p class="form__hint">The original language of this book is not known. Choose a language.</p>
        ) : undefined}
      </fieldset>
      {/* Shown by the style sheet while "Another language" is chosen. */}
      <div class="language-other">
        {selectField({
          name: "otherLanguage",
          label: "The other language",
          choices: languageOptions("Choose a language"),
          selected: fields.otherLanguage,
        })}
        {textField({
          name: "title",
          label: "Title in the other language",
          value: fields.title,
          hint: "Releases are looked for under this title.",
        })}
      </div>
    </>,
  );
}

export interface LanguageAnswer {
  readonly selected: string | null;
  readonly otherLanguage: string;
  readonly title: string;
  /** The code asked for; empty when none was. */
  readonly language: string;
}

/** Reads the fields of languageChoice. */
export function readLanguage(form: { readonly get: (name: string) => unknown }): LanguageAnswer {
  const selected = formValue(form, "language");
  const otherLanguage = formValue(form, "otherLanguage") ?? "";
  const title = formValue(form, "title")?.trim() ?? "";
  const language = selected === OTHER_LANGUAGE ? otherLanguage : (selected ?? "");
  return { selected, otherLanguage, title, language };
}

/** What the form of a format offers and holds. */
export interface FormatFields extends Choices {
  readonly format: BookFormat;
  readonly profileId: number | null;
  readonly folderId: number | null;
}

function idChoices(entries: readonly Choice[]): { value: string; label: string }[] {
  return entries.map(({ id, name }) => ({ value: String(id), label: name }));
}

/** The quality profile and root folder of one format. */
export function formatSelects(fields: FormatFields): string {
  const { format, profiles, folders, profileId, folderId } = fields;
  const name = FORMAT_NAMES[format];
  return [
    selectField({
      name: `${format}Profile`,
      label: `${name} quality profile`,
      choices: idChoices(profiles),
      selected: String(profileId ?? ""),
    }),
    folders.length === 0
      ? ""
      : selectField({
          name: `${format}Folder`,
          label: `${name} root folder`,
          choices: idChoices(folders),
          selected: String(folderId ?? folders[0]?.id ?? ""),
        }),
  ].join("");
}

/** Which formats to want, each with its profile and folder, and whether to search. */
export function formatChoices(
  fields: readonly FormatFields[],
  { chosen, search }: { readonly chosen: ReadonlySet<BookFormat>; readonly search: boolean },
): string {
  return asString(
    <>
      <fieldset class="form__field form__group">
        <legend class="form__label">Formats</legend>
        {fields.map(({ format }) =>
          checkbox({
            name: "format",
            value: format,
            label: FORMAT_NAMES[format],
            checked: chosen.has(format),
          }),
        )}
      </fieldset>
      {fields.map((entry) => formatSelects(entry))}
      {checkbox({ name: "search", label: "Search for them now", checked: search })}
    </>,
  );
}

/** Said before a form is filled in, for each format that has nowhere to go. */
export function folderNotice(fields: readonly FormatFields[]): string {
  const without = fields.filter(({ folders }) => folders.length === 0);
  if (without.length === 0) {
    return "";
  }
  const words = without.map(({ format }) => `${format}s`).join(" or ");
  return asString(
    <p class="form__error" role="alert">
      There is no root folder for {words} yet, so nothing can be imported there.{" "}
      <a href={ROOT_FOLDERS_HREF}>Add one in Settings</a>.
    </p>,
  );
}
