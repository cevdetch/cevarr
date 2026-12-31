# Contributing

Bug reports, ideas and pull requests are welcome. Use the **Bug report** or **Feature
request** form, and follow the [code of conduct](CODE_OF_CONDUCT.md). Report security
problems as described in [SECURITY.md](SECURITY.md).

Talk about it in an issue before you build something large, such as a new module, a new
download client or a change to the database. A small fix can go straight to a pull
request.

## Setup

You need [Bun](https://bun.com) in the version that `packageManager` in
[`package.json`](package.json) names.

```bash
bun install
bun run dev
```

Cevarr then answers at `http://localhost:3000` and starts with its setup page. `data/` is
ignored by Git. The setup page asks for a free TMDB key, which finds movies and series.

## Before a pull request

```bash
bun run format
bun run verify
bun run build
```

`bun run verify` runs the tests, the type check, the linter, the format check and a search
for unused code. CI runs the same commands.

- One change per pull request, so that it can be reverted on its own.
- The title is a [Conventional Commit](https://www.conventionalcommits.org), such as
  `fix(queue): keep the filter after a refresh`. It becomes the commit and the line in the
  changelog.
- A fix comes with a test that fails without it.
- Tests never call the real internet. `tests/fixtures/` has stand-ins for the services.

## Where things are

| Folder         | What it holds                                                                     |
| -------------- | --------------------------------------------------------------------------------- |
| `src/core/`    | What every library shares: releases, downloads, imports, jobs, settings, accounts |
| `src/modules/` | Movies, TV and anime, music, books, subtitles and downloads, each with a manifest |
| `src/ui/`      | The page shell, shared parts and the pages that belong to no module               |
| `public/`      | One stylesheet, the scripts and the icons                                         |
| `migrations/`  | Numbered SQL files, applied in order at the start                                 |
| `tests/`       | Unit, integration and end-to-end tests                                            |

[`src/core/modules.ts`](src/core/modules.ts) defines what a module can bring along: pages,
settings, jobs, navigation and reactions to events.

## How Cevarr is built

- **Off means off.** A module or an integration that is switched off leaves no page, no
  menu entry, no job and no request behind.
- **Libraries are data.** Code asks [`src/core/libraries.ts`](src/core/libraries.ts) what a
  library can do instead of comparing its name with `"tv"` or `"movies"`.
- **Pages come from the server.** Pages and forms work without JavaScript; the scripts only
  make them nicer. There is no client framework and no build step for the browser.
- **Accessible at every size.** Pages aim at WCAG 2.2 AA, work from 360 pixels upwards, by
  keyboard, and in the dark and the light theme.
- **Files are precious.** What gets deleted or replaced goes to the recycle folder, and an
  action that cannot be undone says so first.
- **Few dependencies.** A new one needs a reason that a small function cannot meet.
- **Members see little.** A new route is for admins only unless
  `tests/integration/member-access.test.ts` lists it.

A database change is a new file in `migrations/core/` with the next number. A file that
was merged never changes again.

## Words

Texts in the interface are plain and short, say what happens, and use the same word for
the same thing everywhere. An error says what to do next.

## Licence

Cevarr is under the [GNU AGPL, version 3 or later](https://www.gnu.org/licenses/agpl-3.0.html). A contribution is accepted under
the same licence.
