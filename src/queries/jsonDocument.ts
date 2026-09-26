/** A JSON value as written, retaining number tokens, duplicate keys and order. */
export interface JsonDocumentNode {
  kind: "object" | "array" | "string" | "number" | "boolean" | "null";
  key: string | null;
  keyToken: string | null;
  literal: string;
  children: JsonDocumentNode[];
}

interface Frame {
  node: JsonDocumentNode;
  state: "entry" | "colon" | "value" | "afterValue";
  key: string | null;
  keyToken: string | null;
}

/** JSON.parse validates syntax; this second pass keeps lexical information it discards. */
export function parseJsonDocument(text: string): JsonDocumentNode | null {
  try {
    JSON.parse(text);
  } catch {
    return null;
  }
  let index = 0;
  let root: JsonDocumentNode | null = null;
  const stack: Frame[] = [];
  function space() {
    while (/[ \t\r\n]/.test(text[index] ?? "\0")) index++;
  }
  function quoted(): string {
    const start = index++;
    while (index < text.length) {
      if (text[index] === "\\") index += 2;
      else if (text[index++] === '"') return text.slice(start, index);
    }
    throw new Error("Unterminated JSON string.");
  }
  function atom(): string {
    const start = index;
    while (index < text.length && !/[,\]\}\s]/.test(text[index]!)) index++;
    return text.slice(start, index);
  }
  function value() {
    space();
    const parent = stack[stack.length - 1];
    const key =
      parent?.node.kind === "array"
        ? String(parent.node.children.length)
        : (parent?.key ?? null);
    const keyToken = parent?.node.kind === "object" ? parent.keyToken : null;
    const first = text[index];
    let kind: JsonDocumentNode["kind"];
    let literal = "";
    if (first === "{" || first === "[") {
      kind = first === "{" ? "object" : "array";
      index++;
    } else if (first === '"') {
      kind = "string";
      literal = quoted();
    } else {
      literal = atom();
      kind =
        literal === "null"
          ? "null"
          : literal === "true" || literal === "false"
            ? "boolean"
            : "number";
    }
    const node: JsonDocumentNode = {
      kind,
      key,
      keyToken,
      literal,
      children: [],
    };
    if (parent) parent.node.children.push(node);
    else root = node;
    if (kind === "object" || kind === "array")
      stack.push({ node, state: "entry", key: null, keyToken: null });
  }
  try {
    value();
    while (stack.length) {
      const frame = stack[stack.length - 1]!;
      space();
      const next = text[index];
      if (frame.state === "entry") {
        if (next === (frame.node.kind === "object" ? "}" : "]")) {
          index++;
          stack.pop();
        } else if (frame.node.kind === "object") {
          const token = quoted();
          frame.key = JSON.parse(token) as string;
          frame.keyToken = token;
          frame.state = "colon";
        } else {
          frame.state = "afterValue";
          value();
        }
      } else if (frame.state === "colon") {
        index++; // Colon; JSON.parse already validated this source.
        frame.state = "value";
      } else if (frame.state === "value") {
        frame.state = "afterValue";
        value();
      } else if (next === ",") {
        index++;
        frame.state = "entry";
      } else {
        index++; // Closing bracket or brace.
        stack.pop();
      }
    }
    space();
    return index === text.length ? root : null;
  } catch {
    return null;
  }
}
