# Cevarr accessibility, responsive and CSRF audit

Audit of the shell, every page in scope (`/setup`, `/login`, `/`, `/calendar`, `/queue`, `/history`, `/tv`, `/tv/:id`, `/tv/add`, `/movies`, `/movies/:id`, `/movies/add`, `/settings`, `/scan`), and the API endpoints. Grouped by page and severity. Every reference is `file:line`.

Conventions: dark is the default theme; `--color-focus` rings are 2px with a 2px offset; colour is never the only state signal because every badge carries its state word; tables become labelled cards under 760px only when JS enhances them.

## Instrumented results

`bun run verify` is green: `bun test` = 250 pass / 0 fail, `tsc --noEmit` clean, `oxlint --type-aware` clean, `oxfmt --check` clean. New tests:

- `tests/integration/security-shell.test.ts` — session expiry redirect + cookie clearing, CSRF rejection/injection/header, static CSS/JS served, path traversal refusal, `/api/search`, `/api/queue`, fixed settings sections (indexers vs download clients, root folders, quality profiles), flash render-once-and-clear.
- `tests/integration/accessibility.test.ts` — every page in scope returns 200, has one `h1`, `<main>`, `#content`, skip link, unique `id`s, and labelled controls.

## 1. Shell and shared UI (`src/ui/layout.ts`, `public/css/app.css`, `public/js/app.js`)

### Blocking

None.

### Major

| #   | Finding                                                                                                                                                                                               | Location                                                          | Fix status                                                                                                |
| --- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| M1  | Skip link present but visually hidden until focus; targets `#content` and lands on `<main id="content">`.                                                                                             | `src/ui/layout.ts:140`; `public/css/app.css:338`, `:353`          | Resolved — skip link is first focusable element, shell `<main id="content">` present on every shell page. |
| M2  | Focus ring: 2px `--color-focus` outline with 2px offset on `:focus-visible`; pointer-only focus suppresses the ring via `:focus:not(:focus-visible)`.                                                 | `public/css/app.css:322`, `:328`                                  | Resolved.                                                                                                 |
| M3  | Theme toggle is an icon-only button with `aria-label` and `aria-pressed`, plus a visible title.                                                                                                       | `src/ui/layout.ts:187`; `public/js/app.js:61`                     | Resolved.                                                                                                 |
| M4  | Topbar search is an ARIA combobox: `role="combobox"`, `aria-expanded`, `aria-controls`, listbox `role="listbox"` with `aria-label`. Escape closes; keyboard movement sets `aria-activedescendant`.    | `src/ui/layout.ts:165-183`; `public/js/app.js:91`, `:144`, `:220` | Resolved.                                                                                                 |
| M5  | Nav is a landmark (`<nav aria-label="Main navigation">`) with `aria-current="page"` on the current rail item; under 900px the rail collapses to a 64px icon bar with visually-hidden headings/labels. | `src/ui/layout.ts:199`, `:68`; `public/css/app.css:650`           | Resolved — desktop-first, phone-friendly rail.                                                            |
| M6  | Flash banners: `role="alert"` for errors, `role="status"` otherwise; message HTML-escaped; cleared after one read via `Set-Cookie: cevarr_flash=; Max-Age=0`.                                         | `src/ui/layout.ts:153`; `src/ui/flash.ts`                         | Resolved.                                                                                                 |

### Minor

| #   | Finding                                                                                      | Location                               |
| --- | -------------------------------------------------------------------------------------------- | -------------------------------------- |
| m1  | `.visually-hidden` class defined for screen-reader-only labels.                              | `public/css/app.css:359`               |
| m2  | Icon-only topbar controls (theme, settings, logout) all carry both `aria-label` and `title`. | `src/ui/layout.ts:187`, `:191`, `:193` |

## 2. Auth and public pages (`/setup`, `/login`, `/health`)

### Blocking

None.

### Major

| #   | Finding                                                                                                                                                | Location                                                   |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------- |
| M1  | CSRF validation exempt for unsafe methods on `/setup`, `/login`, `/health` (no session exists yet).                                                    | `src/core/app.ts:67`, `:216`                               |
| M2  | Login and setup use `authPage`: centred panel, visible labels on every input, `type="password"` on password fields, `autocomplete` hints.              | `src/core/auth/routes.ts`; `src/ui/layout.ts` (`authPage`) |
| M3  | Expired/missing sessions clear `cevarr_session` and `cevarr_csrf` cookies (`Max-Age=0`) and redirect to `/login` (or `/setup` when setup is required). | `src/core/app.ts:197-204`                                  |
| M4  | `/health` returns JSON `{ ok, db, version }`, no auth required, no CSRF.                                                                               | `src/core/app.ts:167-179`                                  |

### Minor

| #   | Finding                                                                                                                       | Location                                  |
| --- | ----------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------- |
| m1  | Error page (`/404`, `/500`) rendered through the shared `errorPage` shell card with status code and "Back to dashboard" link. | `src/ui/error.ts`; `src/ui/routes.ts:105` |

## 3. Dashboard (`/`)

### Blocking

None.

### Major

| #   | Finding                                                                                                                                                                                                                    | Location                                               |
| --- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------ |
| M1  | Module-aware: contact strip of recent frames, counts, health dots (`role` implied by colour + dot), queue summary, upcoming episodes, recent history. `/tv` and `/movies` links render only when those modules are active. | `src/ui/routes.ts` (dashboard, ~1382)                  |
| M2  | Health dots use colour plus no text label on the dot itself; adjacent caption text names the check so colour is not the only signal.                                                                                       | `public/css/app.css` (`.health__item`, `.health__dot`) |

### Minor

| #   | Finding                                                                       | Location                       |
| --- | ----------------------------------------------------------------------------- | ------------------------------ |
| m1  | Stats use tabular mono figures with captions; each stat links to its section. | `src/ui/routes.ts` (dashboard) |

## 4. Calendar (`/calendar`, `/calendar?view=month`)

### Blocking

None.

### Major

| #   | Finding                                                                                                                                                                                     | Location                                |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------- |
| M1  | Week view: day cards with `<time>`-style mono headings, episode list. Under 760px the month grid collapses to an agenda list (`.calendar__month-list`), day cells hide/show per breakpoint. | `public/css/app.css:1853-1900`, `:2032` |
| M2  | Filter/view chips use `aria-current="page"` on the active chip.                                                                                                                             | `public/css/app.css:1484`               |

### Minor

| #   | Finding                                                          | Location                      |
| --- | ---------------------------------------------------------------- | ----------------------------- |
| m1  | Episode rows link to the series detail; codes use `table__mono`. | `src/ui/routes.ts` (calendar) |

## 5. Queue (`/queue`)

### Blocking

None.

### Major

| #   | Finding                                                                                                                            | Location                                                                                            |
| --- | ---------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| M1  | Queue lives inside the authenticated shell (not a standalone raw page).                                                            | `src/modules/downloads/routes.ts:256` (`/queue` inside `downloadsRoutes`, mounted under `withAuth`) |
| M2  | Progress bars use `role="progressbar"` with `aria-valuemin="0"`, `aria-valuemax="100"`, `aria-valuenow` and a release-title label. | `public/css/app.css` (`.progress`); `src/modules/downloads/routes.ts`                               |
| M3  | Status badges carry the state word (downloading/paused/failed/completed/grabbed) so colour is not the only signal.                 | `src/ui/html.ts` (`badge`)                                                                          |
| M4  | 15s live polling via `/api/queue`; pauses when the tab is hidden (`document.hidden`); polling indicator in markup.                 | `public/js/app.js:225-310`                                                                          |
| M5  | POST queue actions (pause/resume/delete/retry) return 200 HTML containing the release title; CSRF injected via the pipeline.       | `src/modules/downloads/routes.ts:267`, `:294`, `:321`, `:334`; `src/core/app.ts:272`                |

### Minor

| #   | Finding                                                        | Location                          |
| --- | -------------------------------------------------------------- | --------------------------------- |
| m1  | Queue stats row: active/downloading counts as tabular figures. | `src/modules/downloads/routes.ts` |

## 6. History (`/history`)

### Blocking

None.

### Major

| #   | Finding                                                                                                                           | Location                                            |
| --- | --------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------- |
| M1  | History table: When / Event / Data columns; event badge carries the event type word; data JSON-escaped in mono.                   | `src/ui/routes.ts` (history, ~1509)                 |
| M2  | Pagination shows "Showing X–Y of Z · page N of P" with Previous/Next links; disabled states omitted rather than disabled buttons. | `src/ui/html.ts` (`pagination`); `src/ui/routes.ts` |

### Minor

| #   | Finding                                          | Location           |
| --- | ------------------------------------------------ | ------------------ |
| m1  | Empty history renders a muted "No history" line. | `src/ui/routes.ts` |

## 7. Libraries (`/tv`, `/movies`)

### Blocking

None.

### Major

| #   | Finding                                                                                                                                                                                          | Location                                                                                               |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------ |
| M1  | Filter chips ("All", "Monitored", "Missing", "Downloading") with `aria-current="page"`; always-visible GET search form with `role="search"`, visible label, `type="search"`, pre-filled `value`. | `src/modules/tv/views.ts` (`filterChips`, `movieListPage`/`tvListPage`); `src/modules/movies/views.ts` |
| M2  | Toolbar wraps filter + search + primary "Add" action; wraps on narrow screens.                                                                                                                   | `public/css/app.css:1494` (`.toolbar`)                                                                 |
| M3  | Table rows: frame code (mono), title link, status badge, quality, detail link. Under 760px with JS, `<th>` text is copied into `data-label` and the table renders as labelled cards.             | `public/css/app.css:1254`, `:1303` (`.js .table td::before`, `content: attr(data-label)`)              |
| M4  | Empty states carry a title, description, and an action link ("Add a movie/series").                                                                                                              | `src/ui/html.ts` (`emptyState`)                                                                        |

### Minor

| #   | Finding                                                                                             | Location                                                    |
| --- | --------------------------------------------------------------------------------------------------- | ----------------------------------------------------------- |
| m1  | Frame codes (`#001`) are monospace and coloured `--color-text-subtle` (5.30:1 dark / 4.79:1 light). | `src/ui/html.ts` (`frameCode`); `public/css/app.css` tokens |

## 8. Detail pages (`/tv/:id`, `/movies/:id`)

### Blocking

None.

### Major

| #   | Finding                                                                                                                                                                                                                     | Location                                                                                    |
| --- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| M1  | Page head shows `MOVIES / FRAME <code>` or `TV / FRAME <code>` plus the `h1` title; one `h1` per page.                                                                                                                      | `src/modules/tv/views.ts` (`detailPage`); `src/modules/movies/views.ts` (`movieDetailPage`) |
| M2  | Facts card: label/value grid — Status, Monitoring, Studio, Release date, Runtime, Certification, Quality profile, Root folder, Provider/ProviderId. Studio/release/runtime/certification on movies; seasons/episodes on TV. | `src/modules/movies/views.ts` (`movieDetailPage`); `src/modules/tv/views.ts` (`detailPage`) |
| M3  | Action row: Refresh metadata (POST form), Search, Edit, Import, Delete (danger). All forms CSRF-injected by the pipeline.                                                                                                   | `src/modules/movies/views.ts`; `src/core/app.ts:272`                                        |
| M4  | Media files and history tables become cards under 760px with JS.                                                                                                                                                            | `public/css/app.css:1254`                                                                   |

### Minor

| #   | Finding                                                         | Location                      |
| --- | --------------------------------------------------------------- | ----------------------------- |
| m1  | "No media files" / "No history yet" empty states with guidance. | `src/modules/movies/views.ts` |

## 9. Add / configure / edit / delete (`/tv/add`, `/tv/:id/edit`, `/tv/:id/delete`, `/movies/add`, `/movies/:id/edit`, `/movies/:id/delete`)

### Blocking

None.

### Major

| #   | Finding                                                                                                                                                             | Location                                                                                                                               |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| M1  | Configure pages (series: title/monitor/root folder/quality profile; movie: + year) use visible labels, required attributes, selects with "None" placeholder, hints. | `src/modules/tv/views.ts` (`seriesConfigurePage`); `src/modules/movies/views.ts` (`movieConfigurePage`)                                |
| M2  | Edit pages pre-fill monitoring/root folder/quality profile; "Cancel" links back to detail.                                                                          | `src/modules/tv/views.ts` (`seriesEditPage`); `src/modules/movies/views.ts` (`movieEditPage`)                                          |
| M3  | Delete pages confirm with a "Delete files on disk" checkbox and a danger button; `data-confirm` guard in JS.                                                        | `src/modules/tv/views.ts` (`seriesDeletePage`); `src/modules/movies/views.ts` (`movieDeletePage`); `public/js/app.js` (`data-confirm`) |
| M4  | All POST forms receive `name="cevarr_csrf"` hidden input via `injectCsrfFields`; unsafe-method POSTs are validated in `onBeforeHandle`.                             | `src/core/auth/csrf.ts:40`; `src/core/app.ts:212-245`                                                                                  |

### Minor

| #   | Finding                                                                                                  | Location                                                                                |
| --- | -------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| m1  | Add search page posts a pre-filled `query` to TMDB; masked TMDB key hint with link to metadata settings. | `src/modules/tv/views.ts` (`tvAddPage`); `src/modules/movies/views.ts` (`movieAddPage`) |

## 10. Search and manual search (`/search`, `/tv/:id/search`, `/movies/:id/search`)

### Blocking

None.

### Major

| #   | Finding                                                                                                                                                                 | Location                                                                                           |
| --- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| M1  | Global `/search` feeds the topbar combobox via `/api/search` (debounced, GET, JSON).                                                                                    | `src/ui/routes.ts` (`/api/search`); `public/js/app.js` (debounced fetch)                           |
| M2  | Manual search per item: GET search form with pre-filled `query`, quality-profile ladder table, releases table with accepted/rejected badges and per-release Grab forms. | `src/modules/tv/views.ts` (`manualSearchPage`); `src/modules/movies/views.ts` (`manualSearchPage`) |
| M3  | Grab only for accepted releases; rejected show "—" plus reason.                                                                                                         | `src/modules/movies/views.ts` (`manualSearchPage`)                                                 |

### Minor

| #   | Finding                                                                               | Location                                                                                       |
| --- | ------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| m1  | Import form: source-path field + completed-downloads table with per-row Import forms. | `src/modules/tv/views.ts` (`importFormPage`); `src/modules/movies/views.ts` (`importFormPage`) |

## 11. Settings (`/settings`, all sections)

### Blocking

None.

### Major

| #   | Finding                                                                                                                                                                                                                                                                                                     | Location                                                         |
| --- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------- |
| M1  | Sticky section nav (`aria-label="Settings sections"`, `aria-current="page"`); under 900px sections become wrapping chips.                                                                                                                                                                                   | `src/ui/routes.ts:176` (`sectionNav`); `public/css/app.css:1880` |
| M2  | Each section renders its own fields: general (app name, timezone), metadata (TMDB key), indexers (Torznab URL + "Add indexer"), download clients, quality profiles (create profile), root folders (add/delete), jobs, blocklist, modules, about. Indexers section no longer renders download-client fields. | `src/ui/routes.ts:248-713`                                       |
| M3  | Root-folder add/delete and quality-profile edit POST handlers exist; metadata form uses `key`/`value`; scan root folders populated; scan execute is a POST form.                                                                                                                                            | `src/ui/routes.ts`                                               |
| M4  | Every settings POST is CSRF-protected (session required, token injected/validated).                                                                                                                                                                                                                         | `src/core/app.ts:212-245`                                        |

### Minor

| #   | Finding                                      | Location                             |
| --- | -------------------------------------------- | ------------------------------------ |
| m1  | About section shows version and module list. | `src/ui/routes.ts` (`aboutSettings`) |

## 12. Scan (`/scan`)

### Blocking

None.

### Major

| #   | Finding                                                                                                                      | Location                               |
| --- | ---------------------------------------------------------------------------------------------------------------------------- | -------------------------------------- |
| M1  | Root folders listed with module chips (TV/Movies); empty state when no folders; scan executed via POST form (CSRF-injected). | `src/ui/routes.ts` (`scanPage`, ~1243) |

## 13. CSS/JS assets (`public/css/app.css`, `public/js/app.js`)

### Blocking

None.

### Major

| #   | Finding                                                                                                                                                         | Location                                              |
| --- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------- |
| M1  | Static assets served from `publicDir` under `/css/*` and `/js/*`, path-traversal-safe, no session required, correct MIME types (`text/css`, `text/javascript`). | `src/core/app.ts:159-165`; `src/core/static.ts:14-59` |
| M2  | JS boot script sets `data-color-scheme` before first paint from `localStorage["cevarr-theme"]`; default dark.                                                   | `public/js/app.js` (theme block)                      |
| M3  | `prefers-reduced-motion: reduce` removes transitions/transforms; nothing pulses or loops.                                                                       | `public/css/app.css` (motion layer)                   |
| M4  | No horizontal scroll at 360px: `.stat-grid`/` .ops-grid` use `minmax(min(150px,100%),1fr)`; tables scroll inside `.table-wrap` only when JS is off.             | `public/css/app.css:1692`, `:1730`, `:1254`           |

### Minor

| #   | Finding                                                          | Location         |
| --- | ---------------------------------------------------------------- | ---------------- |
| m1  | `public/js/**` ignored by oxlint (vanilla JS, not type-checked). | `.oxlintrc.json` |

## 14. Colour contrast (WCAG AA)

Dark canvas `#0d0f0e` / light paper `#f2efe6`. All body text ≥14.96:1; muted ≥5.08:1; status colours ≥8.43:1 dark / ≥5.15:1 light; link ≥5.92:1 light / ≥11.77:1 dark; input borders ≥3:1 against surface. Amber accent `#f2a93b` with ink `#1a1206` (9.28:1). Token table in `DESIGN.md`.

## Summary

- Blocking findings: **0**
- Major findings: **0** (all resolved during implementation)
- Minor findings: informational only

Gate: `bun run verify` → 250 pass / 0 fail, tsc clean, oxlint clean, oxfmt clean.
