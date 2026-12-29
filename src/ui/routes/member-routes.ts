/* eslint-disable typescript/no-deprecated -- trusted same-origin form parsing */
import type { AnyElysia, Elysia } from "elysia";
import {
  addMember,
  findMember,
  removeMember,
  setAutoApprove,
  setMemberEnabled,
  setMemberPassword,
} from "../../core/auth/members";
import type { Member } from "../../core/auth/members";
import { MIN_PASSWORD_LENGTH } from "../../core/auth/passwords";
import { redirectWithFlash } from "../flash";
import type { FlashType } from "../flash";
import { MOST_OPEN_REQUESTS } from "./member-settings";
import { formValue } from "./responses";
import { rejectedAdd } from "./settings-routes";
import type { SettingsRoutesDeps } from "./settings-routes";

const MAX_NAME_LENGTH = 64;

function back(type: FlashType, message: string): Response {
  return redirectWithFlash("/settings?section=members", { type, message });
}

function gone(): Response {
  return back("error", "That member is no longer there.");
}

function nameProblem(username: string): string | null {
  if (username === "") {
    return "Enter a username.";
  }
  return username.length > MAX_NAME_LENGTH
    ? `Use at most ${String(MAX_NAME_LENGTH)} characters for the username.`
    : null;
}

/** How many requests a member can have, and whether they wait for the admin. */
function withRequestSettings(app: AnyElysia, { db, logger, settings }: SettingsRoutesDeps): AnyElysia {
  return (app as Elysia)
    .post("/settings/members/requests", async ({ request }): Promise<Response> => {
      const form = await request.formData();
      const limit = Number(formValue(form, "openRequests"));
      if (!Number.isInteger(limit) || limit < 1 || limit > MOST_OPEN_REQUESTS) {
        return back("error", `Enter a number from 1 to ${String(MOST_OPEN_REQUESTS)}. The limit is unchanged.`);
      }
      settings.set("requests.openLimit", String(limit));
      return back("success", `A member can have ${String(limit)} open requests.`);
    })
    .post("/settings/members/:id/auto-approve", async ({ params, request }): Promise<Response> => {
      const form = await request.formData();
      const autoApprove = formValue(form, "autoApprove") === "true";
      const member = findMember(db, params.id);
      if (member === null) {
        return gone();
      }
      const { id, username } = member;
      setAutoApprove(db, id, autoApprove);
      logger.info(autoApprove ? "requests approved at once" : "requests wait for the admin", { username });
      return back(
        "success",
        autoApprove
          ? `What ${username} asks for from now on is added at once.`
          : `What ${username} asks for waits for you.`,
      );
    });
}

export function withMemberRoutes(app: AnyElysia, deps: SettingsRoutesDeps): AnyElysia {
  const { db, logger } = deps;
  const withMember = (id: string, act: (member: Member) => Response): Response => {
    const member = findMember(db, id);
    return member === null ? gone() : act(member);
  };
  return (withRequestSettings(app, deps) as Elysia)
    .post("/settings/members", async ({ request }): Promise<Response> => {
      const form = await request.formData();
      const username = (formValue(form, "username") ?? "").trim();
      const password = formValue(form, "password") ?? "";
      const problem = nameProblem(username);
      if (problem !== null) {
        return rejectedAdd(deps, "members", form, problem);
      }
      if (password.length < MIN_PASSWORD_LENGTH) {
        return rejectedAdd(deps, "members", form, "Enter a password of at least eight characters.");
      }
      if (!(await addMember(db, username, password))) {
        return rejectedAdd(deps, "members", form, `There is already an account named ${username}.`);
      }
      logger.info("member added", { username });
      return back("success", `${username} can sign in now.`);
    })
    .post("/settings/members/password", async ({ request }): Promise<Response> => {
      const form = await request.formData();
      const member = findMember(db, formValue(form, "member") ?? "");
      const password = formValue(form, "password") ?? "";
      if (member === null) {
        return gone();
      }
      if (password.length < MIN_PASSWORD_LENGTH) {
        return back("error", "Use at least eight characters. The password is unchanged.");
      }
      if (!(await setMemberPassword(db, member.id, password))) {
        return gone();
      }
      logger.info("member password set", { username: member.username });
      return back("success", `New password set for ${member.username}, who is logged out everywhere.`);
    })
    .post("/settings/members/:id/enabled", async ({ params, request }): Promise<Response> => {
      const form = await request.formData();
      const enabled = formValue(form, "enabled") === "true";
      return withMember(params.id, ({ id, username }) => {
        setMemberEnabled(db, id, enabled);
        logger.info(enabled ? "member enabled" : "member disabled", { username });
        return back(
          "success",
          enabled ? `${username} can sign in again.` : `${username} is logged out everywhere and cannot sign in.`,
        );
      });
    })
    .post("/settings/members/:id/delete", ({ params }): Response =>
      withMember(params.id, ({ id, username }) => {
        removeMember(db, id);
        logger.info("member removed", { username });
        return back("success", `The account of ${username} is removed.`);
      }),
    );
}
