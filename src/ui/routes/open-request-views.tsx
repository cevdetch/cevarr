import { libraryFor } from "../../core/libraries";
import type { LibraryModule } from "../../core/libraries";
import type { AddChoices } from "../../core/requests/approval";
import type { OpenRequest } from "../../core/requests/requests";
import { asString, emptyState, escapeHtml, formatDate } from "../html";
import { titleCell } from "./request-views";

export const MAX_REASON_LENGTH = 200;

interface OpenRequestsView {
  readonly requests: readonly OpenRequest[];
  readonly timezone: string;
  readonly choicesFor: (library: LibraryModule) => AddChoices;
}

interface Choice {
  readonly name: string;
  readonly label: string;
  readonly options: readonly { readonly id: number; readonly name: string }[];
  readonly chosen: number | null;
}

/** Nothing to pick when there is one only. */
function choiceField(requestId: number, { name, label, options, chosen }: Choice): string {
  if (options.length < 2) {
    return "";
  }
  const id = `${name}-${String(requestId)}`;
  return asString(
    <div class="form__field">
      <label class="form__label" for={id}>
        {label}
      </label>
      <select id={id} name={name} class="form__control">
        {options
          .map((option) =>
            asString(
              <option value={String(option.id)} selected={option.id === chosen ? true : undefined}>
                {escapeHtml(option.name)}
              </option>,
            ),
          )
          .join("")}
      </select>
    </div>,
  );
}

function approveForm({ id, title, library, itemId }: OpenRequest, choices: AddChoices): string {
  const folders = choices.folders.map((folder) => ({ id: folder.id, name: folder.path }));
  if (folders.length === 0) {
    return asString(
      <p class="text-muted">
        <a href="/settings?section=root-folders">Add a root folder</a> for {libraryFor(library).pluralNoun} to approve
        it.
      </p>,
    );
  }
  return asString(
    <form method="post" action={`/requests/${String(id)}/approve`} class="request-decision__approve">
      {itemId === null ? (
        <>
          {choiceField(id, { name: "rootFolderId", label: "Folder", options: folders, chosen: folders[0]?.id ?? null })}
          {choiceField(id, {
            name: "qualityProfileId",
            label: "Quality profile",
            options: choices.profiles,
            chosen: choices.usualProfileId,
          })}
        </>
      ) : (
        <p class="text-muted">It is in the library, but not monitored. Approving it starts the search.</p>
      )}
      <button
        type="submit"
        class="button button--small button--primary"
        aria-label={`Approve ${escapeHtml(title)}`}
        data-busy-label="Approving…"
      >
        Approve
      </button>
    </form>,
  );
}

function refuseForm({ id, title, member }: OpenRequest): string {
  const field = `reason-${String(id)}`;
  return asString(
    <details class="request-decision__refuse">
      <summary class="button button--small" aria-label={`Refuse ${escapeHtml(title)}`}>
        Refuse
      </summary>
      <form method="post" action={`/requests/${String(id)}/refuse`} class="request-decision__reason mt-4">
        <div class="form__field">
          <label class="form__label" for={field}>
            Reason for {escapeHtml(member)} (optional)
          </label>
          <input id={field} name="reason" class="form__control" autocomplete="off" maxlength={MAX_REASON_LENGTH} />
        </div>
        <button type="submit" class="button button--small button--danger-ghost">
          Refuse the request
        </button>
      </form>
    </details>,
  );
}

function openRow(request: OpenRequest, { timezone, choicesFor }: OpenRequestsView): string {
  const { library, member, createdAt } = request;
  return asString(
    <tr>
      {titleCell(library, request)}
      <td data-label="Kind">{libraryFor(library).shortLabel}</td>
      <td data-label="Asked by" class="table__break">
        {escapeHtml(member)}
        <span class="table__sub">{escapeHtml(formatDate(createdAt, timezone))}</span>
      </td>
      <td data-label="">
        <div class="request-decision">
          {approveForm(request, choicesFor(library))}
          {refuseForm(request)}
        </div>
      </td>
    </tr>,
  );
}

export function openRequestsPage(view: OpenRequestsView): string {
  const { requests } = view;
  if (requests.length === 0) {
    return asString(
      <article class="card">
        {emptyState({
          title: "No request is waiting",
          description: "What members ask for is listed here until you approve or refuse it.",
        })}
      </article>,
    );
  }
  return asString(
    <article class="card">
      <div class="table-wrap table-wrap--cards">
        <table class="table">
          <thead>
            <tr>
              <th>Title</th>
              <th>Kind</th>
              <th>Asked by</th>
              <th>Decision</th>
            </tr>
          </thead>
          <tbody>{requests.map((request) => openRow(request, view)).join("")}</tbody>
        </table>
      </div>
    </article>,
  );
}
