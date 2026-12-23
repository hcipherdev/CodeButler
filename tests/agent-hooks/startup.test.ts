// Tests what src/cli.ts and src/cli/run-hook.ts load at startup, so `code-butler hooks run` stays fast around every tool call.
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const sourceRoot = fileURLToPath(new URL("../../src", import.meta.url));

/** The modules a source file imports before its own code runs: no type-only and no dynamic imports. */
function startupImports(file: string): string[] {
  const { outputText } = ts.transpileModule(readFileSync(file, "utf8"), { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, verbatimModuleSyntax: false } });
  const statements = ts.createSourceFile(file, outputText, ts.ScriptTarget.ES2022).statements;
  return statements.flatMap(statement => (ts.isImportDeclaration(statement) || ts.isExportDeclaration(statement)) && statement.moduleSpecifier && ts.isStringLiteral(statement.moduleSpecifier) ? [statement.moduleSpecifier.text] : []);
}

function startupFiles(entry: string): string[] {
  const visited = new Set<string>(), pending = [resolve(sourceRoot, entry)];
  while (pending.length) {
    const file = pending.pop()!;
    if (visited.has(file)) continue;
    visited.add(file);
    for (const specifier of startupImports(file)) if (specifier.startsWith(".")) pending.push(resolve(dirname(file), specifier.replace(/\.js$/, ".ts")));
  }
  return [...visited].map(file => relative(sourceRoot, file).replaceAll("\\", "/"));
}

describe("hook startup", () => {
  it("starts the CLI from Node built-ins only", () => {
    expect(startupImports(resolve(sourceRoot, "cli.ts")).filter(specifier => !specifier.startsWith("node:"))).toEqual([]);
  });

  it("runs a hook without loading storage, sync, the MCP server or the full CLI", () => {
    const hookFiles = startupFiles("cli/run-hook.ts");
    expect(hookFiles).toContain("agent-hooks/run.ts");
    const heavyModules = ["cli/main.ts", "server.ts", "storage/store.ts", "storage/open-configured-store.ts", "cloud/client.ts", "cloud/sync-owner.ts", "project-summary/service.ts"];
    expect(hookFiles.filter(file => heavyModules.includes(file))).toEqual([]);
    expect(hookFiles.length).toBeLessThan(60);
  });
});
