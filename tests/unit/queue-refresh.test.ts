import { describe, expect, test } from "bun:test";
import { runInNewContext } from "node:vm";

interface Focusable {
  readonly key: string;
  focused: unknown;
}

/** A function as the browser script defines it, run against the given document. */
async function loadFunction<Signature>(name: string, document: object): Promise<Signature> {
  const source = await Bun.file("public/js/app.js").text();
  const helper = /const actionTarget = [\s\S]*?;\n/u.exec(source)?.[0] ?? "";
  const own = new RegExp(`const ${name} = [\\s\\S]*?\\n\\};\\n`, "u").exec(source)?.[0] ?? "";
  const body = `${helper}${own}`;
  return runInNewContext(`${body}${name};`, { document }) as Signature;
}

function control(key: string, page: { activeElement: unknown }): Focusable {
  const element = {
    key,
    focused: null as unknown,
    closest: (): object => ({ getAttribute: (): string => key }),
    getAttribute: (): null => null,
    focus(options: unknown): void {
      element.focused = options;
      page.activeElement = element;
    },
  };
  return element;
}

/** A parent that drops focus when its children are moved, as a browser does. */
interface Parent {
  children: Focusable[];
  readonly rows: Focusable[];
  contains: (element: unknown) => boolean;
  querySelectorAll: () => Focusable[];
  append: (...moved: Focusable[]) => void;
  replaceChildren: (...next: Focusable[]) => void;
}

function parent(page: { activeElement: unknown }, children: Focusable[]): Parent {
  const node: Parent = {
    children,
    get rows(): Focusable[] {
      return node.children;
    },
    contains: (element: unknown): boolean => node.children.includes(element as Focusable),
    querySelectorAll: (): Focusable[] => node.children,
    append(...moved: Focusable[]): void {
      page.activeElement = null;
      node.children = moved;
    },
    replaceChildren(...next: Focusable[]): void {
      if (node.contains(page.activeElement)) {
        page.activeElement = null;
      }
      node.children = next;
    },
  };
  return node;
}

type Reorder = (body: Parent, ordered: Focusable[]) => void;
type Replace = (cell: Parent, fresh: { childNodes: Focusable[] }) => void;

describe("queue live refresh", () => {
  test("keeps focus on a moved row, without scrolling", async () => {
    const page = { activeElement: null as unknown };
    const [first, second] = [control("a", page), control("b", page)] as const;
    const body = parent(page, [first, second]);
    page.activeElement = second;

    const reorder = await loadFunction<Reorder>("reorderRows", page);
    reorder(body, [second, first]);

    expect(body.children).toEqual([second, first]);
    expect(page.activeElement).toBe(second);
    expect(second.focused).toEqual({ preventScroll: true });
  });

  test("leaves the rows alone while their order is the same", async () => {
    const page = { activeElement: null as unknown };
    const rows = [control("a", page), control("b", page)];
    const body = parent(page, rows);
    const [held] = rows;
    page.activeElement = held;

    const reorder = await loadFunction<Reorder>("reorderRows", page);
    reorder(body, [...rows]);

    expect(page.activeElement).toBe(held);
  });

  test.each([
    ["/queue/1/delete", "/queue/1/delete"],
    ["/queue/1/pause", "/queue/1/retry"],
  ])("moves focus from %s to %s when the actions change", async (held, expected) => {
    const page = { activeElement: null as unknown };
    const old = control(held, page);
    const cell = parent(page, [old]);
    page.activeElement = old;
    const fresh = [control("/queue/1/retry", page), control("/queue/1/delete", page)];

    const replace = await loadFunction<Replace>("replaceActions", page);
    replace(cell, { childNodes: fresh });

    expect(cell.children).toEqual(fresh);
    expect((page.activeElement as Focusable).key).toBe(expected);
  });

  test("does not take focus from elsewhere", async () => {
    const page = { activeElement: null as unknown };
    const elsewhere = control("search", page);
    const cell = parent(page, [control("/queue/1/pause", page)]);
    page.activeElement = elsewhere;

    const replace = await loadFunction<Replace>("replaceActions", page);
    replace(cell, { childNodes: [control("/queue/1/retry", page)] });

    expect(page.activeElement).toBe(elsewhere);
  });
});

describe("tables shown as cards", () => {
  test("keep their sort buttons in view above the cards", async () => {
    const styles = await Bun.file("public/css/app.css").text();

    const cards = ".table-wrap--cards .table:has(th[aria-sort]) thead";
    expect(styles.includes(`${cards} {`)).toBeTrue();
    expect(styles.includes(`${cards} th:not(:first-child, [aria-sort])`)).toBeTrue();
  });
});
