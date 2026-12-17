import { normalizeCitation, citationDocumentName, citationKnowledgeBaseId, citationRawText } from './normalize.ts';
import { PlatformError, searchPlatform } from './platform.ts';
import { isRecord } from './contracts.ts';
import type { Citation, Coverage, Fetcher, JsonRecord, KnowledgeBase, RetrievalConfig, ServiceConfig } from './contracts.ts';
import type { SearchGate } from './gate.ts';
import { evidenceScore } from './evidence.ts';
import type { EvidenceDecision, EvidenceText } from './evidence.ts';
import { diagnosticCredentials, diagnosticErrorCode, diagnosticId, diagnosticText } from './diagnostics.ts';

export interface CandidateDecision {
  libraryId: string;
  chunkId: string;
  score: number | null;
  topics: number[];
  reason: string;
  documentName?: string;
  excerpt?: string;
  excerptTruncated?: boolean;
}

export type CandidateReport = (decision: CandidateDecision, raw: JsonRecord, citation?: Citation) => void;

export function diagnosticDocumentName(raw: JsonRecord, credentials: ReturnType<typeof diagnosticCredentials>) {
  return diagnosticText(citationDocumentName(raw), 240, credentials) || undefined;
}

/** 只使用平台章节字段或正文里明确标出的短标题做补查词。 */
export function sectionName(raw: JsonRecord) {
  const meta = isRecord(raw.meta) ? raw.meta : {};
  const candidate = [raw.section_title, raw.heading, meta.section_title, meta.heading].find(value => typeof value === 'string')
    ?? citationRawText(raw).match(/^\s*(?:#{1,6}\s+|(?:第[一二三四五六七八九十\d]+[章节]|\d+(?:\.\d+)+)\s+)([^\r\n]+)/u)?.[1];
  return typeof candidate === 'string' && /^[\p{L}\p{N}（）()、 /-]{3,40}$/u.test(candidate.trim()) ? candidate.trim() : undefined;
}

export interface LibrarySearchTrace {
  phase: string;
  libraryId?: string;
  ms: number;
  errorCode?: string;
  returned?: number;
  requestedTop?: number;
  scoped?: number;
  kept?: number;
  platformTotal?: number;
  hits?: CandidateDecision[];
}

function describeCandidate(raw: JsonRecord, reason: string, topics: number[] = []): CandidateDecision {
  const score = evidenceScore(raw.rank_score);
  return { libraryId: diagnosticId(citationKnowledgeBaseId(raw)) ?? '', chunkId: diagnosticId(raw.chunk_id ?? raw.chunkId ?? raw.id) ?? '',
    score: score < 0 ? null : score, topics, reason };
}

interface RetrieveOptions {
  config: ServiceConfig;
  gate: SearchGate;
  settings: RetrievalConfig;
  query: string;
  ids: ReadonlySet<string>;
  top: number;
  roundSignal: AbortSignal;
  signal?: AbortSignal;
  fetcher?: Fetcher;
  priorityIds?: readonly string[];
  supplement?: string;
  enough?: (chunks: JsonRecord[]) => boolean;
  exploratory?: boolean;
  focusedQueries?: (chunks: JsonRecord[], widen: boolean) => readonly string[];
  semanticSupplement?: (chunks: JsonRecord[]) => Promise<string | undefined>;
  verifySupplement?: (chunks: JsonRecord[]) => Promise<void>;
  passFinished?: (pass: { phase: string; attempted: number; completed: number; ms: number }) => void;
  libraryFinished?: (batch: LibrarySearchTrace) => void;
}

/** 每个库独立召回。每轮只启动少量工作任务，平台请求仍共用全局限流队列。 */
export async function retrieveLibraries({ config, gate, settings, query, ids, top, roundSignal, signal, fetcher, priorityIds, supplement, enough, exploratory, focusedQueries, semanticSupplement, verifySupplement, passFinished, libraryFinished }: RetrieveOptions) {
  const libraryIds = [...ids].sort();
  const candidates = new Map<string, Map<string, JsonRecord>>();
  const attempted = new Set<string>();
  const completed = new Set<string>();
  let firstFailure: unknown;
  let mixedFailures = false;
  const perLibraryTop = Math.min(top, settings.perLibraryTop);
  const maxTop = Math.max(perLibraryTop, settings.expandedPerLibraryTop ?? perLibraryTop);
  const coverageLimits = new Set<NonNullable<Coverage['limits']>[number]>();
  const retryable = new Set<string>();
  const credentials = libraryFinished ? diagnosticCredentials(config) : [];
  const collected = () => libraryIds.flatMap(id => [...(candidates.get(id)?.values() ?? [])]);
  async function pass(phase: string, libraries: readonly string[], searchQuery: string, requestedTop = perLibraryTop) {
    const saturated = new Set<string>();
    if (!libraries.length) return saturated;
    const started = performance.now();
    // Include the full planned scope even when the deadline expires in the queue.
    libraries.forEach(id => attempted.add(id));
    if (roundSignal.aborted) {
      passFinished?.({ phase, attempted: libraries.length, completed: 0, ms: 0 });
      return saturated;
    }
    let next = 0;
    let success = 0;
    async function worker() {
      while (next < libraries.length && !roundSignal.aborted) {
        const libraryId = libraries[next++];
        const began = performance.now();
        let libraryDeadline: AbortSignal | undefined;
        const trace: LibrarySearchTrace | undefined = libraryFinished && { phase, libraryId: diagnosticId(libraryId), requestedTop, ms: 0 };
        try {
          const chunks = await gate.run(roundSignal, async () => {
            libraryDeadline = AbortSignal.timeout(settings.libraryTimeoutMs);
            const librarySignal = AbortSignal.any([roundSignal, libraryDeadline]);
            librarySignal.throwIfAborted();
            const result = await searchPlatform(config, searchQuery, [libraryId], requestedTop, librarySignal, fetcher);
            librarySignal.throwIfAborted();
            const scoped = result.chunks.filter((chunk): chunk is JsonRecord => isRecord(chunk) && citationKnowledgeBaseId(chunk) === libraryId);
            const total = typeof result.totalCount === 'number' ? result.totalCount
              : typeof result.totalCount === 'string' && /^\d+$/u.test(result.totalCount) ? Number(result.totalCount) : NaN;
            if (scoped.length >= requestedTop || (scoped.length > 0 && total > scoped.length)) saturated.add(libraryId);
            if (trace) {
              trace.returned = result.chunks.length;
              trace.scoped = scoped.length;
              trace.kept = Math.min(scoped.length, requestedTop);
              if (Number.isSafeInteger(total)) trace.platformTotal = total;
              let inScope = 0;
              // Keep the response order and bound the trace even when the platform ignores top.
              trace.hits = result.chunks.slice(0, 40).filter(isRecord).map(chunk => {
                if (citationKnowledgeBaseId(chunk) !== libraryId) return describeCandidate(chunk, 'outside-scope');
                return { ...describeCandidate(chunk, inScope++ < requestedTop ? 'received' : 'per-library-limit'),
                  documentName: diagnosticDocumentName(chunk, credentials) };
              });
            }
            if (result.chunks.length && !scoped.length) throw new PlatformError('INVALID_SEARCH_SCOPE', '平台切片与请求的知识库不匹配');
            return scoped.slice(0, requestedTop);
          });
          const batch = candidates.get(libraryId) ?? new Map<string, JsonRecord>();
          for (const chunk of chunks) {
            const key = JSON.stringify([chunk.chunk_id ?? chunk.chunkId ?? chunk.id ?? chunk,
              chunk.document_version ?? chunk.documentVersion ?? chunk.version ?? (isRecord(chunk.meta) ? chunk.meta.version : undefined)]);
            const previous = batch.get(key);
            if (!previous || validScore(chunk) > validScore(previous)) batch.set(key, chunk);
          }
          candidates.set(libraryId, batch);
          completed.add(libraryId);
          success++;
        } catch (error) {
          const timedOut = libraryDeadline?.aborted || (isRecord(error) && error.name === 'TimeoutError');
          if (trace) trace.errorCode = roundSignal.aborted ? diagnosticErrorCode(roundSignal.reason)
            : timedOut ? 'LIBRARY_SEARCH_TIMEOUT' : diagnosticErrorCode(error);
          if (roundSignal.aborted) return;
          const failure = timedOut ? new PlatformError('LIBRARY_SEARCH_TIMEOUT', '知识库检索超时') : error;
          if ((phase === 'priority' || phase === 'original') && failure instanceof PlatformError
              && (failure.code === 'LIBRARY_SEARCH_TIMEOUT' || [502, 503, 504].includes(failure.status ?? 0))) retryable.add(libraryId);
          if (firstFailure && errorCode(firstFailure) !== errorCode(failure)) mixedFailures = true;
          firstFailure ??= failure;
        } finally {
          if (trace) {
            trace.ms = Math.round(performance.now() - began);
            libraryFinished?.(trace);
          }
        }
      }
    }
    await Promise.all(libraries.slice(0, gate.concurrency).map(() => worker()));
    passFinished?.({ phase, attempted: libraries.length, completed: success, ms: Math.round(performance.now() - started) });
    if (exploratory && (phase === 'expanded' || phase === 'focused') && success < libraries.length && !roundSignal.aborted) coverageLimits.add('supplement-failed');
    return saturated;
  }
  const priority = libraryIds.filter(id => priorityIds?.includes(id));
  async function expand(initial: Set<string>) {
    let current = initial;
    const sizes = [...new Set([Math.min(10, maxTop), maxTop])].filter(size => size > perLibraryTop);
    for (const size of sizes) {
      if (!current.size || roundSignal.aborted) break;
      current = await pass('expanded', [...current], query, size);
    }
    if (current.size) coverageLimits.add('candidate-cap');
  }
  const saturated = await pass('priority', priority, query);
  const prioritySaturated = saturated.size > 0;
  if (exploratory) await expand(saturated);
  saturated.clear();
  if (exploratory || !priority.length || !enough?.(collected())) {
    const original = await pass('original', libraryIds.filter(id => !priority.includes(id)), query);
    original.forEach(id => saturated.add(id));
  }
  if (!roundSignal.aborted && retryable.size) {
    const retry = await pass('retry', [...retryable].filter(id => !completed.has(id)), query);
    retry.forEach(id => saturated.add(id));
  }
  if (supplement && !enough?.(collected())) {
    await pass('paraphrase', libraryIds.filter(id => attempted.has(id)), supplement);
  }
  signal?.throwIfAborted();
  if (!completed.size) {
    if (roundSignal.aborted) throw new PlatformError('SEARCH_TIMEOUT', '本轮知识库检索超时');
    if (!mixedFailures && firstFailure instanceof PlatformError) throw firstFailure;
    throw new PlatformError('SEARCH_UNAVAILABLE', '所有知识库均未完成检索，请检查平台服务或稍后重新发送');
  }
  if (exploratory) {
    if (!priority.length || !enough?.(collected())) await expand(saturated);
    else if (saturated.size) coverageLimits.add('candidate-cap');
    if (!roundSignal.aborted) {
      const seen = new Set([query, supplement]);
      const focused = focusedQueries?.(collected(), prioritySaturated || saturated.size > 0) ?? [];
      for (const rewrite of focused) {
        if (roundSignal.aborted || seen.size >= 4) break;
        if (seen.has(rewrite) || rewrite.length > config.limits.maxQueryCharacters) continue;
        seen.add(rewrite);
        const targets = priority.length ? priority : libraryIds;
        if ((await pass('focused', targets, rewrite, maxTop)).size) coverageLimits.add('candidate-cap');
        if (priority.length && !enough?.(collected()) && !roundSignal.aborted
            && (await pass('focused', libraryIds.filter(id => !priority.includes(id)), rewrite, maxTop)).size) coverageLimits.add('candidate-cap');
      }
    }
  }
  if (semanticSupplement && !roundSignal.aborted) {
    const initial = collected();
    const paraphrase = await semanticSupplement(initial);
    if (paraphrase && !roundSignal.aborted) {
      const originals = new Set(initial);
      await pass('semantic-paraphrase', libraryIds, paraphrase);
      const added = collected().filter(candidate => !originals.has(candidate));
      if (added.length && !roundSignal.aborted) await verifySupplement?.(added);
    }
    signal?.throwIfAborted();
  }
  signal?.throwIfAborted();
  if (exploratory && roundSignal.aborted) coverageLimits.add('deadline');
  const chunks = collected();
  return { chunks, totalCount: chunks.length, coverage: {
    completed: completed.size, requested: attempted.size,
    ...(attempted.size < libraryIds.length ? { available: libraryIds.length } : {}),
    ...(coverageLimits.size ? { limits: [...coverageLimits] } : {}),
  } };
}

const errorCode = (err: unknown) => isRecord(err) ? err.code : undefined;
const validScore = (chunk: JsonRecord) => evidenceScore(chunk.rank_score);

// 消除排版换行造成的重复，保留拉丁文、数字和单位之间的分隔。
const evidenceText = (value: string) => value.trim().replace(/\s+/gu, ' ').replace(/(?<=\p{Script=Han}) (?=\p{Script=Han})/gu, '');

function evidenceKey(citation: Citation) {
  if (!citation.modelText) return null;
  const { source, documentName, content, tables, images } = citation;
  const meta = isRecord(source.meta) ? source.meta : {};
  const versions = ['version', 'document_version', 'documentVersion', 'revision', 'version_id']
    .map(key => source[key] ?? meta[key] ?? null);
  return JSON.stringify([
    citation.documentGroupId ?? documentName, versions, citation.effectiveDate ?? null, evidenceText(content),
    tables.map(table => table.rows.map(row => row.map(cell => ({ ...cell, text: evidenceText(cell.text) })))),
    images.map(({ id, caption }) => [id, evidenceText(caption)]),
  ]);
}

/** 按平台得分选证据。顺序相同时沿用稳定的库 ID 和库内顺序，保留所有入选证据的重复来源。 */
export function selectEvidence(chunks: readonly JsonRecord[], catalog: readonly KnowledgeBase[], ids: ReadonlySet<string>, snapshotId: string, limit: number, threshold: number,
  evaluate?: (item: EvidenceText) => EvidenceDecision, report?: CandidateReport, diversify = false): Citation[] {
  function diagnose(raw: JsonRecord, reason: string, topics: number[] = [], citation?: Citation) {
    report?.(describeCandidate(raw, reason, topics), raw, citation);
  }
  const ordered = chunks.flatMap(raw => {
    if (!ids.has(citationKnowledgeBaseId(raw))) { diagnose(raw, 'outside-scope'); return []; }
    const score = validScore(raw);
    if (score < threshold) { diagnose(raw, score < 0 ? 'missing-score' : 'below-threshold'); return []; }
    const citation = normalizeCitation(raw, 0, snapshotId, catalog);
    const match: EvidenceDecision = evaluate?.({ text: citation.modelText, documentName: citation.documentName,
      documentVersion: citation.documentVersion, effectiveDate: citation.effectiveDate })
      ?? { topics: [0], directTopics: [0], quality: 2, reason: 'direct' };
    if (!match.topics.length) { diagnose(raw, match.reason, [], citation); return []; }
    return [{ raw, citation, match, score }];
  }).sort((a, b) => b.match.quality - a.match.quality || b.score - a.score);
  const seenSlices = new Set();
  const evidenceGroups = new Map<string, { primary: typeof ordered[number]; equivalents: typeof ordered }>();
  for (const item of ordered) {
    const { raw, citation, match } = item;
    const sliceKey = JSON.stringify([citation.knowledgeBaseId, citation.documentVersion, citation.effectiveDate,
      citation.chunkId || [citation.documentId, citation.documentName, citation.page, citation.modelText, citation.images.map(image => image.id)]]);
    if (seenSlices.has(sliceKey)) { diagnose(raw, 'duplicate-slice', match.topics, citation); continue; }
    seenSlices.add(sliceKey);
    const key = evidenceKey(citation) ?? sliceKey;
    const group = evidenceGroups.get(key);
    if (group) {
      group.equivalents.push(item);
    } else {
      evidenceGroups.set(key, { primary: item, equivalents: [] });
    }
  }
  // 先给各所问事项留出证据位置，再用剩余额度补高分候选，避免单一事项占满上限。
  const chosen = new Set<string>();
  const covered = new Set<number>();
  const sourceGroups = new Set<string>();
  const groupOf = ({ raw, citation }: typeof ordered[number]) => JSON.stringify([
    citation.documentGroupId ?? [citation.knowledgeBaseId, citation.documentId || citation.documentName], citation.documentVersion, sectionName(raw),
  ]);
  for (const [key, { primary }] of evidenceGroups) {
    if (chosen.size >= limit) break;
    const topics = primary.match.directTopics;
    if (![...topics].some(topic => !covered.has(topic))) continue;
    chosen.add(key);
    for (const topic of topics) covered.add(topic);
    if (diversify) sourceGroups.add(groupOf(primary));
  }
  if (diversify) for (const [key, { primary }] of evidenceGroups) {
    if (chosen.size >= limit) break;
    if (!primary.match.directTopics.length) continue;
    const group = groupOf(primary);
    if (sourceGroups.has(group)) continue;
    sourceGroups.add(group);
    chosen.add(key);
  }
  for (const key of evidenceGroups.keys()) {
    if (chosen.size >= limit) break;
    chosen.add(key);
  }
  for (const [key, { primary, equivalents }] of evidenceGroups) {
    diagnose(primary.raw, chosen.has(key) ? 'kept-' + primary.match.reason : 'result-limit', primary.match.topics, primary.citation);
    for (const item of equivalents) diagnose(item.raw, chosen.has(key) ? 'kept-equivalent' : 'result-limit', item.match.topics, item.citation);
  }
  const selected = diversify ? [...chosen].map(key => evidenceGroups.get(key)!)
    : [...evidenceGroups].filter(([key]) => chosen.has(key)).map(([, group]) => group);
  return selected.map(({ primary: { citation }, equivalents }, index) => {
    const citationId = `K${snapshotId.slice(0, 8)}-${index + 1}`;
    return { ...citation, citationId, equivalentSources: equivalents.map(({ citation: source }, i) => ({ ...source, citationId: `${citationId}-${i + 1}` })) };
  });
}
