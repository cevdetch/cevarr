import { itemPath, libraryFor } from "../../core/libraries";
import type { LibraryModule } from "../../core/libraries";
import type { MovedFile } from "../../core/library/move-files";
import type { ItemRow } from "../../core/library/repository";
import { asString, countOf, escapeHtml } from "../../ui/html";
import { choiceField } from "../../ui/item-pages";
import type { Choice } from "../../ui/library-choices";
import { librarySectionHead } from "../../ui/library-views";

export interface MovePage {
  readonly item: ItemRow;
  readonly from: LibraryModule;
  readonly to: LibraryModule;
  /** The root folders the series can go to. */
  readonly folders: readonly Choice[];
  /** The root folders it cannot go to; a null folder for a library without any. */
  readonly refused: readonly { readonly folder: string | null; readonly reason: string }[];
  /** Null when no folder can take the series. */
  readonly files: readonly MovedFile[] | null;
  readonly listing: string;
  readonly profiles: readonly Choice[];
  readonly profileId: number | null;
  /** The names of its further versions. */
  readonly versions: readonly string[];
}

function folderField(folders: readonly Choice[]): string {
  const [only, ...others] = folders;
  if (only === undefined) {
    return "";
  }
  return others.length === 0
    ? asString(<input type="hidden" name="rootFolderId" value={String(only.id)} />)
    : asString(
        <div class="form__field">
          <label class="form__label" for="rootFolderId">
            Root folder
          </label>
          <select id="rootFolderId" name="rootFolderId" class="form__control">
            {folders.map((folder) => asString(<option value={String(folder.id)}>{escapeHtml(folder.name)}</option>))}
          </select>
        </div>,
      );
}

function fileTable(files: readonly MovedFile[], several: boolean): string {
  return asString(
    <div class="table-wrap">
      <table class="table">
        <thead>
          <tr>
            <th>File</th>
            <th>{several ? "New place, in the first folder" : "New place"}</th>
          </tr>
        </thead>
        <tbody>
          {files.map(({ from, to }) =>
            asString(
              <tr>
                <td class="table__mono">
                  <div class="table__long">{escapeHtml(from)}</div>
                </td>
                <td class="table__mono">
                  <div class="table__long">{escapeHtml(to)}</div>
                </td>
              </tr>,
            ),
          )}
        </tbody>
      </table>
    </div>,
  );
}

/** Shows what a move to another library does, and asks for it. */
export function movePage(options: MovePage): string {
  const { item, folders, refused, files, profiles, profileId, versions } = options;
  const back = itemPath(options.from, item.id);
  const target = libraryFor(options.to).longLabel;
  return asString(
    <article class="card">
      {librarySectionHead(item.title, files === null ? undefined : countOf(files.length, "file"), {
        repeatsPageTitle: true,
      })}
      {refused.map(({ folder, reason }) =>
        asString(
          <p class="form__error" role="alert">
            {escapeHtml(folder === null ? reason : `Not possible to ${folder}: ${reason}`)}
          </p>,
        ),
      )}
      {files === null ? (
        <p>
          <a href={back} class="button">
            Back to the series
          </a>
        </p>
      ) : (
        <form method="post" action={`${back}/move/${options.to}`} class="form form--wide">
          <p class="form__hint">
            {files.length === 0
              ? `The series has no files, so only its entry moves to ${target}.`
              : `The series and the files below move to ${target}. They are renamed, not copied, so downloads that are still seeding are not touched.`}
          </p>
          <input type="hidden" name="listing" value={options.listing} />
          {folderField(folders)}
          {choiceField({ name: "qualityProfileId", label: "Quality profile", choices: profiles, selected: profileId })}
          {versions.length === 0 ? undefined : (
            <p class="form__hint">
              {escapeHtml(new Intl.ListFormat("en-GB").format(versions))}: moves along, with the profile of {target}{" "}
              that has the same name or is the most like its own.
            </p>
          )}
          <div class="form__actions">
            <button type="submit" class="button button--primary">
              Move to {target}
            </button>
            <a href={back} class="button button--ghost">
              Cancel
            </a>
          </div>
        </form>
      )}
      {files === null || files.length === 0 ? undefined : fileTable(files, folders.length > 1)}
    </article>,
  );
}
