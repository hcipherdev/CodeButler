import { existsSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, extname, isAbsolute, relative, resolve, sep, win32 } from "node:path";

import type { ruleActions } from "../rules/format.js";
import { expandVariables, lexPowerShell, lexShell, plainText, type Token } from "./shell-lexer.js";

/** Rule actions an agent tool call performs, as get_applicable_rules names them. */
export type RuleAction = typeof ruleActions[number];
export interface ToolCallEffect {
  actions: RuleAction[];
  /** Absolute paths the call touches, where they can be read from its input. */
  paths: string[];
  /** Set when the call touches Butler's own data or rule files, which agents must never change directly. */
  protected?: string;
}

// Plain .txt is left out: shell redirects write logs and output there far more often than documents.
const DOC_EXTENSIONS = new Set([".md", ".mdx", ".markdown", ".rst", ".adoc"]);
const SECRET_EXAMPLES = new Set([".env.example", ".env.sample", ".env.template", ".env.dist"]);
const TEST_RUNNERS = new Set(["vitest", "jest", "pytest", "py.test", "mocha", "ava", "tap", "rspec", "phpunit", "ctest", "karma"]);
const TEST_SUBCOMMANDS: Record<string, string[]> = {
  cargo: ["test", "nextest"], go: ["test"], deno: ["test"], dotnet: ["test"], swift: ["test"], mvn: ["test", "verify"],
  gradle: ["test", "check"], gradlew: ["test", "check"], make: ["test", "check"], playwright: ["test"], cypress: ["run"]
};
const DEPENDENCY_SUBCOMMANDS: Record<string, string[]> = {
  yarn: ["add"], bun: ["add"], uv: ["add"], poetry: ["add"], cargo: ["add"], go: ["get"], gem: ["install"], composer: ["require"], pdm: ["add"]
};
const WRITE_COMMANDS = new Set(["touch", "mkdir", "rm", "rmdir", "mv", "ln", "truncate", "unlink"]);
/** Commands that run the command after them: the options that take a value, and how many operands come first. */
const WRAPPERS: Record<string, { values?: string[]; operands?: number }> = {
  sudo: { values: ["-u", "-g", "-h", "-p", "-C", "-T", "-U", "-r", "-t", "-D", "-R", "--user", "--group", "--chdir"] }, doas: { values: ["-u", "-C"] },
  env: { values: ["-u", "-C", "--unset", "--chdir"] }, "cross-env": {}, command: {}, builtin: {}, exec: { values: ["-a"] },
  time: { values: ["-f", "-o"] }, nohup: {}, setsid: {}, nice: { values: ["-n"] }, ionice: { values: ["-c", "-n"] },
  timeout: { values: ["-k", "-s", "--kill-after", "--signal"], operands: 1 }, gtimeout: { values: ["-k", "-s", "--kill-after", "--signal"], operands: 1 },
  stdbuf: { values: ["-i", "-o", "-e"] }, caffeinate: { values: ["-t", "-w"] },
  xargs: { values: ["-I", "-n", "-P", "-L", "-d", "-E", "-s", "-a"] }
};
/** Tools whose subcommand runs another command: `uv run pytest`, `bundle exec rspec`. */
const RUNNERS: Record<string, string> = { uv: "run", poetry: "run", pipenv: "run", pdm: "run", bundle: "exec" };
const RUNNER_VALUE_FLAGS = new Set(["--with", "--with-requirements", "--with-editable", "--python", "-p", "--extra", "--group", "--package", "--project", "--directory", "--env-file"]);
/** Shell keywords that come before a command. */
const KEYWORDS = new Set(["if", "then", "elif", "else", "while", "until", "do", "!", "{", "}", "fi", "done", "esac"]);
/** Shell keywords whose own words are not a command. */
const HEADERS = new Set(["for", "select", "case", "function", "[["]);
const PACKAGE_VALUE_FLAGS = new Set(["--prefix", "--dir", "-C", "-w", "--workspace", "--filter", "-F"]);

/** Whether a path is a credential file that the secrets rules cover. */
export function isSecretPath(path: string): boolean {
  const normalized = path.replace(/\\/g, "/");
  const name = basename(normalized);
  if (/(^|\/)secrets(\/|$)/.test(normalized)) return true;
  if (/^\.env(\..+)?$/.test(name)) return !SECRET_EXAMPLES.has(name);
  if ([".pem", ".key", ".p12", ".pfx"].includes(extname(name).toLowerCase())) return true;
  return name === "credentials.json" || /^service-account.*\.json$/.test(name);
}

function inside(parent: string, child: string): boolean {
  const path = relative(parent, child);
  return path === "" || (!!path && !path.startsWith("..") && !isAbsolute(path));
}

/** The system's temp directories. On macOS /tmp and /var/folders live under /private, and tools name either form. */
function tempRoots(env: NodeJS.ProcessEnv = process.env): string[] {
  const roots = [tmpdir(), env.TMPDIR, env.TEMP, env.TMP].filter((root): root is string => !!root);
  if (process.platform !== "win32") roots.push("/tmp", "/var/tmp");
  const all = new Set<string>();
  for (const root of roots.map(root => resolve(root))) {
    all.add(root);
    if (root.startsWith("/private/")) all.add(root.slice("/private".length));
    else if (/^\/(tmp|var)(\/|$)/.test(root)) all.add(`/private${root}`);
  }
  return [...all];
}

/**
 * Whether a shell command's output file is scratch output: in a temp directory and outside the project, like
 * the log of a test run. No project file rule is about such a file. A project that itself lives in a temp
 * directory still has its writes checked, and so does a secret file wherever it is written.
 */
export function isScratchOutput(path: string, projectRoot: string, env: NodeJS.ProcessEnv = process.env): boolean {
  if (inside(projectRoot, path) || isSecretPath(path)) return false;
  return tempRoots(env).some(root => inside(root, path));
}

interface Protection {
  projectRoot: string; rulesDir: string;
  /** The shell behind the client's shell tool when its name does not say so: Codex runs PowerShell on Windows. */
  shell?: Dialect;
}
type Dialect = "bash" | "powershell";

/** Git Bash and WSL spellings of a Windows path (/c/Users, /cygdrive/c, /mnt/c, /tmp) as the path Windows uses. */
export function nativeShellPath(path: string, platform: NodeJS.Platform = process.platform): string {
  if (platform !== "win32") return path;
  const drive = /^\/(?:cygdrive\/|mnt\/)?([a-z])(?=\/|$)(.*)$/i.exec(path);
  if (drive) return win32.normalize(`${drive[1]!.toUpperCase()}:${drive[2] || "/"}`);
  return /^\/tmp(?=\/|$)/.test(path) ? win32.join(tmpdir(), path.slice("/tmp".length)) : path;
}

function protectedReason(path: string, guard: Protection): string | undefined {
  if (inside(guard.rulesDir, path)) return "Global rules change only with the user's approval in Code Butler Desktop or the CLI. Agents may read them through get_applicable_rules, but never edit their files.";
  if (inside(resolve(guard.projectRoot, ".code-butler"), path)) return "`.code-butler/` holds Code Butler's own data. Use the code-butler MCP tools or the `code-butler` CLI instead of editing these files or the SQLite database directly.";
  return undefined;
}

function effectForPaths(actions: Set<RuleAction>, paths: string[], creating: boolean): void {
  for (const path of paths) {
    if (isSecretPath(path)) actions.add("read_secrets");
    if (creating && DOC_EXTENSIONS.has(extname(path).toLowerCase()) && !existsSync(path)) actions.add("create_doc");
  }
}

/** File paths named by a Codex apply_patch body. */
export function patchPaths(patch: string): { paths: string[]; added: string[] } {
  const paths: string[] = [], added: string[] = [];
  for (const line of patch.split(/\r?\n/)) {
    const match = /^\*\*\* (Add File|Update File|Delete File|Move to): (.+)$/.exec(line.trim());
    if (!match) continue;
    const path = match[2]!.trim();
    paths.push(path);
    if (match[1] === "Add File" || match[1] === "Move to") added.push(path);
  }
  return { paths, added };
}

const flagless = (words: string[]) => words.filter(word => word && !word.startsWith("-"));

/** What one script does, gathered command by command. */
interface Effects {
  actions: Set<RuleAction>;
  /** Absolute paths written, and absolute paths of every argument. */
  writes: string[]; mentions: string[];
  /** A command writes files whose names it gets from elsewhere, such as `xargs rm`. */
  unknownWrite: boolean;
  /** sqlite3 was run on Butler's database. */
  opensButlerData: boolean;
}
/** One command while it is classified: its targets are still as written, relative to its own directory. */
interface CommandScope {
  actions: Set<RuleAction>; writes: string[]; mentions: string[]; unknownWrite: boolean;
  /** Reads a script given as an argument, as in `bash -c`. */
  script: (source: string, dialect: Dialect) => void;
}

/** Removes keywords, variable assignments and wrappers in front of a command. */
function unwrap(words: string[]): { argv: string[]; piped: boolean } {
  let index = 0, piped = false;
  while (index < words.length) {
    const word = words[index]!, name = basename(word);
    if (KEYWORDS.has(word) || /^[A-Za-z_][A-Za-z0-9_]*=/.test(word)) { index++; continue; }
    if (!Object.hasOwn(WRAPPERS, name)) break;
    const wrapper = WRAPPERS[name]!;
    if (name === "xargs") piped = true;
    index++;
    if (name === "command" && /^-[vV]/.test(words[index] ?? "")) return { argv: [], piped }; // Only looks the command up.
    while (words[index]?.startsWith("-")) index += wrapper.values?.includes(words[index]!) ? 2 : 1;
    index += wrapper.operands ?? 0;
  }
  return { argv: words.slice(index), piped };
}

function classifyCommand(words: string[], scope: CommandScope): void {
  const { argv, piped } = unwrap(words);
  if (!argv.length || HEADERS.has(argv[0]!)) return;
  const { actions, writes, mentions } = scope;
  const name = commandName(argv[0]!), args = argv.slice(1);
  mentions.push(...args);

  if (["bash", "sh", "zsh", "dash", "ksh"].includes(name)) {
    const flag = args.findIndex(arg => /^-[a-z]*c[a-z]*$/.test(arg));
    if (flag >= 0 && args[flag + 1] !== undefined) scope.script(args[flag + 1]!, "bash");
    return;
  }
  if (name === "powershell" || name === "pwsh") {
    const flag = args.findIndex(arg => /^-c(?:o(?:m(?:m(?:a(?:nd?)?)?)?)?)?$/i.test(arg));
    if (flag >= 0) scope.script(args.slice(flag + 1).join(" "), "powershell");
    return;
  }
  if (name === "cmd" && /^\/[ck]$/i.test(args[0] ?? "")) { scope.script(args.slice(1).join(" "), "powershell"); return; }
  if (name === "eval") { scope.script(args.join(" "), "bash"); return; }
  if (RUNNERS[name] !== undefined && flagless(args)[0] === RUNNERS[name]) {
    let start = args.indexOf(RUNNERS[name]!) + 1;
    while (args[start]?.startsWith("-")) start += RUNNER_VALUE_FLAGS.has(args[start]!) ? 2 : 1;
    classifyCommand(args.slice(start), scope);
    return;
  }
  if (name === "find") {
    const root = args.find(arg => !arg.startsWith("-")) ?? ".";
    if (args.includes("-delete")) writes.push(root);
    for (let i = 0; i < args.length; i++) {
      if (!["-exec", "-execdir", "-ok", "-okdir"].includes(args[i]!)) continue;
      const end = args.findIndex((arg, at) => at > i && (arg === ";" || arg === "+")), stop = end < 0 ? args.length : end;
      classifyCommand(args.slice(i + 1, stop).map(arg => arg.replaceAll("{}", root)), scope);
      i = stop;
    }
    return;
  }

  if (name === "git") {
    let i = 0, directory = ".";
    while (i < args.length && args[i]!.startsWith("-")) {
      if (args[i] === "-C" && args[i + 1] !== undefined) directory = args[i + 1]!;
      i += ["-C", "-c", "--git-dir", "--work-tree"].includes(args[i]!) ? 2 : 1;
    }
    const sub = args[i], rest = args.slice(i + 1), separator = rest.indexOf("--");
    // These replace, move or delete the working files they name.
    let changed: string[] = [];
    if (sub === "checkout") changed = separator >= 0 ? rest.slice(separator + 1) : rest.includes(".") ? ["."] : [];
    else if (sub === "restore" && (!rest.some(arg => arg === "--staged" || arg === "-S") || rest.some(arg => arg === "--worktree" || arg === "-W"))) changed = flagless(rest.filter((_arg, at) => !["-s", "--source"].includes(rest[at - 1] ?? "")));
    else if ((sub === "rm" && !rest.includes("--cached")) || sub === "mv") changed = flagless(rest);
    writes.push(...changed.map(path => directory === "." || isAbsolute(path) ? path : `${directory}/${path}`));
    if (sub === "commit") actions.add("commit");
    if (sub === "apply" || sub === "am") actions.add("write_file");
    return;
  }
  if (name === "npx" || name === "bunx" || name === "pnpx") { const tool = flagless(args)[0]; if (tool && (TEST_RUNNERS.has(basename(tool)) || tool === "playwright")) actions.add("run_tests"); return; }
  if (["npm", "pnpm", "yarn", "bun"].includes(name)) {
    const positional = flagless(args.filter((_arg, i) => !PACKAGE_VALUE_FLAGS.has(args[i - 1] ?? "")));
    const sub = positional[0] ?? "";
    if ((name === "npm" || name === "pnpm") && ["install", "i", "add", "isntall"].includes(sub) && positional.length > 1) actions.add("add_dependency");
    if (DEPENDENCY_SUBCOMMANDS[name]?.includes(sub)) actions.add("add_dependency");
    if (/^test(:|$)/.test(sub) || sub === "t") actions.add("run_tests");
    if ((sub === "run" || sub === "run-script") && /^test/.test(positional[1] ?? "")) actions.add("run_tests");
    if ((sub === "exec" || sub === "dlx") && TEST_RUNNERS.has(basename(positional[1] ?? ""))) actions.add("run_tests");
    return;
  }
  if (TEST_RUNNERS.has(name)) { actions.add("run_tests"); return; }
  if (/^python(\d(\.\d+)?)?$/.test(name) && args[0] === "-m") {
    if (["pytest", "unittest"].includes(args[1] ?? "")) actions.add("run_tests");
    if (args[1] === "pip") classifyCommand(["pip", ...args.slice(2)], scope);
    return;
  }
  if (name === "pip" || name === "pip3" || (name === "uv" && args[0] === "pip")) {
    const rest = name === "uv" ? args.slice(1) : args;
    if (rest[0] === "install") {
      for (let i = 1; i < rest.length; i++) {
        const arg = rest[i]!;
        if (["-r", "--requirement", "-c", "--constraint"].includes(arg)) { i++; continue; }
        if (!arg.startsWith("-") && arg !== ".") { actions.add("add_dependency"); break; }
      }
    }
    return;
  }
  if (name === "node" && args.includes("--test")) { actions.add("run_tests"); return; }
  if (name === "dotnet" && args[0] === "add" && args.includes("package")) { actions.add("add_dependency"); return; }
  if (DEPENDENCY_SUBCOMMANDS[name]?.includes(args[0] ?? "")) actions.add("add_dependency");
  if (TEST_SUBCOMMANDS[name]?.includes(flagless(args)[0] ?? "")) actions.add("run_tests");
  if (name === "xcodebuild" && args.includes("test")) actions.add("run_tests");
  if (name === "patch") actions.add("write_file");
  // The commands below only record their targets: classifyToolCall adds write_file unless every target is scratch output.
  if (name === "sed" && args.some(arg => /^-[a-zA-Z]*i/.test(arg) || arg.startsWith("--in-place"))) {
    writes.push(...flagless(args).slice(args.includes("-e") || args.includes("-f") ? 0 : 1));
  }
  if (name === "perl" && args.some(arg => /^-[a-zA-Z0-9]*i/.test(arg) && !/^-[IMm]/.test(arg))) {
    // The script follows -e; without -e the first operand is a script file.
    writes.push(...flagless(args.filter((_arg, at) => !/^-[a-zA-Z0-9]*[eE]$/.test(args[at - 1] ?? ""))));
  }
  if (name === "dd") writes.push(...args.filter(arg => arg.startsWith("of=")).map(arg => arg.slice("of=".length)));
  if (name === "tee") writes.push(...flagless(args));
  if (name === "cp" || name === "install") { const operands = flagless(args); if (operands.length) writes.push(operands.at(-1)!); }
  if (WRITE_COMMANDS.has(name)) writes.push(...flagless(args));
  if (piped && (WRITE_COMMANDS.has(name) || name === "tee" || name === "cp") && flagless(args).length < 2) scope.unknownWrite = true;
}

const commandName = (command: string): string => basename(command.replace(/\\/g, "/")).replace(/\.(cmd|exe|bat|ps1)$/i, "");

/** PowerShell cmdlets that write files: the parameters and the positions that name a written path. */
const CMDLETS: Record<string, { parameters: string[]; positions: number[] }> = {
  "set-content": { parameters: ["path", "literalpath"], positions: [0] }, "add-content": { parameters: ["path", "literalpath"], positions: [0] },
  "clear-content": { parameters: ["path", "literalpath"], positions: [0] }, "out-file": { parameters: ["filepath", "literalpath"], positions: [0] },
  "tee-object": { parameters: ["filepath", "literalpath"], positions: [0] }, "new-item": { parameters: ["path", "name"], positions: [0] },
  "remove-item": { parameters: ["path", "literalpath"], positions: [0] }, "rename-item": { parameters: ["path", "literalpath"], positions: [0] },
  "move-item": { parameters: ["path", "literalpath", "destination"], positions: [0, 1] }, "copy-item": { parameters: ["destination"], positions: [1] },
  "export-csv": { parameters: ["path", "literalpath"], positions: [0] }, "export-clixml": { parameters: ["path", "literalpath"], positions: [0] },
  "expand-archive": { parameters: ["destinationpath"], positions: [1] }, "compress-archive": { parameters: ["destinationpath"], positions: [1] },
  "invoke-webrequest": { parameters: ["outfile"], positions: [] }, "invoke-restmethod": { parameters: ["outfile"], positions: [] }
};
const CMDLET_ALIASES: Record<string, string> = {
  sc: "set-content", ac: "add-content", clc: "clear-content", tee: "tee-object", ni: "new-item", md: "new-item", mkdir: "new-item",
  ri: "remove-item", rm: "remove-item", del: "remove-item", erase: "remove-item", rd: "remove-item", rmdir: "remove-item",
  rni: "rename-item", ren: "rename-item", mi: "move-item", mv: "move-item", move: "move-item", ci: "copy-item", cp: "copy-item", copy: "copy-item",
  epcsv: "export-csv", iwr: "invoke-webrequest", irm: "invoke-restmethod"
};
/** Cmdlet parameters without a value; every other parameter takes the next word. */
const SWITCHES = new Set(["recurse", "force", "append", "nonewline", "passthru", "whatif", "confirm", "asbytestream", "noclobber", "notypeinformation", "nti", "usebasicparsing", "verbose", "debug", "container", "update", "rf"]);

/** Classifies a file cmdlet; returns false for anything else, which the shared command rules handle. */
function classifyCmdlet(argv: string[], scope: CommandScope): boolean {
  const typed = argv[0]!.toLowerCase(), cmdlet = CMDLETS[CMDLET_ALIASES[typed] ?? typed];
  if (!cmdlet) return false;
  const targets: string[] = [], positional: string[] = [];
  const args = argv.slice(1);
  let itemName: string | undefined;
  scope.mentions.push(...args);
  for (let i = 0; i < args.length; i++) {
    const parameter = /^-([A-Za-z]+)(?::(.*))?$/.exec(args[i]!);
    if (!parameter) {
      // `a, b` is one array argument, however the commas are spaced.
      let value = args[i]!;
      while (value.endsWith(",") && i + 1 < args.length) value += args[++i]!;
      positional.push(value);
      continue;
    }
    const given = parameter[1]!.toLowerCase();
    // PowerShell accepts any unambiguous start of a parameter name.
    const writesTo = cmdlet.parameters.some(name => name.startsWith(given));
    if (!writesTo && [...SWITCHES].some(name => name.startsWith(given))) continue;
    const value = parameter[2] ?? args[++i];
    if (value === undefined) continue;
    if (cmdlet === CMDLETS["new-item"] && "name".startsWith(given)) itemName = value;
    else if (writesTo) targets.push(value);
  }
  for (const position of cmdlet.positions) if (positional[position] !== undefined) targets.push(positional[position]!);
  // New-Item -Path src -Name a.ts creates src/a.ts.
  if (itemName !== undefined) targets.splice(0, targets.length, `${targets[0] ?? "."}/${itemName}`);
  if (targets.length) scope.writes.push(...targets.flatMap(target => target.split(",")).filter(Boolean));
  else if (cmdlet.positions.length) scope.unknownWrite = true; // The names come from the pipeline.
  return true;
}

/**
 * Follow a script command by command, keeping its current directory and its simple variables, so that a relative
 * path means what it would mean when the script runs. What cannot be known stays relative to the last known directory.
 */
function readScript(source: string, dialect: Dialect, start: { cwd: string; variables: Map<string, string | undefined> }, effects: Effects, butlerData: string, depth = 0): void {
  if (depth > 8) return;
  const powershell = dialect === "powershell";
  const key = (name: string) => powershell ? name.toLowerCase() : name;
  let { cwd } = start, variables = new Map(start.variables), previous = cwd;
  const subshells: Array<{ cwd: string; variables: Map<string, string | undefined> }> = [], pushed: string[] = [];
  const home = () => process.env.HOME || process.env.USERPROFILE || homedir();
  const lookup = (name: string): string | undefined => {
    const id = key(name);
    if (variables.has(id)) return variables.get(id);
    const plain = id.replace(/^env:/i, "").toUpperCase();
    if (plain === "PWD") return cwd;
    if (plain === "HOME" || plain === "USERPROFILE") return home();
    return ["TMPDIR", "TEMP", "TMP"].includes(plain) ? process.env[plain] : undefined;
  };
  const expand = (value: string) => expandVariables(value, lookup);
  // PowerShell has no /c or /tmp mounts: there they are ordinary folders of the current drive.
  const absolute = (path: string) => { const expanded = path.replace(/^~(?=[\\/]|$)/, home()); return resolve(cwd, powershell ? expanded : nativeShellPath(expanded)); };
  const assign = (name: string, value: string | undefined) => variables.set(key(name), value === undefined || value.includes("$") ? undefined : plainText(value));

  let words: string[] = [], redirects: string[] = [];
  const flush = () => {
    const expanded = words.map(expand), targets = redirects.map(expand);
    words = []; redirects = [];
    for (const target of targets) if (!/^(?:\/dev\/.*|-|nul|\$null)$/i.test(target)) effects.writes.push(absolute(plainText(target)));
    if (powershell) {
      if (expanded[0] === ".") expanded.shift();
      const assigned = /^\$((?:env:)?\w+)$/i.exec(expanded[0] ?? "") ?? (expanded[1] === "=" ? [undefined, undefined] : undefined);
      if (assigned && expanded[1] === "=") {
        if (assigned[1]) assign(assigned[1], expanded.length === 3 ? expanded[2] : undefined);
        expanded.splice(0, 2);
        if (expanded.length < 2) return;
      }
    } else {
      const names = expanded[0] === "export" ? expanded.slice(1) : expanded;
      if (names.length && names.every(word => /^[A-Za-z_]\w*=/.test(word))) {
        for (const word of names) assign(word.slice(0, word.indexOf("=")), word.slice(word.indexOf("=") + 1));
        return;
      }
    }
    if (!expanded.length) return;
    const argv = powershell ? expanded : unwrap(expanded).argv, command = (argv[0] ?? "").toLowerCase();
    if (["cd", "chdir", "pushd", ...(powershell ? ["set-location", "sl", "push-location"] : [])].includes(command)) {
      const target = argv.slice(1).find(arg => arg === "-" || !arg.startsWith("-"));
      const next = target === undefined ? (powershell || command === "pushd" ? cwd : home()) : target === "-" ? previous : target.includes("$") ? cwd : absolute(plainText(target));
      if (command.startsWith("push")) pushed.push(cwd);
      previous = cwd; cwd = next;
      return;
    }
    if (command === "popd" || command === "pop-location") { cwd = pushed.pop() ?? cwd; return; }

    const scope: CommandScope = {
      actions: effects.actions, writes: [], mentions: [], unknownWrite: false,
      script: (inner, innerDialect) => readScript(inner, innerDialect, { cwd, variables }, effects, butlerData, depth + 1)
    };
    const plain = expanded.map(plainText);
    if (!powershell || !classifyCmdlet(plain, scope)) classifyCommand(plain, scope);
    effects.writes.push(...scope.writes.map(absolute));
    const mentioned = scope.mentions.filter(word => !word.startsWith("-"));
    effects.mentions.push(...mentioned.map(absolute));
    effects.unknownWrite ||= scope.unknownWrite;
    if (argv.some(word => commandName(plainText(word)) === "sqlite3") && mentioned.some(word => inside(butlerData, absolute(word.replace(/^file:/, "").replace(/\?.*$/, ""))))) effects.opensButlerData = true;
  };

  const tokens: Token[] = powershell ? lexPowerShell(source) : lexShell(source);
  for (const token of tokens) {
    if (token.kind === "word") words.push(token.value);
    else if (token.kind === "redirect") redirects.push(token.target);
    else if (token.kind === "input") effects.mentions.push(absolute(plainText(expand(token.source))));
    else if (token.kind === "nested") readScript(token.source, dialect, { cwd, variables }, effects, butlerData, depth + 1);
    else {
      flush();
      if (token.kind === "open") subshells.push({ cwd, variables: new Map(variables) });
      if (token.kind === "close") { const outer = subshells.pop(); if (outer) ({ cwd, variables } = outer); }
    }
  }
  flush();
}

/** The script a shell tool runs. Codex may pass argv; quoting each part keeps its words apart. */
function shellCommand(input: unknown): string | undefined {
  const command = (input as { command?: unknown } | undefined)?.command;
  if (typeof command === "string") return command;
  if (Array.isArray(command) && command.every(part => typeof part === "string")) return (command as string[]).map(part => `'${part.replaceAll("'", `'\\''`)}'`).join(" ");
  return undefined;
}

/**
 * Work out which rule actions a tool call performs and which files it touches.
 * Claude Code names its tools Edit, Write, MultiEdit, NotebookEdit, Bash and, on Windows, PowerShell; Codex uses apply_patch and Bash.
 */
export function classifyToolCall(toolName: string, input: unknown, cwd: string, guard: Protection): ToolCallEffect {
  const actions = new Set<RuleAction>();
  const record = (input ?? {}) as Record<string, unknown>;
  const absolute = (path: string) => resolve(cwd, nativeShellPath(path.replace(/^~(?=[\\/]|$)/, process.env.HOME || process.env.USERPROFILE || homedir())));
  let paths: string[] = [];

  if (["Edit", "Write", "MultiEdit", "NotebookEdit"].includes(toolName)) {
    const path = typeof record.file_path === "string" ? record.file_path : typeof record.notebook_path === "string" ? record.notebook_path : undefined;
    actions.add("write_file");
    if (path) { paths = [absolute(path)]; effectForPaths(actions, paths, toolName === "Write"); }
  } else if (toolName === "apply_patch" || ((toolName === "Edit" || toolName === "Write") && typeof record.command === "string")) {
    const patch = (typeof record.command === "string" ? record.command : Array.isArray(record.command) ? record.command.join("\n") : undefined) ?? (typeof record.input === "string" ? record.input : "");
    const parsed = patchPaths(patch);
    actions.add("write_file");
    paths = parsed.paths.map(absolute);
    effectForPaths(actions, paths, false);
    effectForPaths(actions, parsed.added.map(absolute), true);
  } else if (["Bash", "PowerShell", "exec_command", "shell"].includes(toolName)) {
    const command = shellCommand(record);
    if (!command) return { actions: [], paths: [] };
    // An argv always lexes as quoted POSIX words, whichever shell it then names.
    const dialect: Dialect = Array.isArray(record.command) ? "bash" : toolName === "PowerShell" ? "powershell" : guard.shell ?? "bash";
    const butlerData = resolve(guard.projectRoot, ".code-butler");
    const effects: Effects = { actions, writes: [], mentions: [], unknownWrite: false, opensButlerData: false };
    readScript(command, dialect, { cwd, variables: new Map() }, effects, butlerData);
    // A test log or other output in a temp directory is not a project file: no write rule applies to it.
    const written = effects.writes.filter(path => !isScratchOutput(path, guard.projectRoot));
    if (written.length || effects.unknownWrite) actions.add("write_file");
    effectForPaths(actions, written, true);
    const secretMentions = effects.mentions.filter(isSecretPath);
    if (secretMentions.length) actions.add("read_secrets");
    paths = [...new Set([...written, ...secretMentions])];
    // sqlite3 on Butler's database reads or writes it behind the MCP tools' back.
    if (effects.opensButlerData)
      return { actions: [...actions], paths, protected: "Do not open Code Butler's SQLite database directly. Use the code-butler MCP tools or the `code-butler` CLI." };
    for (const path of effects.writes) { const reason = protectedReason(path, guard); if (reason) return { actions: [...actions], paths, protected: reason }; }
    return { actions: [...actions], paths };
  } else {
    return { actions: [], paths: [] };
  }
  for (const path of paths) { const reason = protectedReason(path, guard); if (reason) return { actions: [...actions], paths, protected: reason }; }
  return { actions: [...actions], paths };
}

/** Paths as the rule store matches them: relative to the project when inside it. */
export function rulePaths(paths: string[], projectRoot: string): string[] {
  return [...new Set(paths.map(path => (inside(projectRoot, path) ? relative(projectRoot, path) || "." : path).split(sep).join("/")))].slice(0, 200);
}
