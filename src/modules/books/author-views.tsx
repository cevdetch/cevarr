import type { AuthorRow, CatalogueRow } from "../../core/books/repository";
import type { WorkKind } from "../../core/books/merge";
import { asString, cx, emptyState, escapeHtml } from "../../ui/html";
import { librarySectionHead } from "../../ui/library-views";

export interface AuthorWork extends Pick<CatalogueRow, "providerId" | "title" | "firstPublished"> {
  readonly kind: WorkKind;
  /** The book, once it was added. */
  readonly bookId: number | null;
  /** Whether the book has a format in the library. */
  readonly inLibrary: boolean;
}

export interface AuthorPageOptions {
  readonly author: AuthorRow;
  readonly works: readonly AuthorWork[];
  /** Box sets, guides and the like are shown too. */
  readonly everything: boolean;
  /** How many of those are hidden. */
  readonly hidden: number;
  /** Whether the source can be read again. */
  readonly refreshable: boolean;
  readonly removable: boolean;
  /** The catalogue of this author was never read. */
  readonly unread: boolean;
}

const KIND_WORDS: Readonly<Record<WorkKind, string>> = {
  work: "",
  "box set": "Box set",
  collection: "Collection",
  "study guide": "Study guide",
  summary: "Summary",
  part: "Part of a book",
};

function action(work: AuthorWork): string {
  const title = escapeHtml(work.title);
  if (work.inLibrary) {
    return asString(
      <a
        class="button button--small"
        href={`/books/${String(work.bookId)}`}
        aria-label={`In library: ${title}`}
      >
        In library
      </a>,
    );
  }
  const href =
    work.bookId === null
      ? `/books/add/${encodeURIComponent(work.providerId)}`
      : `/books/${String(work.bookId)}`;
  return asString(
    <a class="button button--small" href={escapeHtml(href)} aria-label={`Add ${title}`}>
      Add
    </a>,
  );
}

function unreadNotice({ author }: AuthorPageOptions): string {
  return asString(
    <div class="mb-4">
      <p>The list of this author's books has not been read from Open Library yet.</p>
      <form method="post" action={`/books/authors/${String(author.id)}/refresh`} class="mt-2">
        <button type="submit" class="button">
          Read the list
        </button>
      </form>
    </div>,
  );
}

/** One wrapper, so a narrow card keeps the line under the title off the title. */
function titleLines(work: AuthorWork): string {
  const sub = [
    work.firstPublished === null ? "" : String(work.firstPublished),
    KIND_WORDS[work.kind],
  ].filter((part) => part !== "");
  return asString(
    <span>
      <span class="table__primary">{escapeHtml(work.title)}</span>
      <span class="table__sub">{sub.join(" · ")}</span>
    </span>,
  );
}

function row(work: AuthorWork): string {
  return asString(
    <tr>
      <td class="table__title">{titleLines(work)}</td>
      <td class="table__num table__actions" data-label="">
        {action(work)}
      </td>
    </tr>,
  );
}

function kindTabs({ author, everything, hidden }: AuthorPageOptions): string {
  if (!everything && hidden === 0) {
    return "";
  }
  const base = `/books/authors/${String(author.id)}`;
  const tabs = [
    { label: "Books", href: base, current: !everything },
    { label: "Everything", href: `${base}?show=all`, current: everything },
  ];
  return asString(
    <nav class="chips mb-4" aria-label="Kind of work">
      {tabs.map((tab) =>
        asString(
          <a
            class={cx("chip", tab.current && "chip--current")}
            href={tab.href}
            aria-current={tab.current ? "true" : undefined}
          >
            {tab.label}
          </a>,
        ),
      )}
    </nav>,
  );
}

function controls({ author, refreshable, removable }: AuthorPageOptions): string {
  const base = `/books/authors/${String(author.id)}`;
  const followed = author.follow === "new";
  return asString(
    <>
      <p>
        {followed
          ? "New books of this author are wanted when they appear."
          : "New books of this author are not added by themselves."}
      </p>
      <div class="detail__actions mb-4">
        {refreshable ? (
          <>
            <form method="post" action={`${base}/follow`}>
              <input type="hidden" name="follow" value={followed ? "none" : "new"} />
              <button type="submit" class="button">
                {followed ? "Stop following new books" : "Follow new books"}
              </button>
            </form>
            <form method="post" action={`${base}/refresh`}>
              <button type="submit" class="button">
                Refresh
              </button>
            </form>
          </>
        ) : undefined}
        {removable ? (
          <form method="post" action={`${base}/remove`}>
            <button type="submit" class="button button--ghost">
              Remove author
            </button>
          </form>
        ) : undefined}
      </div>
    </>,
  );
}

/** What stands where the books would: nothing while the notice above says why. */
function noWorks({ refreshable, unread }: AuthorPageOptions): string {
  if (unread) {
    return "";
  }
  return emptyState({
    title: "No books listed",
    description: refreshable
      ? "Open Library lists no books for this author."
      : "This author was added by hand, so there is no list to read.",
  });
}

export function authorPage(options: AuthorPageOptions): string {
  const { author, works } = options;
  return asString(
    <article class="card">
      {librarySectionHead(author.name, undefined, { repeatsPageTitle: true })}
      {controls(options)}
      {options.unread ? unreadNotice(options) : ""}
      {kindTabs(options)}
      {works.length === 0 ? (
        noWorks(options)
      ) : (
        <div class="table-wrap table-wrap--cards">
          <table class="table table--picks">
            <thead>
              <tr>
                <th>Book</th>
                <th>
                  <span class="visually-hidden">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody>{works.map((work) => row(work))}</tbody>
          </table>
        </div>
      )}
    </article>,
  );
}
