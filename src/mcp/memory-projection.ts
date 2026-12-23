import { z } from "zod";

import { CORE_LAYER } from "../memory/layer.js";
import { applicabilityLabel } from "../memory/presentation.js";
import type {
  Applicability,
  EvidenceRef,
  MemoryLifecycleStatus,
  MemoryQualityStatus,
  MemoryScope,
  MemorySearchResult,
  MemoryStatementFields,
  MemoryTrustDisplayStatus,
  MemoryType,
  RankingMetadata,
  TemporaryMemory,
  TemporaryMemoryKind
} from "../types.js";
import { excerptText } from "./excerpt.js";

/**
 * The compact shapes MCP tools return by default. A full memory hit carries citations with
 * chunk summaries, trust detail, presentation slots and applicability boilerplate, which
 * agents rarely read but always pay for; a compact hit keeps the claim, why, where and how
 * far to trust it, and `detail: "full"` brings the rest back.
 */
export type ResponseDetail = "compact" | "full";

export const responseDetailSchema = z.enum(["compact", "full"]).optional()
  .describe("compact (default): each hit's claim, reason, files, status and up to three evidence references. full: the complete record with citations, trust detail and presentation.");

const MAX_RELATED_FILES = 8;
const MAX_EVIDENCE = 3;
const MAX_TEMPORARY_FILES = 5;
const TEMPORARY_SUMMARY_CHARS = 300;

export interface CompactEvidence {
  sourceType: EvidenceRef["sourceType"];
  sourceId: string;
  locator?: string;
  label?: string;
}

export interface CompactApplies {
  status: Applicability["status"];
  label: string;
  reasons?: string[];
}

export interface CompactMemoryHit {
  id: string;
  kind: MemorySearchResult["kind"];
  type: MemoryType;
  title: string;
  summary: string;
  reason?: string;
  /** Length of the whole reason when `reason` is an excerpt. */
  reasonLength?: number;
  fields?: MemoryStatementFields;
  relatedFiles?: string[];
  relatedFilesTotal?: number;
  status: {
    lifecycle?: MemoryLifecycleStatus;
    quality: MemoryQualityStatus;
    trust?: MemoryTrustDisplayStatus;
    since?: string;
    until?: string;
    reason?: string;
    qualityReasons?: string[];
  };
  layer?: string;
  evidence: CompactEvidence[];
  evidenceTotal?: number;
  applies?: CompactApplies;
  match?: { terms: number; matched: number };
  ranking?: RankingMetadata;
  reviewToken?: string;
}

export function compactMemoryHit(memory: MemorySearchResult, terms: string[]): CompactMemoryHit {
  const reason = memory.reason.trim() ? excerptText(memory.reason, terms) : undefined;
  const fields = distinctFields(memory);
  const lifecycle = memory.lifecycleStatus;
  const ended = lifecycle !== undefined && lifecycle !== "current";
  const trust = memory.displayStatus ?? memory.trust?.displayStatus;
  const labels = new Map((memory.citations ?? []).map((citation) => [`${citation.sourceId}\0${citation.locator ?? ""}`, citation.label]));
  const applies = compactApplies(memory.scope, memory.applicability);
  return {
    id: memory.id,
    kind: memory.kind,
    type: memory.type,
    title: memory.title,
    summary: memory.summary,
    ...(reason ? { reason: reason.text } : {}),
    ...(reason?.excerpted ? { reasonLength: memory.reason.length } : {}),
    ...(fields ? { fields } : {}),
    ...(memory.relatedFiles.length > 0 ? { relatedFiles: memory.relatedFiles.slice(0, MAX_RELATED_FILES) } : {}),
    ...(memory.relatedFiles.length > MAX_RELATED_FILES ? { relatedFilesTotal: memory.relatedFiles.length } : {}),
    status: {
      ...(lifecycle ? { lifecycle } : {}),
      quality: memory.qualityStatus,
      ...(trust ? { trust } : {}),
      ...(memory.validFrom ? { since: memory.validFrom } : {}),
      ...(ended && memory.validUntil ? { until: memory.validUntil } : {}),
      ...(ended && memory.statusReason ? { reason: memory.statusReason } : {}),
      ...(memory.qualityStatus !== "active" && memory.qualityReasons.length > 0 ? { qualityReasons: memory.qualityReasons } : {})
    },
    ...(memory.layer && memory.layer !== CORE_LAYER ? { layer: memory.layer } : {}),
    evidence: memory.evidence.slice(0, MAX_EVIDENCE).map((ref) => compactEvidence(ref, labels)),
    ...(memory.evidence.length > MAX_EVIDENCE ? { evidenceTotal: memory.evidence.length } : {}),
    ...(applies ? { applies } : {}),
    ...(memory.match ? { match: memory.match } : {}),
    ...(memory.ranking ? { ranking: memory.ranking } : {}),
    ...(memory.reviewToken ? { reviewToken: memory.reviewToken } : {})
  };
}

export interface CompactTemporaryItem {
  id: string;
  kind: TemporaryMemoryKind;
  title: string;
  summary: string;
  /** Length of the whole summary when `summary` is cut. */
  summaryLength?: number;
  relatedFiles?: string[];
  relatedFilesTotal?: number;
  evidence?: CompactEvidence;
  applies?: CompactApplies;
  createdAt: string;
  expiresAt: string;
}

export function compactTemporaryItem(memory: TemporaryMemory): CompactTemporaryItem {
  const summary = cutAtWord(memory.summary, TEMPORARY_SUMMARY_CHARS);
  const source = memory.evidence[0];
  const applies = compactApplies(memory.scope, memory.applicability);
  return {
    id: memory.id,
    kind: memory.kind,
    title: memory.title,
    summary,
    ...(summary.length < memory.summary.length ? { summaryLength: memory.summary.length } : {}),
    ...(memory.relatedFiles.length > 0 ? { relatedFiles: memory.relatedFiles.slice(0, MAX_TEMPORARY_FILES) } : {}),
    ...(memory.relatedFiles.length > MAX_TEMPORARY_FILES ? { relatedFilesTotal: memory.relatedFiles.length } : {}),
    ...(source ? { evidence: compactEvidence(source, new Map()) } : {}),
    ...(applies ? { applies } : {}),
    createdAt: memory.createdAt,
    expiresAt: memory.expiresAt
  };
}

/** Statement fields that add something beyond the summary and reason already shown. */
function distinctFields(memory: MemorySearchResult): MemoryStatementFields | undefined {
  const shown = new Set([memory.summary.trim(), memory.reason.trim()]);
  const entries = Object.entries(memory.statement?.fields ?? {})
    .filter((entry): entry is [string, string] => typeof entry[1] === "string" && entry[1].trim() !== "" && !shown.has(entry[1].trim()));
  return entries.length > 0 ? Object.fromEntries(entries) as MemoryStatementFields : undefined;
}

/** Only scopes that limit where advice holds; the "not established" default says nothing. */
function compactApplies(scope: MemoryScope | undefined, applicability: Applicability | undefined): CompactApplies | undefined {
  if (scope?.kind !== "conditional" && applicability?.status !== "mismatch") return undefined;
  return {
    status: applicability?.status ?? "needs_verification",
    label: applicabilityLabel(scope),
    ...(applicability?.status === "mismatch" && applicability.reasons.length > 0 ? { reasons: applicability.reasons } : {})
  };
}

function compactEvidence(ref: EvidenceRef, labels: Map<string, string>): CompactEvidence {
  const label = labels.get(`${ref.sourceId}\0${ref.locator ?? ""}`);
  return {
    sourceType: ref.sourceType,
    sourceId: ref.sourceId,
    ...(ref.locator ? { locator: ref.locator } : {}),
    ...(label ? { label } : {})
  };
}

function cutAtWord(text: string, limit: number): string {
  if (text.length <= limit) return text;
  const cut = text.slice(0, limit);
  const space = cut.lastIndexOf(" ");
  return `${(space > limit * 0.6 ? cut.slice(0, space) : cut).trimEnd()}…`;
}
