/** What a member may open besides the public pages. Everything else is the admin's. */
const MEMBER_ROUTES: ReadonlySet<string> = new Set([
  "GET /account",
  "POST /account/password",
  "POST /account/logout",
  "POST /logout",
]);

/** Where a member lands after signing in. */
export const MEMBER_HOME = "/account";

export function memberMayOpen(method: string, pathname: string): boolean {
  return MEMBER_ROUTES.has(`${method} ${pathname}`);
}
