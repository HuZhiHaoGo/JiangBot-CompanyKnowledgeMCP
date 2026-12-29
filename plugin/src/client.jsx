import React, { useEffect, useState, useSyncExternalStore, useCallback, useId } from 'react';
import { BookOpen, ChevronDown, ChevronRight, LoaderCircle, RefreshCw, X } from 'lucide-react';
import { Citation, sourceText, copyText } from './chunk-reader.jsx';
import { RetrievalDetails } from './retrieval-details.jsx';
import styles from './style.css';
import { createSelectionClient, registerKnowledgeEntries, prefetchDefinition } from './composer.mjs';
import { LibraryBrowser } from './library-browser.tsx';
import { CitationLinks, CitedDocumentsView } from './cited-documents-view.tsx';
import { supplementalSources } from './cited-documents.ts';
import { displayPath } from './display-transport.mjs';

export const inject = ['slots', 'commandUi', 'uiConversation', 'sessions'];

/** 通过 Connection 的同源鉴权路由读取展示数据。 */
export function apply(ctx) {
  const bridge = async (endpoint, args, signal) => {
    const response = await fetch(new URL(displayPath.slice(1), document.baseURI), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ endpoint, args }),
      signal,
    });
    const mediaType = response.headers.get('content-type');
    if (response.ok && (mediaType?.startsWith('image/') || (['library-pdf-range', 'library-sheet-range'].includes(endpoint) && mediaType === 'application/octet-stream'))) {
      return { mediaType, bytes: new Uint8Array(await response.arrayBuffer()) };
    }
    const result = await response.json().catch(() => null);
    if (!response.ok || result?.ok !== true) {
      throw Object.assign(new Error(result?.error?.message || `知识展示请求失败（HTTP ${response.status}）`), { code: result?.error?.code });
    }
    return result.value;
  };
  const selection = createSelectionClient(bridge);
  const sessions = new Map();
  let sidebar;
  function scoped(sessionId) {
    if (!sessions.has(sessionId)) {
      let target;
      const listeners = new Set();
      const request = Object.assign((...args)=>bridge(...args), {
        subscribe(fn) { listeners.add(fn); return ()=>listeners.delete(fn); },
        read:()=>target,
        open(view, citation) {
          if (!sidebar || !sessionId) return false;
          target = {view, citation};
          try { sidebar.openTab('tbea-knowledge'); }
          catch { return false; }
          listeners.forEach(fn=>fn());
          return true;
        }
      });
      sessions.set(sessionId,request);
    }
    return sessions.get(sessionId);
  }
  // Optional service keeps older Harness clients usable without a right pane.
  ctx.inject?.(['sidebarRight','sidebarRightTabs'], host => {
    const key='dsh-plugin-tbea-knowledge';
    sidebar=host.sidebarRight;
    host.effect(()=>()=>{sidebar=undefined;});
    host.effect(()=>host.sidebarRightTabs.register({id:key,kind:'tbea-knowledge',title:()=> '知识库资料'}));
    host.slots.inject('sidebar.right.pane.tab',()=>host.slots.register({
      name:'sidebar.right.pane.tab',key,inject:id=>({bridge:scoped(id)})
    }, KnowledgePane));
  });
  registerKnowledgeEntries(ctx, selection);
  ctx.effect(() => ctx.uiConversation.events.register(prefetchDefinition), 'tbea: prefetch history');
  ctx.effect(() => {
    const tag = document.createElement('style'); tag.textContent = styles; tag.dataset.plugin = 'dsh-plugin-tbea-knowledge'; document.head.append(tag);
    return () => tag.remove();
  }, 'tbea: styles');
  const libraryPanel = 'tbea-knowledge-library';
  ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: libraryPanel, inject: () => ({ bridge }) }, LibraryBrowser));
  ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({ name: 'sidebar.panellist', id: libraryPanel, order: 20,
    label: () => '知识库目录',
  }, LibraryPanelIcon));
  for (const key of ['mcp__tbea__search_knowledge', 'mcp__tbea__get_chunk_detail']) {
    ctx.slots.inject('tool.call.toolview', () => ctx.slots.register({ name: 'tool.call.toolview', key,
      inject: id => ({ bridge:scoped(id) }),
    }, KnowledgeTool));
  }
  ctx.slots.inject('conversation.input.accessory', () => ctx.slots.register({ name: 'conversation.input.accessory', id: 'tbea-knowledge', order: -10,
    inject: sessionId => ({ selection, selectionSessionId: sessionId }),
  }, KnowledgeSelection));
  ctx.slots.inject('conversation.input.dock', () => ctx.slots.register({ name: 'conversation.input.dock', id: 'tbea-citation-links', order: -10,
    inject: sessionId => ({ bridge:scoped(sessionId), selection, selectionSessionId: sessionId, binding: ctx.sessions.binding(sessionId) }),
  }, props => <><KnowledgeStatus {...props} /><QueryProgress {...props} /><CitationLinks bridge={props.bridge} binding={props.binding}
    renderEvidence={document => <Sources key={document.citationId} bridge={props.bridge}
      view={{ snapshotId: document.snapshotId, count: document.snapshot.citations.length }}
      initialSnapshot={document.snapshot} focusCitationId={document.citationId} />} /></>));
  ctx.slots.inject('conversation.chat.node', () => ctx.slots.register({ name: 'conversation.chat.node', key: 'tbea-knowledge-prefetch',
    inject: id => ({ bridge:scoped(id) }),
  }, PrefetchedKnowledge));
  ctx.slots.inject('conversation.chat.turnTail', () => ctx.slots.register({ name: 'conversation.chat.turnTail', id: 'tbea-supplemental-sources',
    inject: sessionId => ({ bridge:scoped(sessionId), binding: ctx.sessions.binding(sessionId) }),
  }, SupplementalKnowledge));
  ctx.slots.inject('conversation.view', () => ctx.slots.register({ name: 'conversation.view', id: 'tbea-cited-documents', order: 50,
    label: () => '引用文档',
    inject: sessionId => ({ bridge:scoped(sessionId), binding: ctx.sessions.binding(sessionId) }),
  }, CitedDocumentsView));
}

function KnowledgePane({bridge}) {
  const target = useSyncExternalStore(bridge.subscribe,bridge.read,bridge.read);
  if (!target) return <p className="tbea-status">从回答中的参考来源打开资料。</p>;
  return <RetrievalDetails key={target.view.snapshotId} {...target} bridge={bridge} docked Reader={Citation}/>;
}

function SupplementalKnowledge({ turn, binding, bridge }) {
  const eventSource = binding?.eventSource;
  const subscribe = useCallback(listener => eventSource?.subscribe(listener) ?? (() => {}), [eventSource]);
  const getWindow = useCallback(() => eventSource?.getSnapshot(), [eventSource]);
  const history = useSyncExternalStore(subscribe, getWindow, getWindow);
  const views = supplementalSources(history?.entries ?? [], turn?.turn);
  if (!views.length) return null;
  return <section className="tbea-prefetched" aria-label="补充检索的参考来源">
    <span className="tbea-prefetched-label">补充检索</span>
    {views.map(view => <Sources key={view.snapshotId} view={view} bridge={bridge} />)}
  </section>;
}

function LibraryPanelIcon({ size = 16, className }) { return <BookOpen size={size} className={className} aria-hidden="true" />; }

/** 输入框内的会话标签，服务端确认成功后才显示已选中。 */
function useSelection({ selection, selectionSessionId }) {
  const subscribe = useCallback(listener => selection.subscribe(selectionSessionId, listener), [selection, selectionSessionId]);
  const snapshot = useCallback(() => selection.get(selectionSessionId), [selection, selectionSessionId]);
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}

export function QueryProgress(props) {
  const state = useSelection(props);
  const searching = state.phase === 'searching';
  const expires = state.finishedAt ? state.finishedAt + 3000 : 0;
  const [expired, setExpired] = useState(0);
  useEffect(() => {
    const remaining = expires - Date.now();
    if (remaining <= 0) return;
    const timer = setTimeout(() => setExpired(expires), remaining);
    return () => clearTimeout(timer);
  }, [expires]);
  if (!state.selected || (!searching && (!state.message || expired === expires || Date.now() >= expires))) return null;
  return <div className="tbea-progress-seat">
    <div role="status" aria-atomic="true" className="tbea-status tbea-progress">
      {searching && <LoaderCircle aria-hidden="true" size={14} className="tbea-spin"/>}
      {state.message || '正在查找公司资料…'}
    </div>
  </div>;
}

export function KnowledgeStatus({ selection, selectionSessionId }) {
  const state = useSelection({ selection, selectionSessionId });
  if (state.servicePhase === 'error' || state.error)
    return <div className="tbea-error" role="alert">{state.error || state.serviceMessage}
      {state.servicePhase === 'error' && <button className="tbea-icon" type="button" title="重试启动知识服务" aria-label="重试启动知识服务" disabled={state.pending} onClick={() => selection.retry(selectionSessionId)}><RefreshCw size={16}/></button>}
    </div>;
  return null;
}

export function KnowledgeSelection({ selection, selectionSessionId }) {
  const state = useSelection({ selection, selectionSessionId });
  if (!state.selected) return null;
  return (
      <div className="tbea-selection" aria-label="公司知识库来源选择">
        {state.selected ? <span className="tbea-selection-chip"><span>/公司知识库</span><button type="button" aria-label="取消公司知识库" title={state.autoRetrieveKnowledge === false ? '取消后，需手动选择才会查询公司知识库' : '取消后由模型按需判断是否查库'} disabled={state.pending} onClick={() => { void selection.select(selectionSessionId, false); }}><X size={13} /></button></span> : null}
      </div>
  );
}

export function PrefetchedKnowledge({ node, bridge }) {
  const view = node.data?.view;
  if (view?.schema !== 'tbea-view/v1') return <div className="tbea-error" role="alert">公司知识检索记录缺少来源信息，请查看运行轨迹。</div>;
  return <Sources key={view.snapshotId} view={view} bridge={bridge} />;
}

function textOf(block) { return (block?.content || []).filter(c => c.type === 'text').map(c => c.text).join('\n'); }
function errorOf(block) {
  const text = textOf(block);
  try { const data = JSON.parse(text); return data.message || text; } catch { return text; }
}
function viewOf(block) {
  if (block?.meta?.schema === 'tbea-view/v1') return block.meta;
  try { const data = JSON.parse(textOf(block)); return data.schema === 'tbea-knowledge/v1' ? { snapshotId: data.snapshotId, count: data.hitCount + (data.referenceOnlyCount ?? 0), candidateCount: data.totalCount, query: data.query, mode: data.mode, coverage: data.coverage, evidenceStatus: data.evidenceStatus, referenceOnlyCount: data.referenceOnlyCount } : null; } catch { return null; }
}

export function KnowledgeTool(props) {
  const result = props.phase === 'result';
  const view = result ? viewOf(props.block) : null;
  if (!result) return <div className="tbea-status" role="status"><LoaderCircle size={16} className="tbea-spin" />正在检索公司知识…</div>;
  if (props.block.isError) return <div className="tbea-error" role="alert">知识检索失败：{errorOf(props.block) || '请求已停止或未完成'}</div>;
  if (!view?.snapshotId) return <pre className="tbea-fallback">{textOf(props.block) || '当前结果没有可展示的来源信息'}</pre>;
  return <Sources view={view} bridge={props.bridge} />;
}

/** 图片引用只存在于展示快照中；历史会话依靠 snapshotId 恢复，不依赖页面内存。 */
export function Sources({ view, bridge, initialSnapshot, focusCitationId }) {
  const panelId = useId();
  const [open, setOpen] = useState(Boolean(focusCitationId));
  const [snapshot, setSnapshot] = useState(initialSnapshot ?? null);
  const [limit, setLimit] = useState(view.count > 10 ? 10 : 3);
  const [sorted, setSorted] = useState(false);
  const [copyState, setCopyState] = useState('');
  const items = [...(snapshot?.citations ?? [])];
  if (sorted) items.sort((a,b) => (b.score ?? 0) - (a.score ?? 0));
  const clarification = view.clarification?.includes('要办理的具体事项') ? '请补充你想查询的内容，例如产品名称或使用地区。' : view.clarification;
  const copyAll = async () => {
    try { await copyText(items.map(sourceText).join('\n\n')); setCopyState('已复制'); }
    catch { setCopyState('复制失败，请重试'); }
  };
  const [error, setError] = useState(''); const [loading, setLoading] = useState(false); const [revision, setRevision] = useState(0);
  const coverage = view.coverage || snapshot?.coverage;
  const partial = coverage && coverage.completed < coverage.requested;
  const coverageLimits = { 'candidate-cap': '可能还有更多资料', 'source-cap': '这里只列出最相关的资料', deadline: '查询超时，部分资料还没查完', 'supplement-failed': '有些资料没能查完' };
  const limits = coverage?.limits?.map(limit => coverageLimits[limit]).filter(Boolean) ?? [];
  if (partial && !limits.length) limits.push('部分知识库还没查完');
  const candidateCount = view.candidateCount ?? snapshot?.totalCount;
  useEffect(() => {
    if (!open || (initialSnapshot && revision === 0)) return;
    const controller = new AbortController(); setLoading(true); setError('');
    bridge('snapshot', { snapshotId: view.snapshotId }, controller.signal).then(value => {
      if (!controller.signal.aborted) setSnapshot(value);
    }).catch(e => { if (!controller.signal.aborted) setError(e.message); }).finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [open, view.snapshotId, bridge, revision, initialSnapshot]);
  const focus = focusCitationId && snapshot?.citations.flatMap(c => [c, ...(c.equivalentSources ?? [])]).find(c => c.citationId === focusCitationId);
  return <section className="tbea-sources" aria-label="公司知识参考来源">
    <button className="tbea-source-toggle" type="button" aria-expanded={open} aria-controls={panelId} onClick={() => setOpen(!open)}>
      {open ? <ChevronDown size={16} /> : <ChevronRight size={16} />}<BookOpen size={16} /><strong>参考来源</strong><b className="tbea-total">{view.count ?? items.length}</b>
      {view.mode === 'mock' && <span className="tbea-demo">演示</span>}
      <span className="tbea-summary">{coverage && (partial ? '已查 ' + coverage.completed + '/' + coverage.requested + ' 个知识库' : '已查 ' + coverage.completed + ' 个知识库')}{candidateCount != null && (coverage ? ' · ' : '')}{candidateCount != null && '找到 ' + candidateCount + ' 条候选资料'}</span>
    </button>
    {(clarification || limits.length || view.evidenceStatus === 'partial' || view.count === 0) && <div className="tbea-note" role="status">
      {clarification || (view.count === 0 ? '没找到能直接回答这个问题的资料。' : view.evidenceStatus === 'partial' ? '目前只找到部分问题的依据。' : '')}
      {limits.includes(coverageLimits.deadline) ? coverageLimits.deadline : limits.join('，')}
    </div>}
    {open && view.mode !== "mock" && !focusCitationId && <RetrievalDetails Reader={Citation} key={view.snapshotId} view={view} bridge={bridge}/> }
    {open ? <div className="tbea-source-body" id={panelId} aria-busy={loading}>
      {items.length > 1 && <div className="tbea-tools"><button type="button" className="tbea-text-button" aria-pressed={sorted} onClick={() => setSorted(!sorted)}>{sorted ? '恢复默认顺序' : '按相关度排序'}</button><button type="button" className="tbea-text-button" onClick={copyAll}>{copyState || '全部复制'}</button></div>}
      {view.referenceOnlyCount ? <p className="tbea-status">其中 {view.referenceOnlyCount} 条仅供在此核对。</p> : null}
      {loading ? <div className="tbea-status" role="status"><LoaderCircle size={16} className="tbea-spin" />正在读取来源…</div> : null}
      {error ? <div className="tbea-error" role="alert">{error}<button type="button" className="tbea-icon" title="重新读取来源" onClick={() => setRevision(r => r + 1)}><RefreshCw size={15} /></button></div> : null}
      {!loading && !error && focus && <div className="tbea-citation-group tbea-citation-focused" aria-label="命中切片">
        <Citation citation={focus} snapshotId={view.snapshotId} bridge={bridge} onRefresh={setSnapshot} initiallyExpanded />
      </div>}
      {!loading && !error && items.slice(0, limit).map((c, index) => {
        const equivalents = c.equivalentSources?.filter(source => source.citationId !== focusCitationId);
        if (c.citationId === focusCitationId && !equivalents?.length) return null;
        return <div className="tbea-citation-group" key={c.citationId}>
          {c.citationId !== focusCitationId && <Citation view={view} number={index + 1} citation={c} snapshotId={view.snapshotId} bridge={bridge} onRefresh={setSnapshot} />}
          {equivalents?.length ? <EquivalentSources sources={equivalents} snapshotId={view.snapshotId} bridge={bridge} onRefresh={setSnapshot} /> : null}
        </div>;
      })}
      {!loading && !error && items.length > limit && <button type="button" className="tbea-text-button tbea-more" onClick={() => setLimit(limit + 10)}>再看 {Math.min(items.length - limit, 10)} 条来源 <ChevronDown size={14}/></button>}
    </div> : null}
  </section>;
}

function EquivalentSources({ sources, snapshotId, bridge, onRefresh }) {
  const [open, setOpen] = useState(false);
  return <details className="tbea-related-sources" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>其他来源（{sources.length}）</summary>
    {open ? sources.map(source => <Citation key={source.citationId} citation={source} snapshotId={snapshotId} bridge={bridge} onRefresh={onRefresh} />) : null}
  </details>;
}
