/* eslint-disable typescript/no-deprecated -- trusted same-origin form parsing */
import type { AnyElysia, Elysia } from "elysia";
import { addJellyfinMember, listMembers } from "../../core/auth/members";
import { createJellyfinUsers } from "../../core/media-servers/jellyfin-users";
import { MediaServerError } from "../../core/media-servers/types";
import { redirectWithFlash } from "../flash";
import type { FlashType } from "../flash";
import { jellyfinMembersPage } from "./jellyfin-members";
import { formValue, page } from "./responses";
import type { SettingsRoutesDeps } from "./settings-routes";

const PAGE = "/settings/members/jellyfin";
const MEMBERS = "/settings?section=members";

function answer(to: string, type: FlashType, message: string): Response {
  return redirectWithFlash(to, { type, message });
}

/** Says on the members page what Jellyfin did wrong. */
async function orProblem(act: () => Promise<Response>): Promise<Response> {
  try {
    return await act();
  } catch (error) {
    if (error instanceof MediaServerError) {
      return answer(MEMBERS, "error", error.message);
    }
    throw error;
  }
}

export function withJellyfinMemberRoutes(app: AnyElysia, deps: SettingsRoutesDeps): AnyElysia {
  const { db, logger } = deps;
  const jellyfin = createJellyfinUsers(deps.settings);
  return (app as Elysia)
    .get(PAGE, async (): Promise<Response> => {
      const response = await orProblem(async () => {
        const body = jellyfinMembersPage(await jellyfin.list(), listMembers(db));
        const crumb = { label: "Members", href: MEMBERS };
        return page(deps, body, "Add from Jellyfin", "/settings", 200, undefined, crumb);
      });
      return response;
    })
    .post(PAGE, async ({ request }): Promise<Response> => {
      const form = await request.formData();
      return orProblem(async () => {
        const user = await jellyfin.byId(formValue(form, "user") ?? "");
        if (user === null) {
          return answer(PAGE, "error", "Jellyfin no longer has that user, or does not let them sign in.");
        }
        if (!addJellyfinMember(db, user)) {
          return answer(PAGE, "error", `There is already an account named ${user.name}.`);
        }
        logger.info("member added from jellyfin", { username: user.name });
        return answer(PAGE, "success", `${user.name} can sign in now, with the password from Jellyfin.`);
      });
    });
}
