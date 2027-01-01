import { libraryFor } from "../../core/libraries";
import type { LibraryModule } from "../../core/libraries";
import { WITHDRAWABLE } from "../../core/requests/requests";
import type { MemberRequest, RequestState, Taken } from "../../core/requests/requests";
import type { RequestHit, RequestSources, RequestTitle } from "../../core/requests/types";
import { asString, badge, emptyState, escapeHtml, formatDate } from "../html";
import { pictured, pictureShape } from "../poster";

/** Longer searches are cut: no title needs more. */
export const MAX_QUERY_LENGTH = 100;

export interface RequestSearch {
  readonly library: LibraryModule;
  readonly query: string;
}

export interface FoundTitle {
  readonly hit: RequestHit;
  readonly taken: Taken | null;
}

const STATE_BADGES: Readonly<Record<RequestState, readonly [status: string, words: string]>> = {
  waiting: ["pending", "waiting for the admin"],
  searching: ["wanted", "being looked for"],
  upcoming: ["upcoming", "not yet released"],
  downloading: ["downloading", "downloading"],
  ready: ["available", "ready"],
  refused: ["skipped", "refused"],
  dropped: ["skipped", "no longer looked for"],
};

/** What stands in place of the button when a title cannot be asked for. */
function takenBadge(taken: Taken): string {
  if (taken === "mine") {
    return badge("pending", "you asked for it");
  }
  if (taken === "asked") {
    return badge("pending", "already asked for");
  }
  return taken === "ready" ? badge("available", "in the library") : badge(...STATE_BADGES[taken]);
}

export function titleCell(library: LibraryModule, { title, year, detail, picture }: RequestTitle, more = ""): string {
  const facts = [detail, year === null ? "" : String(year)].filter((fact) => fact !== "").join(" · ");
  return asString(
    <td class="table__break" data-label="">
      {pictured(
        picture,
        asString(
          <>
            <strong>{escapeHtml(title)}</strong>
            {facts === "" ? undefined : <span class="table__sub">{escapeHtml(facts)}</span>}
            {more === "" ? undefined : <span class="table__sub member-overview">{escapeHtml(more)}</span>}
          </>,
        ),
        pictureShape(library),
      )}
    </td>,
  );
}

function libraryChoice(sources: RequestSources, chosen: LibraryModule | undefined): string {
  const libraries = [...sources.keys()];
  if (libraries.length === 1) {
    return asString(<input type="hidden" name="library" value={libraries[0]} />);
  }
  return asString(
    <div class="form__field">
      <label class="form__label" for="request-library">
        Kind
      </label>
      <select id="request-library" name="library" class="form__control">
        {libraries
          .map((library) =>
            asString(
              <option value={library} selected={library === chosen ? true : undefined}>
                {libraryFor(library).longLabel}
              </option>,
            ),
          )
          .join("")}
      </select>
    </div>,
  );
}

/** Empty when no library in use takes requests. */
export function searchCard(sources: RequestSources, search?: RequestSearch): string {
  if (sources.size === 0) {
    return "";
  }
  const hint = search === undefined ? undefined : sources.get(search.library)?.hint;
  return asString(
    <article class="card">
      <div class="section-head">
        <h2 class="card__title">Ask for something</h2>
      </div>
      <form method="get" action="/requests/search" class="form form--wide" role="search">
        {libraryChoice(sources, search?.library)}
        <div class="form__field">
          <label class="form__label" for="request-query">
            Name
          </label>
          <input
            id="request-query"
            name="query"
            type="search"
            class="form__control"
            autocomplete="off"
            maxlength={MAX_QUERY_LENGTH}
            value={escapeHtml(search?.query ?? "")}
            aria-describedby="request-query-hint"
            required
          />
          <p class="form__hint" id="request-query-hint">
            {hint ?? "What it is called. The admin sees your request and decides."}
          </p>
        </div>
        <div class="form__actions">
          <button type="submit" class="button button--primary">
            Search
          </button>
        </div>
      </form>
    </article>,
  );
}

function askForm(library: LibraryModule, { providerId, title }: RequestTitle): string {
  return asString(
    <form method="post" action="/requests">
      <input type="hidden" name="library" value={library} />
      <input type="hidden" name="providerId" value={escapeHtml(providerId)} />
      <button type="submit" class="button button--small button--primary" aria-label={`Ask for ${escapeHtml(title)}`}>
        Ask for it
      </button>
    </form>,
  );
}

export function resultsCard({ library, query }: RequestSearch, found: readonly FoundTitle[]): string {
  if (found.length === 0) {
    return asString(
      <article class="card">
        {emptyState({
          title: `Nothing found for "${query}"`,
          description: "Try fewer words, or the original name.",
        })}
      </article>,
    );
  }
  return asString(
    <article class="card">
      <div class="section-head">
        <h2 class="card__title">Results for "{escapeHtml(query)}"</h2>
      </div>
      <div class="table-wrap">
        <table class="table">
          <thead>
            <tr>
              <th>Title</th>
              <th>
                <span class="visually-hidden">Request</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {found
              .map(({ hit, taken }) =>
                asString(
                  <tr>
                    {titleCell(library, hit, hit.overview)}
                    <td class="table__actions">{taken === null ? askForm(library, hit) : takenBadge(taken)}</td>
                  </tr>,
                ),
              )
              .join("")}
          </tbody>
        </table>
      </div>
    </article>,
  );
}

export function searchFailedCard(library: LibraryModule): string {
  return asString(
    <article class="card">
      <p class="form__error" role="alert">
        The search for {libraryFor(library).pluralNoun} does not work at the moment. Try again later, or tell the admin.
      </p>
    </article>,
  );
}

/** A decided request is only a line on the list, which can go. */
function withdrawForm({ id, title, state }: MemberRequest): string {
  const verb = state === "waiting" ? "Withdraw" : "Remove";
  return asString(
    <form method="post" action="/requests/withdraw">
      <input type="hidden" name="id" value={String(id)} />
      <button type="submit" class="button button--small" aria-label={`${verb} ${escapeHtml(title)}`}>
        {verb}
      </button>
    </form>,
  );
}

function reportLink({ id, title }: MemberRequest): string {
  return asString(
    <a
      class="button button--small"
      href={`/requests/report?request=${String(id)}`}
      aria-label={`Report a problem with ${escapeHtml(title)}`}
    >
      Report a problem
    </a>,
  );
}

function requestRow(request: MemberRequest, timezone: string, reportableIds: ReadonlySet<number>): string {
  const { library, state, refusal, createdAt } = request;
  let action = "";
  if (WITHDRAWABLE.has(state)) {
    action = withdrawForm(request);
  } else if (reportableIds.has(request.id)) {
    action = reportLink(request);
  }
  return asString(
    <tr>
      {titleCell(library, request)}
      <td>{libraryFor(library).shortLabel}</td>
      <td class="table__break">
        {badge(...STATE_BADGES[state])}
        {state === "refused" && refusal !== "" ? <span class="table__sub">{escapeHtml(refusal)}</span> : undefined}
      </td>
      <td>{escapeHtml(formatDate(createdAt, timezone))}</td>
      <td class="table__actions">{action}</td>
    </tr>,
  );
}

export function requestsCard(
  requests: readonly MemberRequest[],
  timezone: string,
  reportableIds: ReadonlySet<number> = new Set(),
): string {
  return asString(
    <article class="card">
      <div class="section-head">
        <h2 class="card__title">Your requests</h2>
      </div>
      {requests.length === 0 ? (
        <p class="text-muted">None yet.</p>
      ) : (
        <div class="table-wrap">
          <table class="table">
            <thead>
              <tr>
                <th>Title</th>
                <th>Kind</th>
                <th>State</th>
                <th>Asked</th>
                <th>
                  <span class="visually-hidden">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody>{requests.map((request) => requestRow(request, timezone, reportableIds)).join("")}</tbody>
          </table>
        </div>
      )}
    </article>,
  );
}
