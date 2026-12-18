import { randomUUID } from 'node:crypto';
import { appendDiagnostic, diagnosticCredentials, diagnosticErrorCode, diagnosticId, diagnosticText } from './diagnostics.ts';
import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import { normalizeCitation, modelResult, publicSnapshot, citationKnowledgeBaseId, citationRawText } from './normalize.ts';
import { Store, requireImageId, requireSnapshotId } from './store.ts';
import { listPlatformKnowledgeBases, detailPlatform, fetchPlatformImage, PlatformError } from './platform.ts';
import { mockChunks, mockImage } from './mock.ts';
import { SearchGate } from './gate.ts';
import { SharedTasks } from './shared-tasks.ts';
import { RETRIEVAL_DEFAULTS } from './config.ts';
import { diagnosticDocumentName, retrieveLibraries, sectionName, selectEvidence } from './retrieval.ts';
import type { CandidateDecision, CandidateReport, LibrarySearchTrace } from './retrieval.ts';
import { summarizeKnowledgeBases } from './catalog-summary.ts';
import { checkEvidence, evidenceScore, standaloneCalculation } from './evidence.ts';
import type { EvidenceDecision, EvidenceText } from './evidence.ts';
import { evidenceFingerprint, reviewCandidates } from './semantic.ts';
import type { SemanticModel, SemanticOutcome } from './semantic.ts';
import type { Citation, Coverage, Fetcher, ImageData, JsonRecord, KnowledgeBase, Mode, ServiceConfig, Snapshot } from './contracts.ts';

const allSources = (snapshot: Snapshot) => snapshot.citations.flatMap(c => [c, ...(c.equivalentSources || [])]);

interface RetrievalTrace {
  passes: { phase: string; attempted: number; completed: number; ms: number }[];
  libraries: LibrarySearchTrace[];
  candidates: CandidateDecision[];
  omittedLibraries: number;
  omittedCandidates: number;
  omittedExcerpts: number;
  semantic?: SemanticOutcome;
  threshold?: number;
  platformThreshold?: number;
  authorizedLibraries?: number;
  topics?: unknown;
  projection: { libraryId?: string; chunkId?: string; citationId: string; reason: string; truncated: boolean }[];
}

interface SearchOrigin {
  sessionId?: string;
  messageId?: string;
}

export interface KnowledgeResult {
  model: ReturnType<typeof modelResult>;
  view: {
    schema: 'tbea-view/v1';
    snapshotId: string;
    count: number;
    candidateCount?: number;
    query: string;
    mode: Mode;
    coverage?: Coverage;
    referenceOnlyCount?: number;
    evidenceStatus?: ReturnType<typeof modelResult>['evidenceStatus'];
    clarification?: string;
  };
}

export const TOOLS = [
  { name: 'search_knowledge', description: '答案需要公司标准、内部流程、设计资料或其他公司文档时先检索；纯数学、用户已给出原文的翻译等通用问题直接回答。query 写清产品、地区、版本等已知条件，追问须带上此前已明确的对象，不明确时向用户澄清。默认覆盖本项目当前允许检索的全部知识库。只根据能直接支持结论的切片作答，标明缺少依据或检索范围不完整的部分。', inputSchema: { type: 'object', properties: { resumeSnapshotId: { type: 'string', description: '检索超时或覆盖受限时，传入上轮 snapshotId 和相同原问题继续查库' }, query: { type: 'string', description: '检索问题，最多1024字符' }, knowledge_base_ids: { type: 'array', items: { type: 'string' }, description: '仅在用户明确要求限定范围且已知库 ID 时填写，省略则检索完整可用范围' }, top: { type: 'integer', minimum: 1, maximum: 20, description: '请求的证据数量上限，仍受每库候选和服务端证据上限约束' } }, required: ['query'], additionalProperties: false } },
  { name: 'get_chunk_detail', description: '查看此前检索结果的完整切片文字。仅接受 search_knowledge 返回的 snapshotId 和 citationId；适用于证据被截断或需要核对上下文。', inputSchema: { type: 'object', properties: { snapshotId: { type: 'string' }, citationId: { type: 'string' } }, required: ['snapshotId', 'citationId'], additionalProperties: false } },
] satisfies Tool[];

export function toolDescription(tool: Pick<Tool, 'name' | 'description'> & { description: string }, config: ServiceConfig) {
  if (tool.name !== 'search_knowledge' || (config.mode === 'live' && config.knowledgeDirectory?.mode === 'auto')) return tool.description;
  const names = config.knowledgeBases.map(k => `${k.name} (${k.id})`).join('；');
  return names ? `${tool.description} 可用知识库：${names}` : tool.description;
}

export class KnowledgeService {
  readonly config: ServiceConfig;
  private readonly active = new Map<string,{id:string; message:string}>();
  progress(session:string) { return this.active.get(session)?.message; }
  private readonly fetcher?: Fetcher;
  private readonly store: Store;
  private readonly imageTasks = new SharedTasks<ImageData>();
  private readonly detailTasks = new SharedTasks<KnowledgeResult>();
  private readonly directoryTasks = new SharedTasks<KnowledgeBase[]>();
  private readonly snapshotUpdates = new Map<string, Promise<KnowledgeResult>>();
  private readonly searchGate = new SearchGate();
  private directory?: { entries: KnowledgeBase[]; expiresAt: number };

  constructor(config: ServiceConfig, { fetcher }: { fetcher?: Fetcher } = {}) {
    this.config = config;
    this.fetcher = fetcher;
    this.store = new Store(config);
  }
  async init() { await this.store.init(); }

  /** 缓存完整目录。到期后刷新失败时不再用旧目录授权历史来源。 */
  async catalog(signal?: AbortSignal): Promise<KnowledgeBase[]> {
    signal?.throwIfAborted();
    if (this.config.mode !== 'live' || this.config.knowledgeDirectory?.mode !== 'auto') return this.config.knowledgeBases;
    if (this.directory && this.directory.expiresAt > Date.now()) return this.directory.entries;
    return this.directoryTasks.run('project', signal, async sharedSignal => {
      const entries = await listPlatformKnowledgeBases(this.config, sharedSignal, this.fetcher);
      sharedSignal.throwIfAborted();
      this.directory = { entries, expiresAt: Date.now() + this.config.knowledgeDirectory.refreshSeconds * 1000 };
      return entries;
    });
  }

  async catalogSummary(signal?: AbortSignal) {
    const catalog = await this.catalog(signal);
    // 正式自动模式由搜索与摘要共享同一份完整目录及有效期。
    const expiresAt = this.config.mode === 'live' && this.config.knowledgeDirectory?.mode === 'auto'
      ? this.directory?.expiresAt ?? 0 : null;
    return { ...summarizeKnowledgeBases(catalog), expiresAt };
  }

  async search(args: JsonRecord, signal?: AbortSignal, manuallySelected = false, semanticModel?: SemanticModel, origin?: SearchOrigin): Promise<KnowledgeResult> {
    const id = randomUUID();
    const started = performance.now();
    const trace: RetrievalTrace | undefined = this.config.mode === 'live' && (this.config.retrieval?.diagnostics ?? RETRIEVAL_DEFAULTS.diagnostics)
      ? { passes: [], libraries: [], candidates: [], omittedLibraries: 0, omittedCandidates: 0, omittedExcerpts: 0, projection: [] }
      : undefined;
    const session = manuallySelected && origin?.sessionId;
    const progress = (message:string) => {
      if (session && this.active.get(session)?.id === id) this.active.set(session,{id,message});
    };
    if (session) this.active.set(session,{id,message:'正在准备查询…'});
    let result: KnowledgeResult | undefined;
    let errorCode: string | undefined;
    try {
      result = await this.performSearch(id, args, signal, manuallySelected, semanticModel, trace, progress);
      return result;
    } catch (error) {
      errorCode = diagnosticErrorCode(error);
      throw error;
    } finally {
      if (session && this.active.get(session)?.id === id) this.active.delete(session);
      if (trace) await appendDiagnostic(this.config, {
        event: 'tbea-retrieval', searchId: id, sessionId: diagnosticId(origin?.sessionId), messageId: diagnosticId(origin?.messageId),
        trigger: manuallySelected ? 'manual' : origin?.sessionId ? 'model' : 'mcp', ...trace,
        ...(result && {
          status: result.model.clarification ? 'clarification' : result.model.evidenceStatus ?? 'completed',
          coverage: result.view.coverage, candidatesCollected: result.model.totalCount, selected: result.view.count, sent: result.model.hitCount,
        }),
        errorCode, ms: Math.round(performance.now() - started),
      });
    }
  }

  private async performSearch(id: string, args: JsonRecord, signal: AbortSignal | undefined, manuallySelected: boolean,
    semanticModel: SemanticModel | undefined, trace: RetrievalTrace | undefined, progress: (message:string)=>void): Promise<KnowledgeResult> {
    const query = typeof args.query === 'string' ? args.query.trim() : '';
    if (!query || query.length > this.config.limits.maxQueryCharacters) throw new PlatformError('INVALID_QUERY', `问题不能为空，且不能超过${this.config.limits.maxQueryCharacters}字符`);
    const top = args.top ?? this.config.limits.top;
    if (typeof top !== 'number' || !Number.isInteger(top) || top < 1 || top > 20) throw new PlatformError('INVALID_TOP', 'top 必须是1～20的整数');
    if (!manuallySelected && standaloneCalculation(query)) {
      // 模型误调用工具时，明显的独立算术题无需向公司平台发送请求。
      const snapshot: Snapshot = { schema: 'tbea-snapshot/v1', id, mode: this.config.mode, query, createdAt: new Date().toISOString(), totalCount: 0, retrievalSkipped: true, citations: [] };
      await this.store.save(snapshot, signal);
      signal?.throwIfAborted();
      return this.result(snapshot);
    }
    const began = performance.now();
    const report: NonNullable<NonNullable<Snapshot['retrievalState']>['report']> = { requests: [], stages: [], reasons: [], ms: 0, added: 0 };
    const settings = { ...RETRIEVAL_DEFAULTS, ...this.config.retrieval };
    const deadline = AbortSignal.timeout(settings.roundTimeoutMs);
    const roundSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
    const live = this.config.mode === 'live';
    const evidence = live ? checkEvidence(query, settings.synonyms) : undefined;
    if (trace) {
      trace.topics = evidence?.diagnosticTopics;
      trace.threshold = this.evidenceThreshold();
      trace.platformThreshold = this.config.platform.rankScoreThreshold ?? 0.4;
    }
    let catalog: KnowledgeBase[];
    try { catalog = await this.catalog(roundSignal); }
    catch (error) {
      signal?.throwIfAborted();
      if (deadline.aborted) throw new PlatformError('SEARCH_TIMEOUT', '读取知识库目录时超过本轮检索时限');
      throw error;
    }
    report.stages.push({phase:'catalog',ms: Math.round(performance.now()-began)});
    const allowed = new Set(catalog.map(k => k.id));
    if (trace) trace.authorizedLibraries = allowed.size;
    const selected: unknown = args.knowledge_base_ids;
    let ids = allowed;
    if (selected != null) {
      if (!Array.isArray(selected) || !selected.every((item: unknown): item is string => typeof item === 'string' && allowed.has(item))) {
        throw new PlatformError('KNOWLEDGE_BASE_DENIED', '请求中包含未授权的知识库');
      }
      if (selected.length) ids = new Set(selected);
    }
    if (!ids.size) throw new PlatformError('EMPTY_KNOWLEDGE_DIRECTORY', '当前项目没有可查询的知识库，请检查项目和授权');
    const previous = args.resumeSnapshotId === undefined ? undefined : await this.store.load(requireSnapshotId(args.resumeSnapshotId));
    if (previous) {
      if (!previous.retrievalState || previous.query !== query || previous.mode !== this.config.mode)
        throw new PlatformError('INVALID_QUERY', '继续检索须使用原问题和可续查快照');
      ids = new Set(previous.retrievalState.ids.filter(key => ids.has(key)));
      if (!ids.size) throw new PlatformError('KNOWLEDGE_BASE_DENIED', '原范围不再可用');
    }
    const exploratory = evidence?.exploratory === true;
    const limit = exploratory ? Math.max(this.config.limits.maxEvidenceChunks, settings.expandedEvidenceChunks)
      : Math.min(top, this.config.limits.maxEvidenceChunks ?? 5);
    const threshold = live ? this.evidenceThreshold() : 0;
    progress('正在查找公司资料…');
    async function timedReview(...args: Parameters<typeof reviewCandidates>) {
      progress('正在核对相关内容…');
      const start = performance.now();
      try { return await reviewCandidates(...args); }
      finally { report.stages.push({phase:'semantic',ms:Math.round(performance.now()-start)}); }
    }
    let review: Awaited<ReturnType<typeof reviewCandidates>>;
    let semanticClarification = false;
    let semanticDeadline: AbortSignal | undefined;
    if (trace) trace.semantic = semanticModel ? 'local' : 'unavailable';
    const item = (citation: Citation) => ({ text: citation.modelText, documentName: citation.documentName,
      documentVersion: citation.documentVersion, effectiveDate: citation.effectiveDate });
    const noEvidence: EvidenceDecision = { topics: [], directTopics: [], quality: 0, reason: 'semantic-unrelated' };
    function evaluate(candidate: EvidenceText): EvidenceDecision {
      const local = evidence!.evaluate(candidate);
      if (semanticClarification) return noEvidence;
      if (!review) return local;
      const fingerprint = evidenceFingerprint(candidate);
      const decision = review.decisions.get(fingerprint);
      if (decision?.kind === 'unrelated') {
        return (local.directTopics.length && evidence!.confident(candidate)) || evidence!.retainsRelated(local) ? local : noEvidence;
      }
      const scopes = evidence!.semanticTopics(candidate);
      const topics = decision?.kind === 'direct' ? decision.topics.filter(topic => scopes.includes(topic)) : [];
      return topics.length
        ? { topics, directTopics: topics, quality: 2, reason: 'semantic-direct' }
        : local;
    }
    const select = (chunks: readonly JsonRecord[], report?: CandidateReport) =>
      selectEvidence(chunks, catalog, ids, id, limit, threshold, evidence && evaluate, report, exploratory);
    const ranked = evidence ? catalog.filter(library => ids.has(library.id) && evidence.libraryPriority(library)).map(library => library.id) : [];
    const shortlist = (chunks: readonly JsonRecord[]) => chunks.filter(raw => ids.has(citationKnowledgeBaseId(raw)) && evidenceScore(raw.rank_score) >= threshold)
      .sort((a, b) => evidenceScore(b.rank_score) - evidenceScore(a.rank_score)).slice(0, 8)
      .map(raw => normalizeCitation(raw, 0, id, catalog));
    const result = this.config.mode === 'mock'
      ? { chunks: query.includes('无结果') ? [] : mockChunks([...ids]), coverage: undefined }
      : await retrieveLibraries({
        config: this.config, gate: this.searchGate, settings, query, ids, previous: previous?.retrievalState, roundSignal, signal, fetcher: this.fetcher, exploratory,
        priorityIds: ranked,
        supplement: evidence?.supplement && evidence.supplement.length <= this.config.limits.maxQueryCharacters ? evidence.supplement : undefined,
        enough: evidence && (chunks => evidence.summarize(select(chunks).map(c => ({ ...c, text: c.modelText }))).status === 'matched'),
        needsMore: evidence && (chunks => {
          // 单条回答不能代表已覆盖高分候选，尤其是规则或语义复核存在分歧时。
          const best = [...chunks].sort((a, b) => evidenceScore(b.rank_score) - evidenceScore(a.rank_score)).slice(0, 3);
          return best.length > 1 && select(best).length <= 1;
        }),
        focusedQueries: exploratory && evidence ? (chunks, widen) => {
          const selected = select(chunks);
          const focus = evidence.focusedTerms(selected.map(c => evaluate(item(c))));
          const documents = new Set(selected.map(c => c.documentGroupId ?? `${c.knowledgeBaseId}:${c.documentId || c.documentName}`));
          if (widen || documents.size === 1) {
            for (const citation of selected) {
              const section = sectionName(citation.source);
              if (section && !query.includes(section)) focus.push(section);
            }
          }
          return [...new Set(focus.filter(Boolean))].map(term => `${query} ${term}`);
        } : undefined,
        semanticSupplement: evidence && semanticModel && settings.semanticReview !== false ? async chunks => {
          const original = select(chunks).map(item);
          if (evidence.summarize(original.filter(evidence.confident)).status === 'matched') return undefined;
          semanticDeadline = AbortSignal.any([roundSignal, AbortSignal.timeout(10000)]);
          review = await timedReview(semanticModel, query, shortlist(chunks), evidence.semanticQueryTopics, semanticDeadline);
          if (!review) { if (trace) trace.semantic = 'fallback'; return undefined; }
          const revised = evidence.summarizeDecisions(select(chunks).map(c => evaluate(item(c))));
          if (review.needsClarification && revised.status === 'none' && !evidence.diagnosticTopics.some(topic => topic.region || topic.standard)) {
            semanticClarification = true;
            if (trace) trace.semantic = 'clarification';
            return undefined;
          }
          if (trace) trace.semantic = 'reviewed';
          const rewrite = review.rewrite;
          if (review.needsClarification || (revised.status === 'matched' && select(chunks).length > 1) || !rewrite || query.includes(rewrite)
              || /[<>{}\[\]\r\n]|https?:\/\//iu.test(rewrite) || query.length + rewrite.length + 1 > this.config.limits.maxQueryCharacters) return undefined;
          if (trace) trace.semantic = 'reformulated';
          return query + ' ' + rewrite;
        } : undefined,
        verifySupplement: evidence && semanticModel ? async chunks => {
          if (!review || !semanticDeadline || semanticDeadline.aborted) return;
          const novel = shortlist(chunks).filter(c => !review!.checked.has(evidenceFingerprint(item(c))));
          if (!novel.length) return;
          const next = await timedReview(semanticModel, query, novel, evidence.semanticQueryTopics, semanticDeadline);
          if (!next) return;
          for (const [fingerprint, decision] of next.decisions) review.decisions.set(fingerprint, decision);
        } : undefined,
        progress, record: request => report.requests.push(request),
        passFinished: pass => { trace?.passes.push(pass); report.stages.push({phase:pass.phase,ms:pass.ms}); },
        libraryFinished: trace && (batch => {
          if (trace.libraries.length < 200) trace.libraries.push(batch);
          else trace.omittedLibraries++;
        }),
      });
    signal?.throwIfAborted();
    const credentials = trace ? diagnosticCredentials(this.config) : [];
    let excerpts = 0;
    let sourceLimited = false;
    progress('正在整理参考资料…');
    const reasons = new Map<JsonRecord,string>();
    const citations = select(result.chunks, (candidate, raw, normalized) => {
      reasons.set(raw, candidate.reason);
      if (candidate.reason === 'result-limit') sourceLimited = true;
      if (!trace) return;
      if (trace.candidates.length >= 2000) { trace.omittedCandidates++; return; }
      trace.candidates.push(candidate);
      if (!ids.has(citationKnowledgeBaseId(raw))) return;
      candidate.documentName = diagnosticDocumentName(raw, credentials);
      if (settings.diagnosticExcerpts === false) return;
      const source = normalized?.modelText ?? citationRawText(raw);
      if (!source) return;
      if (excerpts >= 100) { trace.omittedExcerpts++; return; }
      excerpts++;
      // 可以展示表头和单元格。阈值前淘汰的切片用有界输入生成独立的诊断片段。
      let text = source;
      if (!normalized) {
        try { text = normalizeCitation({ content: source.slice(0, 8192) }, 0, id).modelText; }
        catch { return; }
      }
      const excerpt = diagnosticText(text, 1600, credentials);
      if (excerpt) {
        candidate.excerpt = excerpt;
        candidate.excerptTruncated = text.length > 1600 || (!normalized && source.length > 8192);
      }
    });
    if (review) for (const citation of citations.flatMap(c => [c, ...(c.equivalentSources ?? [])])) {
      const input = item(citation);
      const decision = evaluate(input);
      const fingerprint = evidenceFingerprint(input);
      const reviewed = review.decisions.get(fingerprint);
      if (decision.reason === 'semantic-direct' && reviewed?.kind === 'direct') {
        citation.semanticEvidence = { fingerprint, topics: decision.directTopics, quote: reviewed.quote };
      }
    }
    const coverage = result.coverage;
    if (coverage && exploratory && sourceLimited) coverage.limits = [...(coverage.limits ?? []), 'source-cap'];
    const snapshot: Snapshot = { schema: 'tbea-snapshot/v1', id, mode: this.config.mode, query, createdAt: new Date().toISOString(), totalCount: result.chunks.length,
      coverage, citations, ...("retrievalState" in result ? { retrievalState: result.retrievalState } : {}), ...(exploratory ? { exploratory, ...(args.top === undefined ? {} : { modelEvidenceLimit: top }) } : {}),
      ...(semanticClarification ? { semanticClarification } : {}) };
    signal?.throwIfAborted();
    const output = this.result(snapshot, undefined, (citation, reason, truncated) => {
      reasons.set(citation.source, reason);
      trace?.projection.push({ libraryId: diagnosticId(citation.knowledgeBaseId), chunkId: diagnosticId(citation.chunkId),
        citationId: citation.citationId, reason, truncated });
    });
    if (snapshot.retrievalState) {
      report.reasons = result.chunks.map(raw => reasons.get(raw) ?? 'unknown');
      report.parent = previous?.id;
      report.added = report.requests.reduce((sum, row) => sum + row.added, 0);
      report.ms = Math.round(performance.now() - began);
      snapshot.retrievalState.report = report;
    }
    await this.store.save(snapshot, signal);
    signal?.throwIfAborted();
    return output;
  }
  private evidenceThreshold() {
    return this.config.retrieval?.evidenceScoreThreshold ?? 0;
  }
  private result(snapshot: Snapshot, citations?: readonly Citation[], report?: Parameters<typeof modelResult>[5]): KnowledgeResult {
    const model = modelResult(snapshot, this.config.limits.maxTextCharacters, citations, this.evidenceThreshold(), this.config.retrieval?.synonyms, report);
    return { model, view: {
      schema: 'tbea-view/v1', snapshotId: snapshot.id, count: snapshot.citations.length, query: snapshot.query, mode: snapshot.mode,
      candidateCount: typeof snapshot.totalCount === 'number' ? snapshot.totalCount : undefined,
      coverage: snapshot.coverage, evidenceStatus: model.evidenceStatus, referenceOnlyCount: model.referenceOnlyCount,
      ...(model.clarification ? { clarification: model.clarification } : {}),
    } };
  }
  async review(id: unknown, options: JsonRecord, signal?: AbortSignal) {
    const snapshot = await this.store.load(requireSnapshotId(id));
    const state = snapshot.retrievalState;
    if (!state) throw new PlatformError('NO_HISTORY', '这轮没有保存候选资料，请重新提问。');
    const catalog = await this.catalog(signal);
    const names = new Map(catalog.map(k => [k.id, k.name]));
    if (state.ids.some(key => !names.has(key))) throw new PlatformError('KNOWLEDGE_BASE_DENIED', '知识库权限已变化，请重新查询。');
    if (options.index !== undefined) {
      const index = Number(options.index);
      const raw = Number.isSafeInteger(index) && index >= 0 ? state.chunks[index] : undefined;
      if (!raw || !state.ids.includes(citationKnowledgeBaseId(raw))) throw new PlatformError('CITATION_NOT_FOUND','没有找到这条资料');
      const citation = normalizeCitation(raw,index,snapshot.id,catalog);
      const visible = publicSnapshot({...snapshot,citations:[citation]}).citations[0];
      return {citation:{...visible,citationId:'候选 '+(index+1)}};
    }
    const report = state.report;
    const credentials = diagnosticCredentials(this.config);
    const clean = (value: string) => diagnosticText(value, 32000, credentials);
    const search = String(options.search ?? '').trim().toLowerCase();
    const size = [10,20,50].includes(Number(options.size)) ? Number(options.size) : 10;
    const page = Math.max(0, Math.floor(Number(options.page) || 0));
    const rows = state.chunks.flatMap((raw, index) => {
      const library = citationKnowledgeBaseId(raw);
      if (!names.has(library) || !state.ids.includes(library)) return [];
      const reason = report?.reasons[index] ?? 'unknown';
      const group = ['sent','sent-related'].includes(reason) ? 'sent'
        : ['kept-equivalent','result-limit','context-budget','model-result-limit'].includes(reason) ? 'extra' : 'other';
      return [{ library, index, reason, group, score: evidenceScore(raw.rank_score), name: diagnosticDocumentName(raw, credentials) }];
    });
    const fresh = new Set(state.fresh);
    const filtered = rows.filter(row => (!options.fresh || fresh.has(row.index)) && (!options.library || row.library === options.library)
      && (!options.group || row.group === options.group) && (!options.reason || row.reason === options.reason)
      && (!search || (row.name + ' ' + clean(citationRawText(state.chunks[row.index]))).toLowerCase().includes(search)));
    if (options.sort === 'score') filtered.sort((a,b) => b.score - a.score);
    const requests = report?.requests.filter(r => names.has(r.libraryId)).map(({query, ...r}) => r);
    const canExpand = Object.values(state.depths).some(depth => depth < Math.max(this.config.retrieval?.perLibraryTop ?? 10, this.config.retrieval?.expandedPerLibraryTop ?? 99));
    const canContinue = !(report?.parent && report.added === 0 && !snapshot.coverage?.limits?.includes('deadline')) && state.chunks.length < (this.config.retrieval?.maxCandidateChunks ?? 300) &&
      (canExpand || snapshot.coverage?.limits?.includes('deadline') || (snapshot.coverage && snapshot.coverage.completed < snapshot.coverage.requested));
    return { canContinue:!!canContinue, query:clean(snapshot.query), ms:report?.ms, stages:report?.stages, requests,
      added:report?.added, parent:report?.parent, total:rows.length, matched:filtered.length,
      libraries:state.ids.map(key => ({key,name:names.get(key)})), reasons:[...new Set(rows.map(r => r.reason))],
      sent:rows.filter(r => r.group === 'sent').length, extra:rows.filter(r => r.group === 'extra').length,
      items:filtered.slice(page*size,(page+1)*size).map(row => {
        const c = normalizeCitation(state.chunks[row.index], row.index, snapshot.id, catalog);
        return {...row, fresh:fresh.has(row.index), text:clean(c.modelText).slice(0,180), images:c.images.length,tables:c.tables.length,
          formula:/\$[^$]+\$|\\[[(]/.test(c.modelText), truncated:c.modelText.length>180, libraryName:names.get(row.library)};
      }) };
  }
  async snapshot(id: unknown, signal?: AbortSignal) {
    const snapshot = await this.store.load(id);
    if (snapshot.citations.length) {
      const allowed = new Set((await this.catalog(signal)).map(k => k.id));
      if (snapshot.citations.some(c => !allowed.has(c.knowledgeBaseId))) throw new PlatformError('KNOWLEDGE_BASE_DENIED', '历史来源包含当前未授权的知识库');
      return publicSnapshot(snapshot, allowed);
    }
    return publicSnapshot(snapshot);
  }
  async detail(snapshotId: unknown, citationId: unknown, signal?: AbortSignal): Promise<KnowledgeResult> {
    const id = requireSnapshotId(snapshotId);
    if (typeof citationId !== 'string') throw new PlatformError('CITATION_NOT_FOUND', '未找到该引用');
    const key = `${id}:${citationId}`;
    return this.detailTasks.run(key, signal, async sharedSignal => {
      // 同一快照的不同切片依次更新，防止并发刷新时后写覆盖先写的修改。
      const previous = this.snapshotUpdates.get(id) || Promise.resolve();
      const task = previous.catch(() => {}).then(async () => {
        sharedSignal.throwIfAborted();
        const snapshot = await this.store.load(id);
        const old = allSources(snapshot).find(c => c.citationId === citationId);
        if (!old) throw new PlatformError('CITATION_NOT_FOUND', '未找到该引用');
        const catalog = await this.catalog(sharedSignal);
        if (!catalog.some(k => k.id === old.knowledgeBaseId)) throw new PlatformError('KNOWLEDGE_BASE_DENIED', '该知识库已从授权范围移除');
        if (this.config.mode === 'live') {
          const raw = await detailPlatform(this.config, old, sharedSignal, this.fetcher);
          if ((citationKnowledgeBaseId(raw) || old.knowledgeBaseId) !== old.knowledgeBaseId || (raw.id || raw.chunk_id || raw.chunkId || old.chunkId) !== old.chunkId) throw new PlatformError('DETAIL_MISMATCH', '切片详情与请求不匹配');
          const fresh = normalizeCitation({ ...old.source, ...raw, knowledgebase_id: old.knowledgeBaseId, chunk_id: old.chunkId }, 0, snapshot.id, catalog);
          // 更新被点开的来源，保留它的引用号及组内其他来源。
          Object.assign(old, fresh, { citationId });
          sharedSignal.throwIfAborted();
          await this.store.save(snapshot, sharedSignal);
        }
        return this.result(snapshot, [old]);
      });
      this.snapshotUpdates.set(id, task);
      try { return await task; } finally { if (this.snapshotUpdates.get(id) === task) this.snapshotUpdates.delete(id); }
    });
  }
  async image(snapshotId: unknown, requestedImageId: unknown, signal?: AbortSignal, candidate?: string | null): Promise<ImageData> {
    const imageId = requireImageId(requestedImageId);
    const snapshot = await this.store.load(snapshotId);
    const allowed = new Set((await this.catalog(signal)).map(k => k.id));
    const index = Number(candidate);
    const raw = candidate != null && Number.isSafeInteger(index) ? snapshot.retrievalState?.chunks[index] : undefined;
    const sources = candidate == null ? allSources(snapshot) :
      raw && snapshot.retrievalState?.ids.includes(citationKnowledgeBaseId(raw)) ? [normalizeCitation(raw,index,snapshot.id)] : [];
    const citation = sources.find(c => allowed.has(c.knowledgeBaseId) && c.images.some(i => i.id === imageId));
    if (!citation) throw new PlatformError('IMAGE_NOT_FOUND', '未找到允许访问的关联图片');
    const cached = await this.store.image(imageId);
    if (cached) return cached;
    return this.imageTasks.run(imageId,signal,async sharedSignal=>{
      let image;
      if (this.config.mode === 'mock') image = mockImage();
      else {
        const source = citation.images.find(i => i.id === imageId)?.url;
        if (!source) throw new PlatformError('IMAGE_NOT_FOUND', '未找到允许访问的关联图片');
        try { image = await fetchPlatformImage(this.config, source, sharedSignal, this.fetcher); }
        catch (error) {
          if (!(error instanceof PlatformError) || error.status === undefined || ![400, 401, 403].includes(error.status)) throw error;
          // 签名链接可能过期：重新查询只读切片详情，不重放任何业务工作流。
          if (candidate != null) {
            const fresh = await detailPlatform(this.config,citation,sharedSignal,this.fetcher);
            const next = normalizeCitation(fresh,index,snapshot.id).images.find(i=>i.id===imageId);
            if (!next || citationKnowledgeBaseId(fresh)!==citation.knowledgeBaseId) throw new PlatformError('IMAGE_EXPIRED','图片链接已过期');
            return fetchPlatformImage(this.config,next.url,sharedSignal,this.fetcher);
          }
          await this.detail(snapshotId, citation.citationId, sharedSignal);
          const refreshed = await this.store.load(snapshotId);
          const next = allSources(refreshed).find(c => c.citationId === citation.citationId)?.images.find(i => i.id === imageId);
          if (!next) throw new PlatformError('IMAGE_EXPIRED', '图片已更新，请刷新参考来源');
          image = await fetchPlatformImage(this.config, next.url, sharedSignal, this.fetcher);
        }
      }
      await this.store.saveImage(imageId, image); return image;
    });
  }
  async call(name: string, args: JsonRecord, signal?: AbortSignal, manuallySelected = false, semanticModel?: SemanticModel, origin?: SearchOrigin): Promise<KnowledgeResult> {
    if (name === 'search_knowledge') return this.search(args, signal, manuallySelected, semanticModel, origin);
    if (name === 'get_chunk_detail') return this.detail(args.snapshotId, args.citationId, signal);
    throw new PlatformError('UNKNOWN_TOOL', '未知工具');
  }
}
