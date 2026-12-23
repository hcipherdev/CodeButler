/**
 * Small lexers for the two shells agents use: enough to find commands, arguments, redirect targets and
 * nested commands without running anything. They are not full parsers.
 */
export type Token =
  | { kind: "word"; value: string }
  | { kind: "sep" }
  /** A subshell: a directory change inside it ends with it. */
  | { kind: "open" }
  | { kind: "close" }
  | { kind: "redirect"; target: string }
  /** A file read with `<`. */
  | { kind: "input"; source: string }
  /** A command substitution or process substitution, to be read as its own script. */
  | { kind: "nested"; source: string };

/** Stands for a `$` that the shell would not expand, so later variable expansion leaves it alone. */
const LITERAL_DOLLAR = "\uE000";
/** Stands for the unknown output of a nested command; it never resolves to a real path. */
const UNKNOWN_OUTPUT = "$()";

const literal = (text: string): string => text.replaceAll("$", LITERAL_DOLLAR);

/** Replace the variables `lookup` knows. An unknown one stays as written, so the result still contains `$`. */
export function expandVariables(value: string, lookup: (name: string) => string | undefined): string {
  return value.replace(/\$(?:\{([\w:]+)\}|((?:env:)?[A-Za-z_]\w*))/gi, (whole, braced?: string, bare?: string) => lookup((braced ?? bare)!) ?? whole);
}

/** The text of a word once expansion is done. */
export const plainText = (value: string): string => value.replaceAll(LITERAL_DOLLAR, "$");

/** The heredoc delimiter at `<<`, and where the operator ends. */
function heredocAt(source: string, index: number): { delimiter: string; end: number } | undefined {
  if (!source.startsWith("<<", index) || source[index + 2] === "<") return undefined;
  const match = /^<<-?[ \t]*\\?(['"]?)([A-Za-z0-9_.-]+)\1/.exec(source.slice(index, index + 200));
  return match ? { delimiter: match[2]!, end: index + match[0].length } : undefined;
}

/** Given the newline that starts the heredoc bodies, the index of the newline that ends the last one. */
function skipHeredocs(source: string, newline: number, delimiters: string[]): number {
  let index = newline;
  for (const delimiter of delimiters.splice(0)) {
    while (index < source.length) {
      const next = source.indexOf("\n", index + 1), end = next < 0 ? source.length : next;
      const line = source.slice(index + 1, end);
      index = end;
      if (line.replace(/^\t+/, "").trim() === delimiter) break;
    }
  }
  return index;
}

/** The index of the `)` that closes a substitution whose body starts at `start`, or the end of the source. */
function substitutionEnd(source: string, start: number): number {
  const heredocs: string[] = [];
  let depth = 1;
  for (let i = start; i < source.length; i++) {
    const ch = source[i]!;
    if (ch === "\\") i++;
    else if (ch === "'") { const end = source.indexOf("'", i + 1); if (end < 0) return source.length; i = end; }
    else if (ch === "\"") {
      for (i++; i < source.length && source[i] !== "\""; i++) {
        if (source[i] === "\\") i++;
        else if (source.startsWith("$(", i)) i = substitutionEnd(source, i + 2);
      }
    }
    else if (ch === "<" && heredocAt(source, i)) { const heredoc = heredocAt(source, i)!; heredocs.push(heredoc.delimiter); i = heredoc.end - 1; }
    else if (ch === "\n" && heredocs.length) i = skipHeredocs(source, i, heredocs);
    else if (ch === "(") depth++;
    else if (ch === ")" && --depth === 0) return i;
  }
  return source.length;
}

/** Bash, zsh and sh. */
export function lexShell(source: string): Token[] {
  const tokens: Token[] = [], heredocs: string[] = [];
  let word = "", inWord = false, pendingRedirect = false, pendingInput = false;
  const add = (text: string) => { word += text; inWord = true; };
  const push = () => {
    if (!inWord) return;
    tokens.push(pendingRedirect ? { kind: "redirect", target: word } : pendingInput ? { kind: "input", source: word } : { kind: "word", value: word });
    word = ""; inWord = false; pendingRedirect = false; pendingInput = false;
  };
  const separate = (kind: "sep" | "open" | "close" = "sep") => { push(); pendingRedirect = false; pendingInput = false; tokens.push({ kind }); };
  /** Reads `$(...)`, `$((...))` or a backtick command at `index`; returns its last index, or undefined when there is none. */
  const substitution = (index: number): number | undefined => {
    if (source.startsWith("$((", index)) {
      const end = source.indexOf("))", index + 3);
      if (end >= 0) { add(UNKNOWN_OUTPUT); return end + 1; }
    }
    if (source.startsWith("$(", index)) {
      const end = substitutionEnd(source, index + 2);
      tokens.push({ kind: "nested", source: source.slice(index + 2, end) }); add(UNKNOWN_OUTPUT);
      return end;
    }
    if (source[index] === "`") {
      let end = index + 1;
      while (end < source.length && source[end] !== "`") end += source[end] === "\\" ? 2 : 1;
      tokens.push({ kind: "nested", source: source.slice(index + 1, end) }); add(UNKNOWN_OUTPUT);
      return end;
    }
    return undefined;
  };

  for (let i = 0; i < source.length; i++) {
    const ch = source[i]!;
    if (ch === "'") { const found = source.indexOf("'", i + 1), end = found < 0 ? source.length : found; add(literal(source.slice(i + 1, end))); i = end; continue; }
    if (ch === "\"") {
      add("");
      for (i++; i < source.length && source[i] !== "\""; i++) {
        const nestedEnd = substitution(i);
        if (nestedEnd !== undefined) { i = nestedEnd; continue; }
        // Inside double quotes a backslash escapes only these; elsewhere, as in "C:\Users", it is itself.
        if (source[i] === "\\" && /[$`"\\\n]/.test(source[i + 1] ?? "")) { i++; if (source[i] !== "\n") add(literal(source[i]!)); }
        else add(source[i]!);
      }
      continue;
    }
    if (ch === "\\" && i + 1 < source.length) { i++; if (source[i] !== "\n") add(literal(source[i]!)); continue; }
    if (ch === "#" && !inWord) { while (i + 1 < source.length && source[i + 1] !== "\n") i++; continue; }
    const nestedEnd = substitution(i);
    if (nestedEnd !== undefined) { i = nestedEnd; continue; }
    if (ch === "\n") { separate(); if (heredocs.length) { i = skipHeredocs(source, i, heredocs) - (i < source.length ? 0 : 1); } continue; }
    if (ch === " " || ch === "\t" || ch === "\r") { push(); continue; }
    if (!inWord && /^\[\[\s/.test(source.slice(i, i + 3))) {
      // Inside [[ ]] the characters < > && || compare; they do not redirect or separate.
      const end = source.indexOf(" ]]", i + 2);
      if (end >= 0) { add("[["); push(); i = end + 2; continue; }
    }
    if (ch === "(" && source[i + 1] === "(" && !inWord) {
      const end = source.indexOf("))", i + 2);
      if (end >= 0 && !source.slice(i, end).includes("\n")) { i = end + 1; continue; }
    }
    if (ch === "(") { separate("open"); continue; }
    if (ch === ")") { separate("close"); continue; }
    if (ch === "&" && source[i + 1] === ">") { push(); pendingRedirect = true; i += source[i + 2] === ">" ? 2 : 1; continue; }
    if (ch === ";" || ch === "|" || ch === "&") { separate(); if (ch !== ";" && source[i + 1] === ch) i++; continue; }
    if (ch === "<" || ch === ">") {
      if (source[i + 1] === "(") { // Process substitution: a command, not a file.
        const end = substitutionEnd(source, i + 2);
        tokens.push({ kind: "nested", source: source.slice(i + 2, end) }); add("/dev/fd/63"); i = end;
        continue;
      }
      // A file-descriptor number right before the operator belongs to it (2>, 1>>).
      if (inWord && /^\d+$/.test(word)) { word = ""; inWord = false; } else push();
      if (ch === "<") {
        const heredoc = heredocAt(source, i);
        if (heredoc) { heredocs.push(heredoc.delimiter); i = heredoc.end - 1; }
        else if (source.startsWith("<<<", i)) i += 2;
        else pendingInput = true;
        continue;
      }
      if (source[i + 1] === ">" || source[i + 1] === "|") i++;
      else if (source[i + 1] === "&") {
        i++;
        const descriptor = /^(?:\d+|-)/.exec(source.slice(i + 1, i + 12)); // >&2 duplicates a descriptor.
        if (descriptor) { i += descriptor[0].length; continue; }
      }
      pendingRedirect = true;
      continue;
    }
    add(ch);
  }
  push();
  return tokens;
}

/** PowerShell: a backslash is an ordinary character, a backtick escapes, and script blocks hold commands. */
export function lexPowerShell(source: string): Token[] {
  const tokens: Token[] = [];
  let word = "", inWord = false, pendingRedirect = false;
  const add = (text: string) => { word += text; inWord = true; };
  const push = () => {
    if (!inWord) return;
    tokens.push(pendingRedirect ? { kind: "redirect", target: word } : { kind: "word", value: word });
    word = ""; inWord = false; pendingRedirect = false;
  };
  for (let i = 0; i < source.length; i++) {
    const ch = source[i]!;
    const hereString = /^@(['"])[ \t]*\r?\n/.exec(source.slice(i, i + 40));
    if (hereString && !inWord) {
      const found = source.indexOf(`\n${hereString[1]}@`, i + hereString[0].length - 1), end = found < 0 ? source.length : found;
      add(literal(source.slice(i + hereString[0].length, end))); i = end + 2;
      continue;
    }
    if (ch === "'") {
      add("");
      for (i++; i < source.length; i++) {
        if (source[i] !== "'") add(literal(source[i]!));
        else if (source[i + 1] === "'") { add("'"); i++; }
        else break;
      }
      continue;
    }
    if (source.startsWith("$(", i)) {
      const end = substitutionEnd(source, i + 2);
      tokens.push({ kind: "nested", source: source.slice(i + 2, end) }); add(UNKNOWN_OUTPUT); i = end;
      continue;
    }
    if (ch === "\"") {
      add("");
      for (i++; i < source.length; i++) {
        if (source[i] === "`" && i + 1 < source.length) { i++; add(literal(source[i]!)); }
        else if (source.startsWith("$(", i)) {
          const end = substitutionEnd(source, i + 2);
          tokens.push({ kind: "nested", source: source.slice(i + 2, end) }); add(UNKNOWN_OUTPUT); i = end;
        }
        else if (source[i] !== "\"") add(source[i]!);
        else if (source[i + 1] === "\"") { add("\""); i++; }
        else break;
      }
      continue;
    }
    if (ch === "`" && i + 1 < source.length) { i++; if (source[i] === "\r" && source[i + 1] === "\n") i++; if (source[i] !== "\n") add(literal(source[i]!)); continue; }
    if (source.startsWith("<#", i)) { const end = source.indexOf("#>", i + 2); push(); i = end < 0 ? source.length : end + 1; continue; }
    if (ch === "#" && !inWord) { while (i + 1 < source.length && source[i + 1] !== "\n") i++; continue; }
    if (ch === "$" && source[i + 1] === "{") { const found = source.indexOf("}", i), end = found < 0 ? source.length : found; add(source.slice(i, end + 1)); i = end; continue; }
    if (ch === " " || ch === "\t" || ch === "\r") { push(); continue; }
    if (/[\n;|&(){}]/.test(ch)) { push(); pendingRedirect = false; tokens.push({ kind: "sep" }); continue; }
    if (ch === ">") {
      if (inWord && /^(?:\d|\*)$/.test(word)) { word = ""; inWord = false; } else push();
      if (source[i + 1] === ">") i++;
      if (source[i + 1] === "&") { i += 2; continue; } // 2>&1 joins streams.
      pendingRedirect = true;
      continue;
    }
    add(ch);
  }
  push();
  return tokens;
}
