import { describe, expect, test } from "bun:test";
import { runInNewContext } from "node:vm";

/** A function as the browser script defines it. */
async function loadFunction<Signature>(name: string): Promise<Signature> {
  const source = await Bun.file("public/js/app.js").text();
  const own = new RegExp(`const ${name} = [\\s\\S]*?;\\n(?=\\n)`, "u").exec(source)?.[0] ?? "";
  return runInNewContext(`${own}${name};`) as Signature;
}

/** A form control, matched the way the script asks. */
function control(visible: boolean, option = false): object {
  return {
    matches: (): boolean => visible,
    closest: (): object | null => (option ? {} : null),
  };
}

function formWith(fields: Record<string, object>): object {
  return { elements: { namedItem: (name: string): object | null => fields[name] ?? null } };
}

type Visible = (form: { elements: object[] }) => boolean;
type Question = (form: object, template: string) => string;

describe("confirmation dialog", () => {
  test("leaves a form with fields to read on the page", async () => {
    const hasVisibleFields = await loadFunction<Visible>("hasVisibleFields");

    expect(hasVisibleFields({ elements: [control(false), control(true)] })).toBe(true);
    expect(hasVisibleFields({ elements: [control(false)] })).toBe(false);
    // The extra choice of a removal is asked in the dialog.
    expect(hasVisibleFields({ elements: [control(true, true), control(false)] })).toBe(false);
  });

  test.each([
    ["90", "90 days"],
    ["1", "1 day"],
    ["0", "0 days"],
  ])("names the number entered, %s", async (value, words) => {
    const confirmQuestion = await loadFunction<Question>("confirmQuestion");
    const form = formWith({ days: { value, dataset: { confirmUnit: "day" } } });

    expect(confirmQuestion(form, "Older than {days}?")).toBe(`Older than ${words}?`);
  });

  test("names the option chosen, and leaves other braces alone", async () => {
    const confirmQuestion = await loadFunction<Question>("confirmQuestion");
    const form = formWith({
      module: {
        selectedOptions: [{ textContent: "All", dataset: { confirmName: "all libraries" } }],
      },
    });

    expect(confirmQuestion(form, "Everything in {module}?")).toBe("Everything in all libraries?");
    expect(confirmQuestion(form, "Remove {other}?")).toBe("Remove {other}?");
  });
});
