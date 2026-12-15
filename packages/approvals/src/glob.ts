// node's path.matchesGlob skips dot names under "**", so this is a small own matcher.
const escape = (c: string) => c.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function toRegex(p: string): RegExp {
  let re = "";
  let depth = 0;
  for (let i = 0; i < p.length; i++) {
    const c = p[i];
    if (c === "*" && p[i + 1] === "*") {
      if (p[i + 2] === "/") {
        re += "(?:.*/)?";
        i += 2;
      } else if (i + 2 === p.length && re.endsWith("/")) {
        re = `${re.slice(0, -1)}(?:/.*)?`;
        i += 1;
      } else {
        re += ".*";
        i += 1;
      }
    } else if (c === "*") re += "[^/]*";
    else if (c === "?") re += "[^/]";
    else if (c === "[") {
      const neg = p[i + 1] === "!" || p[i + 1] === "^";
      const start = i + 1 + (neg ? 1 : 0);
      const end = p.indexOf("]", start + 1);
      if (end < 0) re += "\\[";
      else {
        re += `[${neg ? "^/" : ""}${p.slice(start, end).replace(/[\\^[]/g, "\\$&")}]`;
        i = end;
      }
    } else if (c === "{") {
      depth++;
      re += "(?:";
    } else if (c === "}" && depth > 0) {
      depth--;
      re += ")";
    } else if (c === "," && depth > 0) re += "|";
    else re += escape(c);
  }
  // an unclosed "{" means the braces are plain characters
  return depth > 0 ? new RegExp(`^${[...p].map(escape).join("")}$`) : new RegExp(`^${re}$`, "s");
}

const cache = new Map<string, RegExp>();
export function matchGlob(path: string, pattern: string): boolean {
  let re = cache.get(pattern);
  if (!re) cache.set(pattern, (re = toRegex(pattern)));
  return re.test(path);
}

export function matchPaths(path: string, patterns: string[]): boolean {
  return patterns.some((p) => !p.startsWith("!") && matchGlob(path, p)) && !patterns.some((p) => p.startsWith("!") && matchGlob(path, p.slice(1)));
}
