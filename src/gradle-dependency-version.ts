import { isSafeMavenVersionToken } from "./maven-token.js";

export type GradleString = { start: number; end: number; delimiter: string };
type GradleScript = { content: string; strings: GradleString[]; scriptKind: "groovy" | "kotlin" };

type Declaration = {
  name: string;
  text: string;
  key?: string;
  literal?: string;
};

function propertyKey(reference: string, groovy: boolean): string | undefined {
  const shorthand = reference.match(groovy ? /^\$(?:(?:project|rootProject)\.)?(\w+)$/ : /^\$(\w+)$/);
  if (shorthand) return shorthand[1];
  const expression = reference.match(/^\$\{(.+)\}$/)?.[1]?.trim();
  if (!expression) return undefined;
  return expression.match(/^[A-Za-z_]\w*$/)?.[0] ?? propertyRead(expression);
}

function propertyRead(expression: string): string | undefined {
  return expression.match(/^(?:project|rootProject)\.([A-Za-z_]\w*)$/)?.[1]
    ?? expression.match(/^(?:(?:project|rootProject)\.)?(?:property|findProperty)\(\s*(["'])([^"']+)\1\s*\)$/)?.[2]
    ?? expression.match(/^providers\.gradleProperty\(\s*(["'])([^"']+)\1\s*\)\.get\(\)$/)?.[2];
}

function sameProperty(key: string, tail: string): boolean {
  const line = tail.split(/[;}\r\n]/, 1)[0]!.trim().replace(/^:\s*String\b\s*/, "");
  if (/^by\s+(?:project|rootProject|settings)$/.test(line)) return true;
  if (!line.startsWith("=")) return false;
  const expression = line.slice(1).trim().replace(/(?:\s+as\s+String|\.toString\(\))$/, "");
  const index = expression.match(/^(?:(?:project|rootProject)\.)?properties\[\s*(["'])([^"']+)\1\s*\]$/);
  return (propertyRead(expression) ?? index?.[2]) === key;
}

// Check both sides of a read, including prefix and postfix operators.
const readStart = /(?:^|[\w=(,;:{}[!?&|]|(?<![+-])[+*/%-])\s*$/;
const readEnd = /^(?:[ \t]*\r?\n\s*["'\w]|\s*(?:$|[,;.)}\]]|as\b|==|=~|!=|<=|>=|&&|\|\||[+*/%<>-](?![=+*<>-])))/;

export function retainReadOnlyProperties(script: GradleScript, properties: Map<string, string>, interpolation: boolean) {
  const { content, strings, scriptKind } = script;
  const groovy = scriptKind === "groovy";
  function harmless(key: string, start: number, end: number, quoted: boolean): boolean {
    const left = content.slice(0, start).trimEnd();
    const tail = content.slice(end);
    const right = tail.trimStart();
    if (quoted) {
      const call = left.match(/\b(?:property|findProperty|hasProperty|gradleProperty)\s*(\()?$/);
      if (call && (call[1] ? right.startsWith(")") : groovy && /^[ \t]*(?:$|[;}\r\n])/.test(tail))) return true;
      const index = left.match(/\b(?:(?:project|rootProject)\s*\.\s*)?properties\s*\[$/);
      if (index && right.startsWith("]")) return readStart.test(left.slice(0, index.index)) && readEnd.test(right.slice(1));
      if (/\binputs\.property\s*\(?$/.test(left) && right.startsWith(",")) return true;
      if (/^to\b/.test(right)) return true;
    } else {
      if (interpolation && !left && !right) return true;
      if (/\b(?:val|def|var)$/.test(left)) return sameProperty(key, right);
      const receiver = left.match(/\b(?:project|rootProject)\s*\.$/);
      if (receiver) return readStart.test(left.slice(0, receiver.index)) && readEnd.test(tail);
      if (!groovy) return /\w\s*\((?:[^()]*,)?$/.test(left) && /^=(?!=)/.test(right);
      if (/(?:[=:]|\bif\s*\(|\breturn)$/.test(left) && readEnd.test(tail)) return true;
    }
    return groovy && /[[(,\w]$/.test(left) && right.startsWith(":");
  }
  function check(key: string, start: number, end: number, quoted: boolean) {
    if (properties.has(key) && !harmless(key, start, end, quoted)) properties.delete(key);
  }

  let cursor = 0;
  function checkWords(end: number) {
    for (const match of content.slice(cursor, end).matchAll(/\b\w+\b/g)) {
      const start = cursor + match.index;
      check(match[0], start, start + match[0].length, false);
    }
  }
  for (const { start, end, delimiter } of strings) {
    checkWords(start);
    check(content.slice(start + delimiter.length, end - delimiter.length), start, end, true);
    cursor = end;
  }
  checkWords(content.length);
}

export function gradleDependencyVersions(
  script: GradleScript,
  group: string,
  names: string[]
): Declaration[] {
  const { content, strings, scriptKind } = script;
  const prefixes = names.map((name) => ({ name, prefix: `${group}:${name}` }));
  const declarations: Declaration[] = [];
  const extension = /\s*(?:\+|\??\.)(?:\([^()\r\n]*\)|[^(),;\r\n}])*/y;
  const concatenation = /\s*\+\s*(project\.([A-Za-z_]\w*))/y;
  const argumentEnd = /(?!\s*[+.])[ \t]*(?:$|[),;{}\]\r\n])/y;
  for (const { start, end, delimiter } of strings) {
    const value = content.slice(start + delimiter.length, end - delimiter.length);
    const coordinate = prefixes.find(({ prefix }) => value === prefix || value.startsWith(prefix + ":"));
    if (!coordinate) continue;
    const { name, prefix } = coordinate;
    const text = value.slice(prefix.length + 1);
    if (!text) {
      concatenation.lastIndex = end;
      const concat = value.endsWith(":") && concatenation.exec(content);
      argumentEnd.lastIndex = concatenation.lastIndex;
      if (concat && argumentEnd.test(content)) {
        declarations.push({ name, text: concat[1]!, key: concat[2] });
      } else {
        extension.lastIndex = end;
        const computed = extension.exec(content);
        if (computed) declarations.push({ name, text: computed[0].trim() });
      }
      continue;
    }
    // Keep the original text even if only a prefix looks like a version.
    const entry: Declaration = { name, text };
    declarations.push(entry);
    argumentEnd.lastIndex = end;
    if (!argumentEnd.test(content)) continue;
    const token = text.match(/^(\$\{[^{}\r\n]+\}|\$[\w.]+|[\w.+-]+)(?::[\w.+-]+)?(?:@(?:jar|aar))?$/)?.[1];
    if (!token) continue;
    if (token.startsWith("$")) {
      if (!delimiter.startsWith("'")) entry.key = propertyKey(token, scriptKind === "groovy");
    } else {
      entry.literal = token;
    }
  }
  return declarations;
}

export function dependencyVersion(
  entry: Declaration,
  properties: Map<string, string>
): string | undefined {
  const { key, literal } = entry;
  const version = key ? properties.get(key) : literal;
  return version && isSafeMavenVersionToken(version) && !version.endsWith("+") && !version.startsWith("latest.")
    ? version : undefined;
}
