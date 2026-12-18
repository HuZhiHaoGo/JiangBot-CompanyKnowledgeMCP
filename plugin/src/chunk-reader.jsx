import React, { useEffect, useLayoutEffect, useRef, useState, useId } from 'react';
import { Check, Copy, FileText, Image as ImageIcon, LoaderCircle, RefreshCw, X, ZoomIn, ZoomOut, RotateCcw, Download } from 'lucide-react';
import renderMathInElement from 'katex/contrib/auto-render';
import { fromMarkdown } from 'mdast-util-from-markdown';
import { DocumentReader } from './library-browser.tsx';
export async function copyText(value) {
  if (navigator.clipboard?.writeText) return navigator.clipboard.writeText(value);
  const input = document.createElement('textarea'); input.value = value; input.style.position = 'fixed'; input.style.opacity = '0'; document.body.append(input); input.select(); const ok = document.execCommand('copy'); input.remove(); if (!ok) throw new Error('复制失败，请选中文字后按 Ctrl+C');
}

const mathOptions = {
  delimiters: [
    { left: '$$', right: '$$', display: true },
    { left: '\\[', right: '\\]', display: true },
    { left: '\\(', right: '\\)', display: false },
    { left: '$', right: '$', display: false },
  ],
  // Chromium 120+ 原生排版 MathML，内网构建无需单独加载 KaTeX 字体或样式。
  output: 'mathml',
  trust: false,
  maxSize: 20,
  strict: 'ignore',
  errorCallback: () => {}, // 保留无法解析的原始公式。
};

function CitationText({ value }) {
  const element = useRef(null);
  useLayoutEffect(() => {
    element.current.textContent = value;
    renderMathInElement(element.current, mathOptions);
  }, [value]);
  return <span className="tbea-math-text" ref={element} />;
}

// Render local text only. Never execute HTML or request external Markdown resources.
function ReadingText({ value }) {
  if (!/^(?:#{1,6} |[-*+] |\d+\. |> )|\*\*|```/m.test(value)) return <CitationText value={value}/>;
  // Preserve TeX delimiters and engineering expressions inside Markdown paragraphs.
  const formulas = [];
  const markdown = value.replace(/\\\([\s\S]*?\\\)|\\\[[\s\S]*?\\\]|\$\$[\s\S]*?\$\$|\$[^\n$]+\$|[A-Za-z0-9]+(?:\*[A-Za-z0-9]+){2,}/g,
    token => '\uE000' + (formulas.push(token)-1) + '\uE001');
  const restore = text => text?.replace(/\uE000(\d+)\uE001/g,(token,i)=>formulas[i] ?? token);
  function render(node, key) {
    const children = node.children?.map(render);
    switch (node.type) {
      case 'heading': return <strong className="tbea-field" key={key}>{children}</strong>;
      case 'list': return node.ordered ? <ol key={key} start={node.start}>{children}</ol> : <ul key={key}>{children}</ul>;
      case 'listItem': return <li key={key}>{children}</li>;
      case 'paragraph': return <p key={key}>{children}</p>;
      case 'strong': return <strong key={key}>{children}</strong>;
      case 'emphasis': return <em key={key}>{children}</em>;
      case 'break': return <br key={key}/>;
      case 'inlineCode': case 'code': return <code key={key}>{restore(node.value)}</code>;
      case 'text': return <CitationText key={key} value={restore(node.value)}/>;
      default: return <React.Fragment key={key}>{children ?? node.alt ?? node.value}</React.Fragment>;
    }
  }
  return <div className="tbea-reading">{fromMarkdown(markdown).children.map(render)}</div>;
}

function RegionalRecord({ text }) {
  const [intro, ...sections] = text.split(/^##[ \t]+/m);
  return <div className="tbea-record">
    {intro.trim() && <ReadingText value={intro.trim()}/>}
    {sections.map((section, index) => {
      const [name, ...lines] = section.split(/\r?\n/);
      const value = lines.join('\n').trim();
      const label = name.trim();
      if (!value) return <strong key={index}>{label}</strong>;
      if (label === '内容' || label === '解决措施') return <div key={index}>
        <strong className="tbea-field">{label === '内容' ? '主要内容' : label}</strong>
        <ReadingText value={value}/>
      </div>;
      return <div key={index} className="tbea-record-row"><span>{label === '用于' ? '适用范围' : label}</span><div><ReadingText value={value}/></div></div>;
    })}
  </div>;
}

export function sourceText(c) {
  return [c.documentName, c.content, ...c.tables.map(t => t.rows.map(row => row.map(cell => cell.text).join('\t')).join('\n'))].filter(Boolean).join('\n\n');
}

function Original({ citation, bridge, close }) {
  const dialog = useRef();
  useEffect(() => { dialog.current.showModal(); }, []);
  return <dialog className="tbea-citation-dialog" ref={dialog} onClose={close}>
    <div className="tbea-library"><DocumentReader bridge={bridge} libraryId={citation.knowledgeBaseId}
      documentInfo={{ id: citation.documentId, name: citation.documentName }} requestPreview
      backLabel="返回参考来源" close={() => dialog.current.close()} /></div>
  </dialog>;
}

function CitationBody({ content, placements, snapshotId, bridge }) {
  let cursor = 0;
  const illustrations = placements.map(({ offset, image }, index) => {
    const text = content.slice(cursor, offset).trim();
    cursor = offset;
    return <React.Fragment key={`${image.id}-${index}`}>
      {text && <div><ReadingText value={text} /></div>}
      <ImagePreview image={image} snapshotId={snapshotId} bridge={bridge} />
    </React.Fragment>;
  });
  const tail = content.slice(cursor).trim();
  return <>{illustrations}{tail && <div><ReadingText value={tail} /></div>}</>;
}

export function Citation({ view, reading=false, number, citation: c, snapshotId, bridge, onRefresh, initiallyExpanded = false }) {
  const contentId = useId(); const detailId = useId();
  const imageById = new Map(c.images.map(image => [image.id, image]));
  const placements = (c.imagePlacements ?? []).flatMap(({ offset, imageId, caption }) => {
    const image = imageById.get(imageId);
    return image ? [{ offset, image: { ...image, caption: caption || image.caption } }] : [];
  });
  const inlineIds = new Set(placements.map(({ image }) => image.id));
  const galleryImages = c.images.filter(image => !inlineIds.has(image.id));
  const [original, setOriginal] = useState(false);
  const structured = /^##\s+(内容|解决措施|用于|影响的图纸部件)\s*$/m.test(c.content);
  const clean = c.content.replace(/^#\s+\d+\s*$/m, '').trim();
  const summary = clean.split(/^##\s+内容\s*$/m).at(-1).split(/^##\s+/m)[0].replace(/^#+ +/gm, '').replaceAll('**', '').trim();
  const heading = clean.match(/^# +(.+)$/m)?.[1];
  const title = heading || (/^\d+\.md$/i.test(c.documentName) && summary ? summary.split(/[。；\n]/)[0].slice(0, 38) : c.documentName);
  const region = c.content.match(/^## +用于\s+([^#\r\n]+)/m)?.[1];
  const hasPreview = structured || placements.length > 0 || c.content.length > 115 || c.content.split(/\r?\n/).length > 3;
  const [expanded, setExpanded] = useState(initiallyExpanded); const [detail, setDetail] = useState(false); const [busy, setBusy] = useState(false); const [error, setError] = useState(''); const [copied, setCopied] = useState(false); const timer = useRef();
  const collapsed = hasPreview && !expanded;
  const preview = placements.length ? c.content.slice(0, placements[0].offset).trimEnd() : summary || clean;
  const contentLabel = placements.length ? '图文' : '文字';
  useEffect(() => () => clearTimeout(timer.current), []);
  async function refresh() {
    setBusy(true); setError('');
    try { onRefresh(await bridge('refresh', { snapshotId, citationId: c.citationId })); } catch (e) { setError(e.message); } finally { setBusy(false); }
  }
  async function copy() {
    try { await copyText(sourceText(c)); setCopied(true); clearTimeout(timer.current); timer.current = setTimeout(() => setCopied(false), 1500); } catch (e) { setError(e.message); }
  }
  if (original && reading) return <div className="tbea-library tbea-inline-reader">
    <DocumentReader bridge={bridge} libraryId={c.knowledgeBaseId} documentInfo={{id:c.documentId,name:c.documentName}}
      requestPreview backLabel="返回资料" close={()=>setOriginal(false)} />
  </div>;
  return <article className="tbea-citation" data-tbea-citation={c.citationId}>
    <div className="tbea-citation-head">{number ? <span className="tbea-number">{String(number).padStart(2,'0')}</span> : <FileText size={16}/>}<strong title={c.documentName}>{title || c.documentName}</strong><button className="tbea-icon" type="button" title={copied ? '已复制' : '复制切片内容'} aria-label={copied ? '已复制' : '复制切片内容'} onClick={copy}>{copied ? <Check size={16} /> : <Copy size={16} />}</button><span className="tbea-sr-only" role="status">{copied ? '切片内容已复制' : ''}</span></div>
    <div className="tbea-meta"><span>{c.knowledgeBaseName}</span>{region && <span>{region}</span>}{title !== c.documentName && <span>{c.documentName}</span>}{c.page ? <span>第 {c.page} 页</span> : null}{c.documentVersion ? <span>版本 {c.documentVersion}</span> : null}{c.effectiveDate ? <span>{c.effectiveDate} 生效</span> : null}{typeof c.score === 'number' ? <span title="检索相关分数，不代表答案正确率">相关度 {c.score.toFixed(3)}</span> : null}</div>
    {c.content || placements.length ? <div id={contentId} className={`tbea-content ${collapsed ? 'tbea-collapsed' : ''}`}>
      {collapsed ? (preview && <ReadingText value={preview} />) : structured && !placements.length ? <RegionalRecord text={clean}/> : <CitationBody content={placements.length ? c.content : clean || c.content} placements={placements} snapshotId={snapshotId} bridge={bridge} />}
    </div> : null}
        {c.tables.map((table, index) => <Table key={index} table={table} index={index} />)}
    {galleryImages.length ? <div className="tbea-gallery">{galleryImages.map(image => <ImagePreview key={image.id} image={image} snapshotId={snapshotId} bridge={bridge} />)}</div> : null}
    <div className="tbea-citation-actions">
      {hasPreview ? <button className="tbea-text-button" type="button" aria-expanded={expanded} aria-controls={contentId} onClick={() => setExpanded(!expanded)}>{expanded ? '收起' : '展开'}{contentLabel}</button> : null}
      {view && bridge.open && <button type="button" className="tbea-text-button" onClick={()=>{if(!bridge.open(view,c)) setExpanded(true)}}>阅读资料</button>}
      {c.documentId && (!initiallyExpanded || reading) && <button className="tbea-text-button" type="button" onClick={() => setOriginal(true)}>查看原文</button>}
      {original && <Original bridge={bridge} citation={c} close={() => setOriginal(false)}/>}
      <button className="tbea-text-button" type="button" aria-expanded={detail} aria-controls={detailId} onClick={() => setDetail(!detail)}>{detail ? '收起切片详情' : '切片详情'}</button>{onRefresh && <button className="tbea-icon" type="button" disabled={busy} title="重新获取平台切片详情" aria-label="重新获取平台切片详情" onClick={refresh}>{busy ? <LoaderCircle size={16} className="tbea-spin" /> : <RefreshCw size={16} />}</button>}</div>
    {detail ? <dl className="tbea-details" id={detailId}><dt>文档</dt><dd>{c.documentName}</dd><dt>知识库</dt><dd>{c.knowledgeBaseName}</dd><dt>引用编号</dt><dd>{c.citationId}</dd><dt>切片 ID</dt><dd>{c.chunkId || '平台未提供'}</dd><dt>文档 ID</dt><dd>{c.documentId || '平台未提供'}</dd><dt>知识库 ID</dt><dd>{c.knowledgeBaseId}</dd><dt>原始文字</dt><dd><details><summary>查看原始内容</summary><pre>{c.content}</pre></details></dd></dl> : null}
    {error ? <p className="tbea-error" role="alert">{error}</p> : null}
  </article>;
}

function Table({ table, index }) {
  const [status,setStatus] = useState('复制表格');
  const copy = async () => {
    try {
      await copyText(table.rows.map(row=>row.map(cell=>cell.text.replace(/[\t\n]/g,' ')).join('\t')).join('\n'));
      setStatus('已复制');
    } catch {setStatus('复制失败')}
  };
  return <><button type="button" className="tbea-text-button" onClick={copy}>{status}</button><div className="tbea-table-scroll" tabIndex={0} role="region" aria-label={`切片表格 ${index + 1}`}><table className="tbea-table"><tbody>{table.rows.map((row, r) => <tr key={r}>{row.map((cell, column) => { const Tag = cell.header ? 'th' : 'td'; return <Tag key={column} colSpan={cell.colSpan} rowSpan={cell.rowSpan}><CitationText value={cell.text} /></Tag>; })}</tr>)}</tbody></table></div></>;
}

function ImagePreview({ image, snapshotId, bridge }) {
  const [src, setSrc] = useState(''); const [error, setError] = useState(''); const [retry, setRetry] = useState(0); const [open, setOpen] = useState(false);
  useEffect(() => {
    const controller = new AbortController(); let objectUrl; setError(''); setSrc('');
    bridge('asset', { snapshotId, imageId: image.id }, controller.signal).then(result => {
      if (controller.signal.aborted) return;
      objectUrl = URL.createObjectURL(new Blob([result.bytes], { type: result.mediaType })); setSrc(objectUrl);
    }).catch(e => { if (!controller.signal.aborted) setError(e.message); });
    return () => { controller.abort(); if (objectUrl) URL.revokeObjectURL(objectUrl); };
  }, [snapshotId, image.id, bridge, retry]);
  return <figure className="tbea-image"><button className="tbea-image-button" type="button" title="查看大图" aria-label="查看大图" disabled={!src} onClick={() => setOpen(true)}>
    {src ? <img src={src} alt={image.caption || '知识库关联图片'} onError={() => { setError('图片无法解码，请刷新切片后重试'); setSrc(''); }} /> : error ? <ImageIcon size={24} /> : <LoaderCircle size={20} className="tbea-spin" />}
  </button>{image.caption ? <figcaption><CitationText value={image.caption} /></figcaption> : null}{error ? <div className="tbea-error">{error}<button className="tbea-icon" title="重试图片" type="button" onClick={() => setRetry(r => r + 1)}><RefreshCw size={15} /></button></div> : null}
    {open && src ? <ImageModal src={src} caption={image.caption || '知识库关联图片'} onClose={() => setOpen(false)} /> : null}
  </figure>;
}

function ImageModal({ src, caption, onClose }) {
  const [scale, setScale] = useState(1); const [natural, setNatural] = useState(); const [fit, setFit] = useState(1); const dialog = useRef(); const viewport = useRef(); const closeButton = useRef();
  useEffect(() => {
    const node = dialog.current; const previous = document.activeElement;
    node.showModal(); closeButton.current?.focus();
    return () => { node.close(); if (previous?.isConnected) previous.focus(); };
  }, []);
  // 首次打开同时适配图片的宽和高；窗口改变后重新计算，缩放仍相对于适配后的尺寸。
  useEffect(() => {
    if (!natural) return;
    const node = viewport.current;
    const update = () => setFit(Math.max(0.01, Math.min((node.clientWidth - 32) / natural.width, (node.clientHeight - 32) / natural.height, 1)));
    const observer = new ResizeObserver(update); observer.observe(node); update();
    return () => observer.disconnect();
  }, [natural]);
  function keepFocus(event) {
    if (event.key !== 'Tab') return;
    const items = [...dialog.current.querySelectorAll('button:not(:disabled),a[href],[tabindex="0"]')];
    const first = items[0]; const last = items[items.length - 1];
    if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus(); }
    else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
  }
  return <dialog className="tbea-image-modal" ref={dialog} aria-label={caption} onKeyDown={keepFocus} onCancel={event => { event.preventDefault(); onClose(); }} onClick={event => { if (event.target === event.currentTarget) onClose(); }}>
    <div className="tbea-modal-head"><strong title={caption}>{caption}</strong><div className="tbea-modal-tools" role="toolbar" aria-label="图片预览工具"><button className="tbea-icon" title="缩小" aria-label="缩小" type="button" disabled={scale <= 0.5} onClick={() => setScale(s => Math.max(0.5, s - 0.25))}><ZoomOut size={16} /></button><span className="tbea-zoom-label" role="status" aria-label="相对适配尺寸的缩放比例">{Math.round(scale * 100)}%</span><button className="tbea-icon" title="恢复大小" aria-label="恢复大小" type="button" onClick={() => setScale(1)}><RotateCcw size={16} /></button><button className="tbea-icon" title="放大" aria-label="放大" type="button" disabled={scale >= 4} onClick={() => setScale(s => Math.min(4, s + 0.25))}><ZoomIn size={16} /></button><a className="tbea-icon" title="下载图片" aria-label="下载图片" href={src} download="知识库图片.png"><Download size={16} /></a><button ref={closeButton} className="tbea-icon" title="关闭图片" aria-label="关闭图片" type="button" onClick={onClose}><X size={16} /></button></div></div>
    <div className="tbea-modal-image" ref={viewport} tabIndex={0} role="region" aria-label="图片预览区域"><div className="tbea-modal-canvas"><img src={src} alt={caption} onLoad={event => setNatural({ width:event.currentTarget.naturalWidth, height:event.currentTarget.naturalHeight })} style={{ width:natural ? natural.width * fit * scale : '100%', visibility:natural ? 'visible' : 'hidden' }} /></div></div>
  </dialog>;
}
