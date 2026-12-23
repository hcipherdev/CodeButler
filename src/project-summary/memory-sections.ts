import type { MemoryStore } from "../storage/store.js";
import type { MemorySearchResult, MemoryTrustDisplayStatus } from "../types.js";
import { lastAttentionDays } from "../memory/usage.js";
import { assessClaim } from "../memory/statement.js";
import { presentMemory, presentMemoryMarkdown } from "../memory/presentation.js";
export interface SummaryMemoryReader extends Pick<MemoryStore, "readMemorySearchResultsByIds"> {
    listMemories(input?: Parameters<MemoryStore["listMemories"]>[0]):
        Array<Pick<MemorySearchResult, "id" | "type" | "summary" | "statement" | "dedupeKey" | "relatedFiles">>;
    /** A full store also ranks by when agents last used each memory. */
    db?: MemoryStore["db"];
}

const TRUST_ORDER: Partial<Record<MemoryTrustDisplayStatus, number>> = { human_verified: 0, ai_validated: 1, evidence_backed: 2 };

export function selectSummaryMemories(store: SummaryMemoryReader): MemorySearchResult[] {
    const ids = store.listMemories({ layer: "core", lifecycleStatus: "current", qualityStatus: "active", limit: null })
        .filter(memory => (memory.type === "decision" || memory.type === "constraint") && assessClaim(memory) === "meaningful")
        .map(memory => memory.id);
    const lastUsed = store.db ? lastAttentionDays(store.db, "promoted") : new Map<string, string>();
    const rank = (memory: MemorySearchResult) => ({
        trust: TRUST_ORDER[memory.displayStatus ?? memory.trust?.displayStatus ?? "evidence_backed"] ?? 3,
        sources: new Set(memory.evidence.map(ref => ref.sourceId)).size,
        used: lastUsed.get(memory.id) ?? ""
    });
    // Every eligible memory stays in the file, most important first, so condensed agent views keep the head of each section:
    // verified before merely evidenced, then wider evidence, then recent use, then the newest.
    const ranks = new Map<string, ReturnType<typeof rank>>();
    const rankOf = (memory: MemorySearchResult) => ranks.get(memory.id) ?? ranks.set(memory.id, rank(memory)).get(memory.id)!;
    return store.readMemorySearchResultsByIds(ids, { lifecycleStatus: "current" })
        .sort((a, b) => a.type.localeCompare(b.type) || rankOf(a).trust - rankOf(b).trust || rankOf(b).sources - rankOf(a).sources ||
            rankOf(b).used.localeCompare(rankOf(a).used) || (b.validFrom ?? "").localeCompare(a.validFrom ?? "") || a.id.localeCompare(b.id));
}

/** The order summary inputs were fingerprinted in before importance ranking, so ranking changes never mark a summary stale. */
export function canonicalSummaryOrder(memories: readonly MemorySearchResult[]): MemorySearchResult[] {
    return [...memories].sort((a, b) => a.type.localeCompare(b.type) || (b.validFrom ?? "").localeCompare(a.validFrom ?? "") || a.id.localeCompare(b.id));
}
export function renderMemorySections(memories: MemorySearchResult[]): {
    decisions: string;
    constraints: string;
} {
    const render = (type: string) => memories.filter(m => m.type === type && m.kind === "promoted" &&
        m.layer === "core" && m.lifecycleStatus === "current" && m.qualityStatus === "active" && assessClaim(m) === "meaningful")
        .map(m => presentMemoryMarkdown(presentMemory(m), { link: "memory:" + encodeURIComponent(m.id), label: m.id })).join("\n");
    return { decisions: render("decision") || "No current project decisions have been recorded.",
        constraints: render("constraint") || "No current project constraints have been recorded." };
}
const headings = ["What this is", "How it's built", "Where things stand", "Open risks and questions", "How to verify changes"] as const;
const aliases: Record<string, string> = {
    "project purpose": "What this is", "purpose": "What this is",
    "architecture": "How it's built", "current status": "Where things stand",
    "known risks": "Open risks and questions", "verification commands": "How to verify changes"
};
/** Accept older provider documents while owning all memory-backed sections ourselves. */
export function assembleHumanSummary(memories: MemorySearchResult[], markdown: string): string {
    const sections = new Map<string, string[]>();
    let heading: string | undefined;
    let sawHeading = false;
    const intro: string[] = [];
    for (const line of markdown.trim().split(/\r?\n/)) {
        const match = line.match(/^#{1,2}\s+(.+?)\s*$/);
        if (match) {
            sawHeading = true;
            const normalized = match[1]!.toLowerCase();
            heading = headings.find(h => h.toLowerCase() === normalized) ?? aliases[normalized];
            if (heading && !sections.has(heading))
                sections.set(heading, []);
            continue;
        }
        if (heading)
            sections.get(heading)!.push(line);
        else if (!sawHeading)
            intro.push(line);
    }
    const knowledge = renderMemorySections(memories);
    const content = (key: string, fallback: string) => sections.get(key)?.join("\n").trim() || fallback;
    return [
        "# Project summary", "",
        "## What this is", content("What this is", intro.join("\n").trim() || "Project knowledge collected from the repository and recorded memories."), "",
        "## How it's built", content("How it's built", "Architecture details have not been recorded yet."), "",
        "## Where things stand", content("Where things stand", "Current project status has not been recorded yet."), "",
        "## Key decisions", knowledge.decisions, "",
        "## Project constraints", knowledge.constraints, "",
        "## Open risks and questions", content("Open risks and questions", "No open risks or questions have been recorded."), "",
        "## How to verify changes", content("How to verify changes", "Use the project's documented build and test commands.")
    ].join("\n");
}
