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

export function validateCsrfToken(
  expected: string | undefined,
  actual: string | undefined,
): boolean {
  if (expected === undefined || actual === undefined) {
    return false;
  }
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
