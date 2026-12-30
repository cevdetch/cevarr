/* eslint-disable typescript/no-deprecated -- trusted same-origin form parsing */
import { Elysia } from "elysia";
import type { AnyElysia } from "elysia";
import { itemPath, libraryFor } from "../core/libraries";
import type { LibraryModule } from "../core/libraries";
import { MoveRefusedError } from "../core/library/move-files";
import type { ItemRow } from "../core/library/repository";
import { changeVersion, claimFiles } from "../core/library/version-files";
import { removeVersion, versionHoldings } from "../core/library/version-removal";
import type { VersionHoldings } from "../core/library/version-removal";
import { createVersionsRepository } from "../core/library/versions";
import type { ItemVersion } from "../core/library/versions";
import type { ModuleContext } from "../core/modules";
import { registerSnapshot } from "../core/undo";
import { putBackAction, redirectWithFlash, undoAction } from "./flash";
import { deletedFilesNote, notRecycled, waitingNote } from "./recycle-words";
import { asString, countOf, escapeHtml } from "./html";
import { choiceField, itemCrumb, itemNotFound } from "./item-pages";
import { chosenId, defaultProfileId, libraryChoices } from "./library-choices";
import type { Choice } from "./library-choices";
import { librarySectionHead } from "./library-views";
import { formValue, page } from "./routes/responses";
import { versionOfItem } from "./search-part";
import { NAME_LIMIT, nameRefusal, tidyName } from "./version-name";

type VersionPagesDeps = Pick<
  ModuleContext,
  "db" | "settings" | "library" | "releases" | "downloads" | "downloadsService" | "logger" | "publish"
>;

type VersionFields = Omit<ItemVersion, "id" | "itemId">;
type PostedForm = Awaited<ReturnType<Request["formData"]>>;

/** Words between commas, each once. */
function readWords(value: string | null): readonly string[] {
  const words = (value ?? "").split(",").map((word) => word.replaceAll(/\s+/gu, " ").trim());
  const byWord = new Map(words.filter((word) => word !== "").map((word) => [word.toLowerCase(), word]));
  return [...byWord.values()];
}

/** A word of signs alone is in no name, so it would refuse everything or nothing. */
function unusableWord({ mustHave, mustNotHave }: VersionFields): string | undefined {
  return [...mustHave, ...mustNotHave].find((word) => !/[\p{L}\p{N}+]/u.test(word));
}

interface VersionForm {
  readonly item: ItemRow;
  readonly module: LibraryModule;
  /** Null for a new one. */
  readonly version: ItemVersion | null;
  readonly fields: VersionFields;
  readonly profiles: readonly Choice[];
  /** Whether it has files, which are renamed with it. */
  readonly named: boolean;
  readonly error: string | null;
}

function wordsField(options: {
  readonly name: string;
  readonly label: string;
  readonly words: readonly string[];
  readonly hint: string;
}): string {
  const { name, label, words, hint } = options;
  return asString(
    <div class="form__field">
      <label class="form__label" for={name}>
        {label}
      </label>
      <input
        id={name}
        name={name}
        class="form__control"
        type="text"
        value={escapeHtml(words.join(", "))}
        autocomplete="off"
        aria-describedby={`${name}-hint`}
      />
      <p class="form__hint" id={`${name}-hint`}>
        {hint}
      </p>
    </div>,
  );
}

function nameField({ fields, named, error }: Pick<VersionForm, "fields" | "named" | "error">): string {
  return asString(
    <div class="form__field">
      <label class="form__label" for="name">
        Name
      </label>
      <input
        id="name"
        name="name"
        class="form__control"
        type="text"
        value={escapeHtml(fields.name)}
        maxlength={String(NAME_LIMIT)}
        autocomplete="off"
        required
        aria-describedby={error === null ? "name-hint" : "version-error name-hint"}
      />
      <p class="form__hint" id="name-hint">
        {named
          ? "File names end in it. The files of this version are renamed together with it."
          : "Such as 4K or Extended. File names end in it, and Jellyfin shows it in its version picker."}
      </p>
    </div>,
  );
}

function monitorField(monitor: boolean): string {
  return asString(
    <div class="form__field">
      <label class="form__label" for="monitor">
        Monitoring
      </label>
      <select id="monitor" name="monitor" class="form__control">
        <option value="true" selected={monitor ? true : undefined}>
          Monitor for downloads
        </option>
        <option value="false" selected={monitor ? undefined : true}>
          Do not monitor
        </option>
      </select>
    </div>,
  );
}

function versionForm({ item, module, version, fields, profiles, named, error }: VersionForm): string {
  const back = itemPath(module, item.id);
  const { noun } = libraryFor(module);
  return asString(
    <article class="card">
      {librarySectionHead(item.title, undefined, { repeatsPageTitle: true })}
      <p class="text-muted">
        A version is a second copy of this {noun} with its own quality profile, files and downloads.
      </p>
      {error === null ? undefined : (
        <p class="form__error" role="alert" id="version-error">
          {escapeHtml(error)}
        </p>
      )}
      <form
        method="post"
        action={version === null ? `${back}/versions` : `${back}/versions/${String(version.id)}/edit`}
        class="form form--wide mt-4"
      >
        {nameField({ fields, named, error })}
        {choiceField({
          name: "qualityProfileId",
          label: "Quality profile",
          choices: profiles,
          selected: fields.qualityProfileId,
        })}
        {wordsField({
          name: "mustHave",
          label: "Words a release name needs",
          words: fields.mustHave,
          hint: "Separated by commas; one of them is enough. Leave it empty when the quality profile says it all.",
        })}
        {wordsField({
          name: "mustNotHave",
          label: "Words a release name must not have",
          words: fields.mustNotHave,
          hint: "Separated by commas; any of them turns a release down.",
        })}
        {monitorField(fields.monitor)}
        <div class="form__actions">
          <button type="submit" class="button button--primary">
            {version === null ? "Add version" : "Save changes"}
          </button>
          <a href={back} class="button button--ghost">
            Cancel
          </a>
        </div>
      </form>
    </article>,
  );
}

/** What is deleted together with a version. */
function heldWords({ files, downloads }: VersionHoldings): string {
  return [
    ...(files.length === 0 ? [] : [countOf(files.length, "file")]),
    ...(downloads === 0 ? [] : [countOf(downloads, "download")]),
  ].join(" and ");
}

function removePage(
  { item, module, version }: Pick<VersionForm, "item" | "module"> & { readonly version: ItemVersion },
  { holdings, filesNote }: { readonly holdings: VersionHoldings; readonly filesNote: string },
): string {
  const back = itemPath(module, item.id);
  const held = heldWords(holdings);
  return asString(
    <article class="card">
      {librarySectionHead(item.title, undefined, { repeatsPageTitle: true })}
      <p>
        Removes the version <strong>{escapeHtml(version.name)}</strong>. The {libraryFor(module).noun} and its other
        versions stay.
      </p>
      {held === "" ? undefined : (
        <p class="form__error mt-4">
          It has {held}. They are deleted from the disk and the download client with it. {filesNote}
        </p>
      )}
      {holdings.files.length === 0 ? undefined : (
        <ul class="mt-4">
          {holdings.files.map((file) => asString(<li class="mono table__long">{escapeHtml(file)}</li>))}
        </ul>
      )}
      <form method="post" action={`${back}/versions/${String(version.id)}/delete`} class="form mt-4">
        {held === "" ? undefined : <input type="hidden" name="deleteFiles" value="on" />}
        <div class="form__actions">
          <button type="submit" class="button button--danger">
            {held === "" ? "Remove version" : "Remove version and delete its files"}
          </button>
          <a href={back} class="button button--ghost">
            Cancel
          </a>
        </div>
      </form>
    </article>,
  );
}

interface ShownPage {
  readonly title: string;
  readonly item: ItemRow;
  readonly status?: number;
}

interface VersionPage {
  readonly context: VersionPagesDeps;
  readonly module: LibraryModule;
  readonly findItem: (id: string) => ItemRow | null;
  /** The title and the further version an address names. */
  readonly find: (params: { readonly id: string; readonly versionId: string }) => FoundVersion | null;
  readonly show: (body: string, shown: ShownPage) => Response;
}

interface FoundVersion {
  readonly item: ItemRow;
  readonly version: ItemVersion;
}

function versionPage(context: VersionPagesDeps, module: LibraryModule): VersionPage {
  const { db, settings, library } = context;
  const { basePath, longLabel } = libraryFor(module);

  function findItem(id: string): ItemRow | null {
    const item = library.findItemById(Number(id));
    return item?.module === module ? item : null;
  }

  return {
    context,
    module,
    findItem,
    find: ({ id, versionId }) => {
      const item = findItem(id);
      const version = item === null ? null : versionOfItem(db, item, versionId);
      // An address names a further version by its number, never the title's own.
      return item === null || version === undefined || version === null ? null : { item, version };
    },
    show: (body, { title, item, status = 200 }) =>
      page({ settings }, body, title, basePath, status, undefined, [
        { href: basePath, label: longLabel },
        itemCrumb(module, item),
      ]),
  };
}

/** What to expect of a version that was just added or resumed. */
function searchNote(item: ItemRow, module: LibraryModule, monitor: boolean): string {
  if (!monitor) {
    return "";
  }
  return item.monitor
    ? " It is searched for from now on."
    : ` Nothing is searched for until the ${libraryFor(module).noun} is monitored.`;
}

interface PostedVersion {
  readonly item: ItemRow;
  readonly version: ItemVersion | null;
}

/** The form of a version: what it shows and what a posted one says. */
function versionForms({ context, module, show }: VersionPage): {
  readonly showForm: (form: PostedVersion & Pick<VersionForm, "fields" | "error">) => Response;
  readonly read: (form: PostedForm, posted: PostedVersion) => Pick<VersionForm, "fields" | "error">;
} {
  const versions = createVersionsRepository(context.db);

  function hasFiles(version: ItemVersion | null): boolean {
    return version !== null && versionHoldings(context, version).files.length > 0;
  }

  function showForm(form: Pick<VersionForm, "item" | "version" | "fields" | "error">): Response {
    const { item, version, error } = form;
    const { profiles } = libraryChoices(context, module);
    const body = versionForm({ ...form, module, profiles, named: hasFiles(version) });
    return show(body, {
      title: version === null ? "Add version" : "Edit version",
      item,
      status: error === null ? 200 : 400,
    });
  }

  /** The posted fields, with the first thing wrong about them. */
  function read(
    form: PostedForm,
    { item, version }: Pick<VersionForm, "item" | "version">,
  ): Pick<VersionForm, "fields" | "error"> {
    const name = tidyName(formValue(form, "name"));
    const fields: VersionFields = {
      name,
      qualityProfileId: chosenId(formValue(form, "qualityProfileId"), libraryChoices(context, module).profiles),
      mustHave: readWords(formValue(form, "mustHave")),
      mustNotHave: readWords(formValue(form, "mustNotHave")),
      monitor: formValue(form, "monitor") !== "false",
    };
    const others = versions.ofItems([item.id]).filter(({ id }) => id !== version?.id);
    const word = unusableWord(fields);
    const wordError = word === undefined ? null : `"${word}" has no letter or digit to look for.`;
    return { fields, error: nameRefusal(name, others) ?? wordError };
  }

  return { showForm, read };
}

/** Tells of files that were in the library under the name of the version. */
function claimedNote(claimed: number): string {
  return claimed === 0
    ? ""
    : ` ${countOf(claimed, "file")} with that name ${claimed === 1 ? "belongs" : "belong"} to it now.`;
}

/** Changes a version, or says why its files could not be renamed. */
function tryChange(
  context: VersionPagesDeps,
  version: ItemVersion,
  fields: VersionFields,
): ReturnType<typeof changeVersion> | string {
  try {
    return changeVersion(context, version, fields);
  } catch (error) {
    context.logger.warn("version not changed", { version: version.id, error });
    const reason = error instanceof MoveRefusedError ? error.message : "A file could not be renamed.";
    return `${reason} Nothing was changed.`;
  }
}

function formPages(pages: VersionPage): AnyElysia {
  const { context, module, find, findItem } = pages;
  const { basePath } = libraryFor(module);
  const versions = createVersionsRepository(context.db);
  const { showForm, read } = versionForms(pages);
  return new Elysia()
    .get(`${basePath}/:id/versions/new`, ({ params }): Response => {
      const item = findItem(params.id);
      if (item === null) {
        return itemNotFound(context, module);
      }
      const qualityProfileId = defaultProfileId(module, libraryChoices(context, module));
      const fields: VersionFields = { name: "", qualityProfileId, mustHave: [], mustNotHave: [], monitor: true };
      return showForm({ item, version: null, fields, error: null });
    })
    .post(`${basePath}/:id/versions`, async ({ request, params }): Promise<Response> => {
      const form = await request.formData();
      const item = findItem(params.id);
      if (item === null) {
        return itemNotFound(context, module);
      }
      const { fields, error } = read(form, { item, version: null });
      if (error !== null) {
        return showForm({ item, version: null, fields, error });
      }
      const claimed = context.db.transaction(() =>
        claimFiles(context.db, versions.add({ itemId: item.id, ...fields })),
      )();
      const added = `Added the version "${fields.name}" to "${item.title}".`;
      return redirectWithFlash(`${itemPath(module, item.id)}#versions`, {
        type: "success",
        message: `${added}${claimedNote(claimed)}${searchNote(item, module, fields.monitor)}`,
      });
    })
    .get(`${basePath}/:id/versions/:versionId/edit`, ({ params }): Response => {
      const target = find(params);
      return target === null
        ? itemNotFound(context, module)
        : showForm({ ...target, fields: target.version, error: null });
    })
    .post(`${basePath}/:id/versions/:versionId/edit`, async ({ request, params }): Promise<Response> => {
      const form = await request.formData();
      const target = find(params);
      if (target === null) {
        return itemNotFound(context, module);
      }
      const { item, version } = target;
      const { fields, error } = read(form, { item, version });
      if (error !== null) {
        return showForm({ item, version, fields, error });
      }
      const change = tryChange(context, version, fields);
      if (typeof change === "string") {
        return showForm({ item, version, fields, error: change });
      }
      const renamed = change.renamed === 0 ? "" : ` ${countOf(change.renamed, "file")} renamed.`;
      return redirectWithFlash(`${itemPath(module, item.id)}#versions`, {
        type: "success",
        message: `Updated the version "${fields.name}".${renamed}${claimedNote(change.claimed)}`,
      });
    });
}

function monitorPages({ context, module, find }: VersionPage): AnyElysia {
  const { basePath } = libraryFor(module);
  const versions = createVersionsRepository(context.db);
  return new Elysia().post(
    `${basePath}/:id/versions/:versionId/monitor`,
    async ({ request, params }): Promise<Response> => {
      const monitor = formValue(await request.formData(), "monitor") === "true";
      const target = find(params);
      if (target === null) {
        return itemNotFound(context, module);
      }
      const { item, version } = target;
      versions.update(version.id, { monitor });
      const backHref = `${itemPath(module, item.id)}#versions`;
      const token = registerSnapshot({
        kind: "monitor",
        module,
        previous: new Map(),
        versions: new Map([[version.id, version.monitor]]),
        backHref,
      });
      return redirectWithFlash(backHref, {
        type: "success",
        message: `${monitor ? "Resumed" : "Paused"} the version "${version.name}".${searchNote(item, module, monitor)}`,
        ...undoAction(token),
      });
    },
  );
}

function removalPages({ context, module, find, show }: VersionPage): AnyElysia {
  const { basePath } = libraryFor(module);
  const heldBy = (version: ItemVersion): Parameters<typeof removePage>[1] => ({
    holdings: versionHoldings(context, version),
    filesNote: deletedFilesNote(context.settings),
  });
  return new Elysia()
    .get(`${basePath}/:id/versions/:versionId/delete`, ({ params }): Response => {
      const target = find(params);
      return target === null
        ? itemNotFound(context, module)
        : show(removePage({ ...target, module }, heldBy(target.version)), {
            title: "Remove version",
            item: target.item,
          });
    })
    .post(`${basePath}/:id/versions/:versionId/delete`, async ({ request, params }): Promise<Response> => {
      const deleteFiles = formValue(await request.formData(), "deleteFiles") === "on";
      const target = find(params);
      if (target === null) {
        return itemNotFound(context, module);
      }
      const { item, version } = target;
      const back = `${itemPath(module, item.id)}/versions/${String(version.id)}/delete`;
      const removal = await removeVersion(context, version, { deleteFiles, module, title: item.title }).catch(
        (error: unknown) => notRecycled(error, back),
      );
      if (removal instanceof Response) {
        return removal;
      }
      if (removal === null) {
        return itemNotFound(context, module);
      }
      if (removal === "held") {
        // It got a file or a download after the page was opened, so it is asked again.
        const body = removePage({ item, module, version }, heldBy(version));
        return show(body, { title: "Remove version", item, status: 409 });
      }
      const { removed, final, recycledId } = removal;
      const title = `${item.title} (${version.name})`;
      return redirectWithFlash(itemPath(module, item.id), {
        type: "success",
        message: `Removed the version "${version.name}"${final ? " with its files and downloads" : ""}.${waitingNote(context.settings, recycledId)}`,
        ...undoAction(final ? null : registerSnapshot({ kind: "version", module, title, removed })),
        ...putBackAction(recycledId),
      });
    });
}

/** Adding, changing, pausing and removing the further versions of a title. */
export function versionPages(context: VersionPagesDeps, module: LibraryModule): AnyElysia {
  const pages = versionPage(context, module);
  return new Elysia().use(formPages(pages)).use(monitorPages(pages)).use(removalPages(pages));
}
