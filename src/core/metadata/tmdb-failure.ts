import { TmdbError } from "./types";

/** Says why a TMDB search failed, without repeating anything the request carried. */
export function tmdbSearchFailure(error: unknown): string {
  if (!(error instanceof TmdbError)) {
    return "TMDB could not be reached. Check the connection and try again.";
  }
  return error.isInvalidKey
    ? "TMDB did not accept the API key, or none is set."
    : "TMDB could not complete the search. Try again later.";
}
