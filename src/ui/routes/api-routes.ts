import type { AnyElysia, Elysia } from "elysia";
import { acceptsAccessKey, API_ROOT, CALENDAR_FEED } from "../../core/auth/access-keys";
import { requestOrigin } from "../../core/auth/sessions";
import { calendarAnswer, calendarFeed, queueAnswer, statusAnswer } from "./api-answers";
import type { ApiDeps } from "./api-answers";

function json(body: object, status = 200): Response {
  return Response.json(body, { status, headers: { "cache-control": "no-store" } });
}

function refusal(message: string, status: number): Response {
  return json({ error: message }, status);
}

/** The key of a request; it is not read from the address, which ends up in logs. */
function givenKey({ headers }: Request): string | null {
  const bearer = /^Bearer +(?<key>\S+)$/iu.exec(headers.get("authorization") ?? "");
  return headers.get("x-api-key") ?? bearer?.groups?.key ?? null;
}

/** One way in for every address of the API, so that none can be added without the check. */
async function answerApi(deps: ApiDeps, request: Request): Promise<Response> {
  if (!acceptsAccessKey(deps.settings, "api", givenKey(request))) {
    return refusal("This needs the API key, in the header X-Api-Key. An admin makes one in the settings.", 401);
  }
  const { pathname, searchParams } = new URL(request.url);
  switch (pathname.slice(API_ROOT.length)) {
    case "status": {
      return json(await statusAnswer(deps));
    }
    case "queue": {
      return json(queueAnswer(deps));
    }
    case "calendar": {
      const answer = calendarAnswer(deps, searchParams);
      return typeof answer === "string" ? refusal(answer, 400) : json(answer);
    }
    default: {
      return refusal("There is no such address. The API has status, queue and calendar.", 404);
    }
  }
}

function answerFeed(deps: ApiDeps, request: Request): Response {
  // Calendar apps can send nothing but the address.
  if (!acceptsAccessKey(deps.settings, "calendar", new URL(request.url).searchParams.get("key"))) {
    return new Response("This calendar address is not valid. An admin makes a new one in the settings.", {
      status: 401,
      headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" },
    });
  }
  return new Response(calendarFeed(deps, requestOrigin(request)), {
    headers: { "content-type": "text/calendar; charset=utf-8", "cache-control": "no-store" },
  });
}

/** What other programs can read, each with its own key. */
export function withApiRoutes(app: AnyElysia, deps: ApiDeps): AnyElysia {
  return (app as Elysia)
    .get(`${API_ROOT}*`, async ({ request }): Promise<Response> => {
      const response = await answerApi(deps, request);
      return response;
    })
    .get(CALENDAR_FEED, ({ request }): Response => answerFeed(deps, request));
}
