/* eslint-disable typescript/no-deprecated -- trusted same-origin form parsing */
import type { AnyElysia, Elysia } from "elysia";
import type { Database } from "bun:sqlite";
import { requestSession } from "../../core/auth/request-session";
import { readCoreSettings } from "../../core/core-settings";
import { redirectTo } from "../../core/errors";
import { isLibraryModule } from "../../core/libraries";
import type { LibraryModule } from "../../core/libraries";
import type { Logger } from "../../core/logging";
import { createRequests } from "../../core/requests/requests";
import type { AskResult } from "../../core/requests/requests";
import type { RequestSource, RequestSources } from "../../core/requests/types";
import type { SettingsService } from "../../core/settings";
import { redirectWithFlash } from "../flash";
import type { FlashType } from "../flash";
import { memberPage } from "../member-layout";
import { MAX_QUERY_LENGTH, requestsCard, resultsCard, searchCard, searchFailedCard } from "./request-views";
import { formValue } from "./responses";

export interface RequestRoutesDeps {
  readonly db: Database;
  readonly logger: Logger;
  readonly settings: SettingsService;
  readonly requestSources?: RequestSources;
}

const MAX_RESULTS = 30;

const NOT_ADDED: Readonly<Record<Exclude<AskResult, "added" | "limit">, string>> = {
  mine: "You asked for it already.",
  asked: "Someone asked for it already.",
  ready: "It is in the library already.",
  downloading: "It is downloading already.",
  searching: "It is being looked for already.",
  upcoming: "It is in the library already, and not yet released.",
};

function back(type: FlashType, message: string): Response {
  return redirectWithFlash("/requests", { type, message });
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

interface MemberActions {
  readonly list: (userId: string) => Response;
  readonly search: (userId: string, request: Request) => Promise<Response>;
  readonly ask: (userId: string, request: Request) => Promise<Response>;
  readonly withdraw: (userId: string, request: Request) => Promise<Response>;
}

function memberActions({ db, logger, settings, requestSources }: RequestRoutesDeps): MemberActions {
  const sources: RequestSources = requestSources ?? new Map<LibraryModule, RequestSource>();
  const requests = createRequests({ db, settings, sources });
  const show = (body: string): Response => memberPage(body, { title: "Requests", active: "/requests", settings });
  const chosen = (value: string | null): readonly [LibraryModule, RequestSource] | null => {
    const source = isLibraryModule(value) ? sources.get(value) : undefined;
    return isLibraryModule(value) && source !== undefined ? [value, source] : null;
  };

  async function search(userId: string, request: Request): Promise<Response> {
    const { searchParams } = new URL(request.url);
    const query = (searchParams.get("query") ?? "").trim().slice(0, MAX_QUERY_LENGTH);
    const choice = chosen(searchParams.get("library"));
    if (choice === null || query === "") {
      return redirectTo("/requests");
    }
    const [library, source] = choice;
    const form = searchCard(sources, { library, query });
    try {
      const hits = await source.search(query);
      const found = hits
        .slice(0, MAX_RESULTS)
        .map((hit) => ({ hit, taken: requests.taken(userId, library, hit.providerId) }));
      return show(`${form}${resultsCard({ library, query }, found)}`);
    } catch (error) {
      logger.error("request search failed", { library, error: messageOf(error) });
      return show(`${form}${searchFailedCard(library)}`);
    }
  }

  async function ask(userId: string, request: Request): Promise<Response> {
    const form = await request.formData();
    const choice = chosen(formValue(form, "library"));
    if (choice === null) {
      return back("error", "That kind of title cannot be asked for.");
    }
    const [library, source] = choice;
    let title;
    try {
      title = await source.lookup(formValue(form, "providerId") ?? "");
    } catch (error) {
      logger.error("requested title not read", { library, error: messageOf(error) });
      return back("error", "The title could not be looked up. Try again later.");
    }
    if (title === null) {
      return back("error", "That title was not found.");
    }
    const result = requests.ask(userId, library, title);
    if (result === "added") {
      logger.info("title requested", { library, title: title.title });
      return back("success", `You asked for ${title.title}.`);
    }
    if (result === "limit") {
      const most = String(readCoreSettings(settings).openRequests);
      return back(
        "error",
        `No more than ${most} of your requests can wait at once. Withdraw one, or wait for the admin.`,
      );
    }
    return back("info", NOT_ADDED[result]);
  }

  return {
    list: (userId) =>
      show(`${searchCard(sources)}${requestsCard(requests.listOf(userId), readCoreSettings(settings).timezone)}`),
    search,
    ask,
    withdraw: async (userId, request): Promise<Response> => {
      const form = await request.formData();
      return requests.withdraw(userId, Number(formValue(form, "id")))
        ? back("success", "The request is withdrawn.")
        : back("error", "That request can no longer be withdrawn.");
    },
  };
}

export function withRequestRoutes(app: AnyElysia, deps: RequestRoutesDeps): AnyElysia {
  const actions = memberActions(deps);
  /** The admin adds titles directly, so these pages are for members only. */
  const forMember =
    (act: (userId: string, request: Request) => Response | Promise<Response>) =>
    async ({ request }: { readonly request: Request }): Promise<Response> => {
      const session = requestSession(deps.db, request);
      if (session?.role !== "member") {
        return redirectTo("/");
      }
      const response = await act(session.userId, request);
      return response;
    };
  return (app as Elysia)
    .get("/requests", forMember(actions.list))
    .get("/requests/search", forMember(actions.search))
    .post("/requests", forMember(actions.ask))
    .post("/requests/withdraw", forMember(actions.withdraw));
}
