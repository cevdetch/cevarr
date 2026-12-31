import { randomBytes } from "node:crypto";

const CSRF_TOKEN_BYTES = 32;
const CSRF_HEADER = "x-csrf-token";
const CSRF_FIELD = "csrf_token";

export function newCsrfToken(): string {
  return randomBytes(CSRF_TOKEN_BYTES).toString("hex");
}

export function csrfHeaderName(): string {
  return CSRF_HEADER;
}

export function csrfFieldName(): string {
  return CSRF_FIELD;
}

const TOKEN = /^[0-9a-f]{64}$/u;
const MASKED_TOKEN = /^(?<mask>[0-9a-f]{64})(?<masked>[0-9a-f]{64})$/u;

function combine(left: string, right: string): string {
  const other = Buffer.from(right, "hex");
  return Buffer.from(Buffer.from(left, "hex").map((byte, index) => byte ^ (other[index] ?? 0))).toString("hex");
}

/**
 * The token as a page carries it, different each time. Pages are compressed and can repeat text from
 * their address; with the same token in every page, the size of the answers would give it away.
 */
export function maskCsrfToken(token: string): string {
  if (!TOKEN.test(token)) {
    return token;
  }
  const mask = newCsrfToken();
  return mask + combine(token, mask);
}

function unmask(token: string): string {
  const parts = MASKED_TOKEN.exec(token)?.groups;
  return parts?.mask === undefined || parts.masked === undefined ? token : combine(parts.masked, parts.mask);
}

export function validateCsrfToken(expected: string | undefined, sent: string | undefined): boolean {
  if (expected === undefined || sent === undefined) {
    return false;
  }
  const actual = unmask(sent);
  if (expected.length !== actual.length) {
    return false;
  }
  for (let index = 0; index < expected.length; index++) {
    if (expected.codePointAt(index) !== actual.codePointAt(index)) {
      return false;
    }
  }
  return true;
}

const POST_FORM = /<form\b[^>]*\bmethod\s*=\s*["']post["'][^>]*>/giu;
const CSRF_INPUT_MARKER = `name="${CSRF_FIELD}"`;

export function injectCsrfFields(html: string, token: string): string {
  return html.replaceAll(POST_FORM, (tag) => {
    if (tag.includes(CSRF_INPUT_MARKER) || tag.includes(`name='${CSRF_FIELD}'`)) {
      return tag;
    }
    return `${tag}<input type="hidden" name="${CSRF_FIELD}" value="${token}" />`;
  });
}
