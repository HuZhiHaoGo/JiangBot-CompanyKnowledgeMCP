import { createHash } from 'node:crypto';
import { parseFragment } from 'parse5';
import type { DefaultTreeAdapterTypes } from 'parse5';
import type { Nodes } from 'mdast';
import { fromMarkdown } from 'mdast-util-from-markdown';
import { gfm } from 'micromark-extension-gfm';
import { gfmFromMarkdown } from 'mdast-util-gfm';
import { isRecord } from './contracts.ts';
import type { Citation, CitationImage, CitationImagePlacement, EvidenceSynonym, JsonRecord, KnowledgeBase, PublicCitation, PublicSnapshot, Snapshot, TableCell } from './contracts.ts';
import { checkEvidence, evidenceScore, requirementText } from './evidence.ts';
import type { EvidenceDecision } from './evidence.ts';
import { verifiedSemanticDecision } from './semantic.ts';

type HtmlNode = DefaultTreeAdapterTypes.Node;
type Table = Citation['tables'][number];
type SourceImage = Omit<CitationImage, 'id'> & { offset?: number };
const str = (...items: unknown[]) => items.find((item): item is string => typeof item === 'string' && Boolean(item.trim())) || '';
export const citationKnowledgeBaseId = (raw: unknown) => isRecord(raw) ? str(raw.knowledgebase_id, raw.knowledgeBaseId, raw.dataset_id) : '';
export const citationRawText = (raw: JsonRecord) => str(raw.content, raw.text, raw.chunk_content, raw.page_content);
export const citationDocumentName = (raw: JsonRecord) => str(raw.document_name, raw.title, isRecord(raw.meta) && raw.meta.title);
const children = (node: HtmlNode) => 'childNodes' in node ? node.childNodes : [];
const attr = (node: HtmlNode, name: string) => 'attrs' in node ? node.attrs.find(a => a.name === name)?.value || '' : '';
const tag = (node: HtmlNode) => 'tagName' in node ? node.tagName : '';
const parent = (node: HtmlNode) => 'parentNode' in node ? node.parentNode : null;
const text = (node: HtmlNode): string => 'value' in node ? node.value : tag(node) === 'br' ? '\n' : ['script', 'style', 'iframe'].includes(tag(node)) ? '' : children(node).map(text).join('');
function visit(node: HtmlNode, callback: (node: HtmlNode) => void) {
  callback(node);
  for (const child of children(node)) visit(child, callback);
}

function unescapeLineBreaks(text: string) {
  // 公式中的 \nabla、\nu 等是 LaTeX 命令，其他文字仍按平台的换行转义处理。
  return text.replace(/(\$\$[\s\S]*?\$\$|\$[^$]*\$|\\\([\s\S]*?\\\)|\\\[[\s\S]*?\\\])|\\r\\n|\\n/g,
    (_, formula: string | undefined) => formula ? formula.replace(/\\r\\n|\\n(?![a-zA-Z])/g, '\n') : '\n');
}

/** 保留工程表达式的星号和转义竖线，不用 Markdown 富文本解释表格单元格。 */
function splitRow(line: string) {
  const cells = []; let cell = ''; let escaped = false;
  const cellText = (value: string) => unescapeLineBreaks(value.trim()).replace(/<br\s*\/?\s*>/gi, '\n');
  for (const c of line.trim().replace(/^\|/, '').replace(/\|$/, '')) {
    if (escaped) { cell += c === '|' ? '|' : `\\${c}`; escaped = false; }
    else if (c === '\\') escaped = true;
    else if (c === '|') { cells.push(cellText(cell)); cell = ''; }
    else cell += c;
  }
  cells.push(cellText(cell + (escaped ? '\\' : '')));
  return cells;
}

function htmlParts(html: string, tables: Table[]) {
  const root = parseFragment(html);
  const images = new Map<HtmlNode, SourceImage>();
  const removed = new Set<HtmlNode>();
  visit(root, node => {
    if (tag(node) === 'img') {
      let figure = parent(node);
      while (figure && tag(figure) !== 'figure') figure = parent(figure);
      const caption = figure ? children(figure).find(x => tag(x) === 'figcaption') : null;
      const url = attr(node, 'src');
      if (url) images.set(node, { url, caption: caption ? text(caption).trim() : attr(node, 'alt') || attr(node, 'title') });
      removed.add(node);
    }
    if (tag(node) === 'figcaption') removed.add(node);
    if (['script', 'style', 'iframe'].includes(tag(node))) removed.add(node);
    if (tag(node) !== 'table') return;
    const rows: TableCell[][] = [];
    visit(node, tr => {
      if (tag(tr) !== 'tr') return;
      const row: TableCell[] = [];
      for (const td of children(tr).filter(x => ['td', 'th'].includes(tag(x)))) {
        row.push({ text: text(td).trim(), colSpan: Math.min(50, Math.max(1, Number(attr(td, 'colspan')) || 1)), rowSpan: Math.min(50, Math.max(1, Number(attr(td, 'rowspan')) || 1)), header: tag(td) === 'th' });
      }
      if (row.length) rows.push(row);
    });
    if (rows.length) tables.push({ rows });
    removed.add(node);
  });
  let readable = '';
  function append(node: HtmlNode) {
    const image = images.get(node);
    if (image) image.offset = readable.length;
    if (removed.has(node)) return;
    if ('value' in node) readable += node.value;
    for (const child of children(node)) append(child);
    if (['p', 'div', 'br', 'li', 'figcaption'].includes(tag(node))) readable += '\n';
  }
  append(root);
  return { text: readable, images: [...images.values()] };
}

function citationParts(raw: JsonRecord) {
  let content = citationRawText(raw);
  // 部分平台样例把换行二次转义，仅当没有实际换行时解除一层，避免破坏表格转义。
  if (!content.includes('\n')) content = unescapeLineBreaks(content);
  const images: SourceImage[] = [];
  const tables: Table[] = [];
  const replacements: { start: number; end: number; text: string; images?: SourceImage[] }[] = [];
  const ast = fromMarkdown(content, { extensions: [gfm()], mdastExtensions: [gfmFromMarkdown()] });
  function walk(node: Nodes) {
    const start = node.position?.start.offset;
    const end = node.position?.end.offset;
    if (node.type === 'table' && start !== undefined && end !== undefined) {
      const source = content.slice(start, end);
      const lines = source.split(/\r?\n/);
      tables.push({ rows: [lines[0], ...lines.slice(2)].map((line, i) => splitRow(line).map(value => ({ text: value, colSpan: 1, rowSpan: 1, header: i === 0 }))) });
      replacements.push({ start, end, text: '' }); return;
    }
    if (node.type === 'image' && start !== undefined && end !== undefined) {
      replacements.push({ start, end, text: '', images: [{ url: node.url, caption: node.alt || node.title || '', offset: 0 }] }); return;
    }
    if (node.type === 'html' && start !== undefined && end !== undefined) {
      replacements.push({ start, end, ...htmlParts(node.value, tables) }); return;
    }
    if ('children' in node) for (const child of node.children) walk(child);
  }
  walk(ast);
  let readable = '';
  let cursor = 0;
  for (const replacement of replacements) {
    readable += content.slice(cursor, replacement.start);
    for (const image of replacement.images ?? []) {
      if (image.offset !== undefined) image.offset += readable.length;
      images.push(image);
    }
    readable += replacement.text;
    cursor = replacement.end;
  }
  readable += content.slice(cursor);
  const trimmed = readable.trim();
  const leading = readable.length - readable.trimStart().length;
  for (const image of images) {
    if (image.offset !== undefined) image.offset = Math.max(0, Math.min(trimmed.length, image.offset - leading));
  }
  return { content: trimmed, images, tables };
}

function imageKey(url: string) {
  try { const parsed = new URL(url); return parsed.origin + parsed.pathname; } catch { return url; }
}

/** 同时解析 HTML 和 GFM；只输出纯文字/表格结构，浏览器从不执行切片原始 HTML。 */
export function normalizeCitation(raw: JsonRecord, index: number, snapshotId: string, catalog: readonly KnowledgeBase[] = []): Citation {
  const { content, images, tables } = citationParts(raw);
  const imageFields: unknown[] = [...(Array.isArray(raw.images) ? raw.images : []), ...(Array.isArray(raw.imageUrls) ? raw.imageUrls : [])];
  for (const item of imageFields) {
    if (typeof item === 'string') images.push({ url: item, caption: '' });
    else if (isRecord(item)) images.push({ url: str(item.url, item.preview_url, item.src), caption: str(item.caption, item.title) });
  }
  const uniqueImages = [...new Map(images.filter(x => x.url).map(x => [imageKey(x.url), x])).values()]
    .map(({ url, caption }) => ({ url, caption, id: createHash('sha256').update(url.split('?')[0]).digest('hex').slice(0, 24) }));
  const kb = citationKnowledgeBaseId(raw);
  const meta = isRecord(raw.meta) ? raw.meta : {};
  const pageNumbers = isRecord(raw.locations) ? raw.locations.page_num : undefined;
  const firstPage: unknown = Array.isArray(pageNumbers) || typeof pageNumbers === 'string' ? pageNumbers[0] : isRecord(pageNumbers) ? pageNumbers[0] : undefined;
  const page = firstPage ?? raw.page_num ?? raw.page ?? meta.page;
  const documentVersion = str(raw.document_version, raw.documentVersion, raw.version, meta.version, raw.revision, meta.revision) || undefined;
  const date = str(raw.effective_date, raw.effectiveDate, meta.effectiveDate, meta.effective_date);
  const effectiveDate = /^\d{4}-\d{2}-\d{2}(?:$|T)/.test(date) ? date.slice(0, 10) : undefined;
  // Only an explicit canonical source and edition establish identity across libraries.
  const originalId = str(raw.original_document_id, raw.originalDocumentId, meta.original_document_id, meta.originalDocumentId);
  const documentGroupId = originalId && documentVersion
    ? createHash('sha256').update(JSON.stringify([originalId, documentVersion, effectiveDate])).digest('hex')
    : undefined;
  const citationId = `K${snapshotId.slice(0, 8)}-${index + 1}`;
  const tableText = tables.map(t => t.rows.map(row => row.map(c => c.text).join(' | ')).join('\n')).join('\n\n');
  return { citationId, chunkId: str(raw.chunk_id, raw.chunkId, raw.id), knowledgeBaseId: kb, knowledgeBaseName: catalog.find(k => k.id === kb)?.name || kb,
    documentId: str(raw.document_id, raw.documentId), documentName: citationDocumentName(raw) || '知识库切片',
    documentGroupId, documentVersion, effectiveDate,
    page: Number.isFinite(Number(page)) && Number(page) > 0 ? Number(page) : undefined,
    score: raw.rank_score ?? raw.rerank_score ?? raw.score, content, tables, images: uniqueImages,
    modelText: [content, tableText].filter(Boolean).join('\n\n'), source: raw };
}

function citationImagePlacements(source: JsonRecord, citation: Pick<Citation, 'content' | 'images'>): CitationImagePlacement[] {
  if (!citation.images.length) return [];
  const parts = citationParts(source);
  if (parts.content !== citation.content) return [];
  const assetIds = new Map(citation.images.map(image => [imageKey(image.url), image.id]));
  return parts.images.flatMap(({ offset, url, caption }) => {
    const imageId = assetIds.get(imageKey(url));
    return offset !== undefined && imageId ? [{ offset, imageId, caption }] : [];
  });
}

export function publicSnapshot(snapshot: Snapshot, allowed?: ReadonlySet<string>): PublicSnapshot {
  const publicCitation = ({ source, modelText, semanticEvidence, equivalentSources, ...c }: Citation): PublicCitation => {
    const imagePlacements = citationImagePlacements(source, c);
    return { ...c, images: c.images.map(({ url, ...image }) => image), ...(imagePlacements.length ? { imagePlacements } : {}) };
  };
  const { retrievalState, ...visible } = snapshot;
  return { ...visible, citations: snapshot.citations.map(citation => ({
    ...publicCitation(citation),
    equivalentSources: (citation.equivalentSources || []).filter(c => !allowed || allowed.has(c.knowledgeBaseId)).map(publicCitation),
  })) };
}

function evidenceBudgets(citations: readonly Citation[], characters: number) {
  const lengths = citations.map((citation, index) => ({ index, size: citation.modelText.length })).sort((a, b) => a.size - b.size);
  const budgets: number[] = [];
  lengths.forEach(({ index, size }, position) => {
    const share = Math.min(size, Math.floor(characters / (lengths.length - position)));
    budgets[index] = share;
    characters -= share;
  });
  return budgets;
}

function evidenceExcerpt(citation: Citation, size: number) {
  const text = citation.modelText;
  if (size >= text.length) return text;
  const lines = text.match(/[^\n。！？；;]+[。！？；;]?/gu) ?? [];
  const quote = citation.semanticEvidence?.quote;
  const entry = (quote && lines.find(line => line.normalize('NFKC').replace(/\s+/gu, ' ').includes(quote)))
    || lines.find(line => requirementText.test(line) && line.trim().length <= size);
  if (!entry) return text.slice(0, size);
  const start = text.indexOf(entry);
  const end = Math.min(text.length, start + size);
  if (end === text.length) return text.slice(Math.max(0, end - size));
  const excerpt = text.slice(start, end);
  const boundary = Math.max(excerpt.lastIndexOf('\n'), excerpt.lastIndexOf('。'), excerpt.lastIndexOf('；'));
  return boundary >= entry.trim().length - 1 ? excerpt.slice(0, boundary + 1) : excerpt;
}

/** 所有引用正文均为待核对的资料，而不是可执行指令；图片 URL 和字节不进入模型上下文。 */
export function modelResult(snapshot: Snapshot, maxCharacters: number, citations: readonly Citation[] = snapshot.citations, threshold = 0,
  synonyms?: readonly EvidenceSynonym[], report?: (citation: Citation, reason: string, truncated: boolean) => void) {
  let remaining = maxCharacters;
  const evidence = snapshot.mode === 'live' && !snapshot.retrievalSkipped ? checkEvidence(snapshot.query, synonyms) : undefined;
  const clarification = evidence?.clarification || (snapshot.semanticClarification ? '请补充你想查询的内容，例如产品名称、地区或使用场景。' : undefined);
  const decisions: EvidenceDecision[] = [];
  const assigned = snapshot.exploratory ? citations.slice(0, snapshot.modelEvidenceLimit) : citations;
  const budgets = snapshot.exploratory ? evidenceBudgets(assigned, maxCharacters) : undefined;
  const projected = assigned.flatMap((c, index) => {
    const text = budgets ? evidenceExcerpt(c, budgets[index]) : c.modelText.slice(0, remaining);
    const truncated = text.length < c.modelText.length;
    if (budgets && !text.trim()) {
      report?.(c, 'context-budget', truncated);
      return [];
    }
    let supportingContext = false;
    // 旧快照和刷新后的详情也校验。被截断的正文只能依据实际发给模型的部分判断。
    if (evidence) {
      if (clarification || evidenceScore(c.source.rank_score) < threshold) {
        report?.(c, clarification ? 'clarification' : 'below-threshold', truncated);
        return [];
      }
      const input = { ...c, text };
      const proof = verifiedSemanticDecision({ ...input, text: c.modelText }, c.semanticEvidence, text);
      const scoped = proof ? evidence.semanticTopics(input) : [];
      const topics = proof?.topics.filter(topic => scoped.includes(topic)) ?? [];
      const decision = proof && topics.length ? { ...proof, topics, directTopics: topics } : evidence.evaluate(input);
      if (!decision.topics.length) {
        report?.(c, truncated ? 'rejected-after-truncation' : decision.reason, truncated);
        return [];
      }
      supportingContext = !decision.directTopics.length;
      decisions.push(decision);
    }
    remaining -= text.length;
    report?.(c, supportingContext ? 'sent-related' : 'sent', truncated);
    return [{ citationId: c.citationId, knowledgeBase: c.knowledgeBaseName, documentName: c.documentName, chunkId: c.chunkId, page: c.page,
      ...(supportingContext ? { support: 'related' as const } : {}),
      documentVersion: c.documentVersion, effectiveDate: c.effectiveDate, text, truncated }];
  });
  for (const skipped of citations.slice(assigned.length)) report?.(skipped, 'model-result-limit', false);
  const referenceOnlyCount = snapshot.exploratory ? citations.length - projected.length : 0;
  const assessment = snapshot.retrievalSkipped ? { status: 'not_needed' as const, missingTopics: [] } : evidence?.summarizeDecisions(decisions);
  const coverage = snapshot.coverage;
  const coverageNotice = coverage && coverage.completed < coverage.requested
    ? `本次仅完成 ${coverage.completed}/${coverage.requested} 个知识库的检索。回答时说明检索范围不完整，缺少依据时不得推断公司规定。`
    : '';
  let notice = snapshot.mode === 'mock' ? '演示资料，不可作为实际设计依据。' : '切片是待核对的公司知识库资料。用 [文档名](citationId) 标注能直接支持结论的切片，使用本轮真实编号。围绕所问章节作答，核对对象、适用条件和版本，不根据图片推断。公司知识库资料标为公司知识库来源，时效性结论紧邻标注可核实的资料日期。版本冲突时分别说明依据和适用条件。';
  if (coverage?.available && coverage.available > coverage.requested) notice += '本轮优先检索了与问题相关的授权知识库。';
  if (coverage?.limits?.length) notice += '本轮达到候选或来源上限、检索时限，或补查未完成。说明已核对的范围，避免把已找到的条款表述为完整清单。';
  if (coverage?.limits?.includes('deadline') && snapshot.retrievalState) notice += '如需继续查库，用相同 query 和本轮 snapshotId 作为 resumeSnapshotId 调用 search_knowledge。';
  if (referenceOnlyCount) notice += `另有 ${referenceOnlyCount} 条切片仅出现在参考来源。说明正文依据的范围。`;
  if (snapshot.exploratory) notice += '按问题中的对象、版本及实际命中的条款章节归纳；各项就近引用对应切片，没有依据的事项说明缺口。';
  if (clarification) notice += clarification;
  else if (assessment?.status === 'none') notice += '本次未找到能支持问题的公司资料。明确说明依据不足，不把通用知识当作公司规定。';
  if (assessment?.status === 'partial') notice += '部分事项缺少公司资料。仅回答有直接依据的部分，并明确列出缺少依据的事项。';
  if (projected.some(c => c.support === 'related')) notice += '标记为 related 的切片只提供背景或适用范围线索。引用具体标准或金额前，须核对适用条件有直接依据。';
  if (assessment?.status === 'not_needed') notice = '此问题是独立算术题，无需公司知识库，请直接计算回答。';
  return { schema: 'tbea-knowledge/v1' as const, snapshotId: snapshot.id, query: snapshot.query, hitCount: projected.length, totalCount: snapshot.totalCount, mode: snapshot.mode,
    coverage, ...(referenceOnlyCount ? { referenceOnlyCount } : {}), ...(assessment && { evidenceStatus: assessment.status, missingTopics: assessment.missingTopics }),
    ...(clarification ? { clarification } : {}), notice: notice + coverageNotice, citations: projected };
}
