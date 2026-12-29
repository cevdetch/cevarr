import type { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { loadConfig, openDatabase } from "./core";
import { resetPassword } from "./core/auth/account";
import { MIN_PASSWORD_LENGTH } from "./core/auth/passwords";

const CTRL_C = String.fromCodePoint(3);
const BACKSPACE = String.fromCodePoint(8);
const DELETE = String.fromCodePoint(127);

/** The lines typed or piped in. In raw mode the terminal edits nothing, so erasing happens here. */
export async function* typedLines(input: AsyncIterable<Uint8Array>): AsyncGenerator<string, undefined> {
  const decoder = new TextDecoder();
  let line: string[] = [];
  let previous = "";
  for await (const chunk of input) {
    for (const char of decoder.decode(chunk, { stream: true })) {
      if (char === CTRL_C) {
        return undefined;
      }
      if (char === "\r" || (char === "\n" && previous !== "\r")) {
        yield line.join("");
        line = [];
      } else if (char === BACKSPACE || char === DELETE) {
        line.pop();
      } else if (char !== "\n") {
        line.push(char);
      }
      previous = char;
    }
  }
  if (line.length > 0) {
    yield line.join("");
  }
  return undefined;
}

/** Asks twice on a terminal; a piped password is one line. */
async function readPassword(): Promise<string> {
  const { stdin, stdout } = process;
  const lines = typedLines(stdin);
  const ask = async (label: string): Promise<string> => {
    stdout.write(label);
    const { value } = await lines.next();
    stdout.write("\n");
    if (value === undefined) {
      throw new Error("Cancelled. The password is unchanged.");
    }
    return value;
  };
  if (!stdin.isTTY) {
    const { value } = await lines.next();
    return value ?? "";
  }
  stdin.setRawMode(true);
  try {
    const password = await ask("New password: ");
    if (password !== (await ask("New password again: "))) {
      throw new Error("The two passwords are not the same. The password is unchanged.");
    }
    return password;
  } finally {
    stdin.setRawMode(false);
    stdin.pause();
  }
}

async function reset(username: string | undefined): Promise<string> {
  const { databasePath } = loadConfig();
  if (!existsSync(databasePath)) {
    throw new Error(`No database at ${databasePath}. Set CEVARR_DATA_DIR to the data folder.`);
  }
  const password = await readPassword();
  if (password.length < MIN_PASSWORD_LENGTH) {
    throw new Error("Use at least eight characters. The password is unchanged.");
  }
  const db: Database = openDatabase(databasePath);
  try {
    const account = await resetPassword(db, password, username);
    if (account === null) {
      throw new Error(
        username === undefined
          ? "There is no admin yet. Open /setup in the browser to create one."
          : `There is no account named ${username}. No password was changed.`,
      );
    }
    return `New password set for ${account.username}. Every device is logged out.`;
  } finally {
    db.close();
  }
}

/** The `reset-password [username]` command: works while Cevarr runs, and without it. */
export async function runResetPassword(username: string | undefined): Promise<void> {
  try {
    process.stdout.write(`${await reset(username)}\n`);
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
