import { memoryScopeSchema, targetEnvironmentSchema, SCOPE_GUIDANCE } from "../../memory/scope.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

import type { ProjectMemoryToolHandlers } from "../tools.js";
import { asCompactJsonContent, asJsonContent, compactOptionalInput, contextMaxCharsSchema, searchMaxCharsSchema } from "./shared.js";
import { shapeProjectBrief, shapeSearchProjectMemory } from "../search-response.js";
import { responseDetailSchema } from "../memory-projection.js";
import { ruleQuerySchema, RULES_INSTRUCTIONS } from "../../rules/match.js";
import { agentRecordInputSchema, RECORD_RULE_ATTESTATION_DESCRIPTION } from "../../rules/attestations.js";
import { projectRuleChangeSchema, projectRuleIdSchema, projectRuleInputSchema, projectRuleInspectionSchema, ruleRevisionSchema } from "../../rules/project-rules.js";

export function registerSourceToolGroup(
  server: McpServer,
  handlers: ProjectMemoryToolHandlers
): void {
  server.registerTool("get_applicable_rules", {
    description: RULES_INSTRUCTIONS,
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    inputSchema: ruleQuerySchema.shape
  }, async input => ({ content: [{ type: "text" as const, text: JSON.stringify(await handlers.get_applicable_rules(input)) }] }));
  server.registerTool("record_rule_attestation", {
    description: RECORD_RULE_ATTESTATION_DESCRIPTION,
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    inputSchema: agentRecordInputSchema.shape
  }, async input => asJsonContent(await handlers.record_rule_attestation(agentRecordInputSchema.parse(input))));
  server.registerTool("propose_project_rule", {
    description: "When the user asks to add or edit a rule in the current project, save a pending proposal. For an edit, send the project rule ID, its current revision, and the full replacement. The proposal applies only after a person approves it in Desktop or the CLI.",
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    inputSchema: {
      operation: z.enum(["add", "edit"]),
      rule: projectRuleInputSchema,
      ruleId: projectRuleIdSchema.optional(),
      expectedRevision: ruleRevisionSchema.optional()
    }
  }, async input => asJsonContent(await handlers.propose_project_rule(projectRuleChangeSchema.parse(input))));
  server.registerTool("review_project_rules", {
    description: "List pending or stale project rule proposals, or show one proposal and the current saved version. Use ruleId to read the saved rule and its revision, including disabled rules. This tool cannot approve or reject proposals.",
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    inputSchema: projectRuleInspectionSchema.shape
  }, async input => asJsonContent(await handlers.review_project_rules(projectRuleInspectionSchema.parse(input))));
  server.registerTool("current_project", {
    description: "Report which project-local Code Butler store this MCP server is using. When it reports no project, call it again with projectRoot set to your current working directory.",
    inputSchema: {
      projectRoot: z.string().trim().min(1).max(4096).optional()
        .describe("Absolute path of your current working directory. Only needed when no project is reported.")
    }
  }, async ({ projectRoot }) => asJsonContent(await handlers.current_project(projectRoot ? { projectRoot } : {})));

  server.registerTool("search_project_memory", {
    description: "Search local project memory. Promoted memories are returned ahead of raw source matches. Memory hits are compact by default; pass detail \"full\" for citations, trust detail and presentation." + SCOPE_GUIDANCE,
    inputSchema: {
      targetEnvironment: targetEnvironmentSchema.optional(),
      query: z.string().min(1),
      sourceTypes: z.array(z.enum(["conversation", "commit", "decision"])).optional(),
      limit: z.number().int().positive().max(100).optional(),
      maxChars: searchMaxCharsSchema,
      detail: responseDetailSchema
    }
  }, async ({ maxChars, detail, ...input }) => asCompactJsonContent(shapeSearchProjectMemory(await handlers.search_project_memory(
    compactOptionalInput<Parameters<ProjectMemoryToolHandlers["search_project_memory"]>[0]>(input)
  ), { query: input.query, maxChars, detail })));

  server.registerTool("read_memory_source", {
    description: "Read the raw stored source for a memory source id. Pass chunkId from a search hit to read just that chunk in full.",
    inputSchema: { sourceId: z.string().min(1), chunkId: z.string().min(1).optional() }
  }, async ({ chunkId, ...input }) => asJsonContent(chunkId === undefined
    ? await handlers.read_memory_source(input)
    : await handlers.read_memory_chunk({ ...input, chunkId })));

  server.registerTool("find_decisions", {
    description: "Find project decisions from manual records and promoted decision memories." + SCOPE_GUIDANCE,
    inputSchema: {
      targetEnvironment: targetEnvironmentSchema.optional(),
      topic: z.string().optional(),
      limit: z.number().int().positive().max(100).optional()
    }
  }, async (input) => asJsonContent(await handlers.find_decisions(
    compactOptionalInput<Parameters<ProjectMemoryToolHandlers["find_decisions"]>[0]>(input)
  )));

  server.registerTool("find_related_commits", {
    description: "Find ingested Git commits by query or changed file path.",
    inputSchema: {
      query: z.string().optional(),
      filePath: z.string().optional(),
      limit: z.number().int().positive().max(100).optional()
    }
  }, async (input) => asJsonContent(await handlers.find_related_commits(
    compactOptionalInput<Parameters<ProjectMemoryToolHandlers["find_related_commits"]>[0]>(input)
  )));

  server.registerTool("sync_project_memory", {
    description: "Run an incremental sync from configured Git, Codex, and Claude sources.",
    inputSchema: { source: z.enum(["git", "codex", "claude", "all"]).optional() }
  }, async (input) => asJsonContent(await handlers.sync_project_memory(
    compactOptionalInput<Parameters<ProjectMemoryToolHandlers["sync_project_memory"]>[0]>(input)
  )));

  server.registerTool("summarize_project_state", {
    description: "Summarize the current local project memory index and sync state.",
    inputSchema: {}
  }, async () => asJsonContent(await handlers.summarize_project_state()));

  server.registerTool("list_source_failures", {
    description: "List persisted source parsing failures and their repair status.",
    inputSchema: {
      adapter: z.enum(["git", "codex", "claude"]).optional(),
      resolved: z.boolean().optional(),
      limit: z.number().int().min(1).max(100).optional()
    }
  }, async (input) => asJsonContent(await handlers.list_source_failures(
    compactOptionalInput<Parameters<ProjectMemoryToolHandlers["list_source_failures"]>[0]>(input)
  )));

  server.registerTool("run_doctor", {
    description: "Run a read-only Code Butler health check for the current project.",
    inputSchema: {}
  }, async () => asJsonContent(await handlers.run_doctor()));

  server.registerTool("summarize_project_brief", {
    description: "Read the project summary, freshness, runtime state, and bounded catalogs and always-applicable guidance for approved project and global rules. The summary is condensed: it keeps the narrative and the most important decisions and constraints (human-verified and best-evidenced first), and summaryOmitted counts the rest, which are in the file at summaryPath and searchable with find_memories. Use get_applicable_rules for planned actions and paths, and fetch all remaining required pages.",
    inputSchema: {
      maxChars: contextMaxCharsSchema
    }
  }, async ({ maxChars }) => asCompactJsonContent(shapeProjectBrief(await handlers.summarize_project_brief(), maxChars)));

  server.registerTool("refresh_project_summary", {
    description: "Refresh the local project narrative summary without rewriting AGENTS.md or CLAUDE.md.",
    inputSchema: { force: z.boolean().optional() }
  }, async (input) => asJsonContent(await handlers.refresh_project_summary(
    compactOptionalInput<Parameters<ProjectMemoryToolHandlers["refresh_project_summary"]>[0]>(input)
  )));
}
