interface XmlNode {
  readonly type: "element" | "text";
  readonly name: string;
  readonly attributes: ReadonlyMap<string, string>;
  readonly children: readonly XmlNode[];
  readonly text: string;
}

function charAt(input: string, index: number): string | undefined {
  return input[index];
}

function isWhitespaceOnly(value: string): boolean {
  return value.trim().length === 0;
}

const ENTITY_MAP: Readonly<Record<string, string>> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
};

function decodeEntities(value: string): string {
  if (!value.includes("&")) {
    return value;
  }
  let result = "";
  let rest = value;
  while (true) {
    const amp = rest.indexOf("&");
    if (amp === -1) {
      result += rest;
      break;
    }
    const semi = rest.indexOf(";", amp);
    if (semi === -1) {
      result += rest;
      break;
    }
    const entity = rest.slice(amp + 1, semi);
    let decoded: string | null = ENTITY_MAP[entity] ?? null;
    if (decoded === null && (entity.startsWith("#x") || entity.startsWith("#X"))) {
      const code = Number.parseInt(entity.slice(2), 16);
      decoded = Number.isFinite(code) ? String.fromCodePoint(code) : null;
    }
    if (decoded === null && entity.startsWith("#")) {
      const code = Math.trunc(Number(entity.slice(1)));
      decoded = Number.isFinite(code) ? String.fromCodePoint(code) : null;
    }
    result += rest.slice(0, amp) + (decoded ?? rest.slice(amp, semi + 1));
    rest = rest.slice(semi + 1);
  }
  return result;
}

function readAttributes(input: string, pos: number): [ReadonlyMap<string, string>, number] {
  const attributes = new Map<string, string>();
  let index = pos;

  while (true) {
    const ch = charAt(input, index);
    if (ch === undefined || ch === "/" || ch === ">") {
      break;
    }
    if (/\s/u.test(ch)) {
      index += 1;
      continue;
    }

    let name = "";
    while (true) {
      const c = charAt(input, index);
      if (c === undefined || c === "=" || /\s/u.test(c)) {
        break;
      }
      name += c;
      index += 1;
    }
    while (true) {
      const c = charAt(input, index);
      if (c === undefined || !/\s/u.test(c)) {
        break;
      }
      index += 1;
    }
    const equals = charAt(input, index);
    if (equals === undefined || equals !== "=") {
      break;
    }
    index += 1;
    while (true) {
      const c = charAt(input, index);
      if (c === undefined || !/\s/u.test(c)) {
        break;
      }
      index += 1;
    }

    const quote = charAt(input, index);
    if (quote === undefined || (quote !== '"' && quote !== "'")) {
      break;
    }
    index += 1;
    let value = "";
    while (true) {
      const c = charAt(input, index);
      if (c === undefined || c === quote) {
        break;
      }
      value += c;
      index += 1;
    }
    if (charAt(input, index) === quote) {
      index += 1;
    }
    attributes.set(name, decodeEntities(value));
  }

  return [attributes, index];
}

function parseElement(input: string, pos: number): [XmlNode, number] {
  // pos points at '<'
  let index = pos + 1;
  let closing = false;
  const first = charAt(input, index);
  if (first === "/") {
    closing = true;
    index += 1;
  }

  let name = "";
  while (true) {
    const c = charAt(input, index);
    if (c === undefined || c === ">" || /\s/u.test(c) || c === "/") {
      break;
    }
    name += c;
    index += 1;
  }
  // Strip namespace prefix (e.g. torznab:attr -> attr) so callers match local names.
  const colon = name.lastIndexOf(":");
  if (colon !== -1) {
    name = name.slice(colon + 1);
  }

  const [attributes, afterName] = readAttributes(input, index);
  index = afterName;

  let selfClosing = false;
  const slash = charAt(input, index);
  if (slash === "/") {
    selfClosing = true;
    index += 1;
  }
  const gt = charAt(input, index);
  if (gt === ">") {
    index += 1;
  }

  if (closing || selfClosing) {
    return [
      {
        type: "element",
        name,
        attributes,
        children: [],
        text: "",
      },
      index,
    ];
  }

  const children: XmlNode[] = [];
  let text = "";

  while (true) {
    const ch = charAt(input, index);
    if (ch === undefined) {
      break;
    }
    if (ch === "<") {
      const next = charAt(input, index + 1);
      if (next === "/") {
        const closeEnd = input.indexOf(">", index + 2);
        if (closeEnd === -1) {
          break;
        }
        const closeName = input.slice(index + 2, closeEnd).trim();
        index = closeEnd + 1;
        if (closeName === name) {
          break;
        }
        continue;
      }
      const [child, childEnd] = parseElement(input, index);
      children.push(child);
      index = childEnd;
      continue;
    }

    const nextMarkup = input.indexOf("<", index);
    if (nextMarkup === -1) {
      text += input.slice(index);
      index = input.length;
      break;
    }
    text += input.slice(index, nextMarkup);
    index = nextMarkup;
  }

  return [
    {
      type: "element",
      name,
      attributes,
      children,
      text: isWhitespaceOnly(text) ? "" : decodeEntities(text),
    },
    index,
  ];
}

export function parseXml(input: string): XmlNode | null {
  let trimmed = input.trim();
  if (trimmed.length === 0 || charAt(trimmed, 0) !== "<") {
    return null;
  }
  // Skip the XML declaration and DOCTYPE so the document element is the root.
  while (true) {
    trimmed = trimmed.trimStart();
    if (trimmed.startsWith("<?")) {
      const end = trimmed.indexOf("?>");
      if (end === -1) {
        return null;
      }
      trimmed = trimmed.slice(end + 2);
      continue;
    }
    if (trimmed.startsWith("<!")) {
      const end = trimmed.indexOf(">");
      if (end === -1) {
        return null;
      }
      trimmed = trimmed.slice(end + 1);
      continue;
    }
    break;
  }
  if (trimmed.length === 0 || charAt(trimmed, 0) !== "<") {
    return null;
  }
  const [node] = parseElement(trimmed, 0);
  return node;
}

function findChildren(node: XmlNode, name: string): XmlNode[] {
  return node.children.filter((child) => child.type === "element" && child.name === name);
}

function findChild(node: XmlNode, name: string): XmlNode | undefined {
  return node.children.find((child) => child.type === "element" && child.name === name);
}

function childText(node: XmlNode, name: string): string {
  const child = findChild(node, name);
  return child === undefined ? "" : child.text;
}

function childAttribute(node: XmlNode, name: string, attribute: string): string {
  const child = findChild(node, name);
  if (child === undefined) {
    return "";
  }
  return child.attributes.get(attribute) ?? "";
}

export { type XmlNode, findChildren, findChild, childText, childAttribute };
