# Cevarr coding standards

Judgement calls only. Mechanical rules (syntax, banned APIs, import shapes, formatting) are enforced by `bun run verify` (bun lint --type-aware, bun check, bun fmt --check, knip); this file does not restate them.

## Commit discipline

- One change per commit. Conventional Commits (`feat:`, `fix:`, `chore(deps):`, `refactor:`, `docs:`).
- Split unrelated changes even when they touch the same files (a dependency bump plus a behavior fix are two commits).

## Elysia v2 error handling (cevarr runs `elysia@^2.0.0-rc.7`)

- `.onError` receives `{ error, request, set }` — there is no `code` field in rc.7.
- Match v1 `NOT_FOUND` with `error instanceof NotFound` (import `NotFound` from `"elysia"`), never `code === "NOT_FOUND"`.
- `HttpError` / `AppError` statuses flow through `errorToStatus()` in `src/core/errors.ts`; do not re-map them in the hook.
- Body shape: `{ ok: false, error: "Not Found" }` / `{ ok: false, error: "Internal Server Error" }`.

## Security headers (preserved exactly)

- `x-request-id` (per-request UUID), `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer` — set in `.onRequest` on every request.

## Cookies

- `cevarr_session` and `cevarr_csrf`: `Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000` (30 days). Logout clears with `Max-Age=0`.
- Never log cookie values or session IDs in plain text beyond the request-id field.

## Domain model (Glossary terms)

- Do not change the domain model: module, activation, item, library, root folder, grab, download, import, monitor, wanted, queue, history, calendar, media file, naming template, import mode, etc. are defined in `GLOSSARY.md` and `docs/adr/`. Unrelated to Elysia migration; do not touch.
- Auth logic and database code may change only if Elysia v2 requires it.

## Verification

- `bun run verify` must pass on every change (test + bun check + bun lint --type-aware + bun fmt --check + knip).
- Pre-commit hook (`.husky/pre-commit`) runs the gate automatically.

## What this file is NOT for

- Do not add rules that tooling already enforces (lint categories, strict compiler flags, printWidth/quotes/semi/trailing-comma). A standards file that duplicates a linter rule goes stale and drifts; trust the gate instead.
- Do not add syntactic bans that can be expressed as a lint rule — put them in `.oxlintrc.json` instead.
