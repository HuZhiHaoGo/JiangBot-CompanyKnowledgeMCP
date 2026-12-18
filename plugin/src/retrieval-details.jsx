import React, {useState,useRef,useEffect} from 'react';

import {sourceText,copyText} from './chunk-reader.jsx';

const phases = {catalog:'读取目录',original:'首次查找',expanded:'扩大范围',retry:'重试',focused:'按主题补查',paraphrase:'换种问法', 'semantic-paraphrase':'补充查找', semantic:'核对内容'};
const reasons = {
  sent:'已提供给模型','sent-related':'已提供给模型作参考','result-limit':'已达到本轮来源数量上限',
  'kept-equivalent':'与其他来源内容相同','duplicate-slice':'与其他资料重复','below-threshold':'低于设置的最低分',
  'no-topic':'暂未确认内容或适用范围符合问题','semantic-unrelated':'模型判断相关性较低',
  'missing-score':'没有有效评分','model-result-limit':'模型阅读条数已满','context-budget':'模型可阅读的文字已满',
  'rejected-after-truncation':'缩短后缺少依据',clarification:'需要先补充信息','empty-text':'没有可阅读的文字'
};
const label = key => reasons[key] || '未记录原因';
const time = ms => ms == null ? '未记录' : ms < 1000 ? ms+' 毫秒' : (ms/1000).toFixed(1)+' 秒';
const defaults = {page:0,size:10,group:'',reason:'',library:'',search:'',sort:''};

function exportReport(data,id) {
  const {items,query,...summary} = data;
  const url = URL.createObjectURL(new Blob([JSON.stringify(summary,null,2)],{type:'application/json'}));
  const link = document.createElement('a');
  link.href=url;
  link.download='检索概况-'+id+'.json';
  link.click();
  setTimeout(()=>URL.revokeObjectURL(url),1000);
}

export function RetrievalDetails({view,bridge,docked=false,Reader,citation}) {
  const [visible,show] = useState(docked);
  const [reading,read] = useState(citation ? {citation} : null);
  const [position,move] = useState(null);
  const scroll = useRef();
  const offset = useRef(0);
  useEffect(()=>{read(citation ? {citation} : null);move(null)},[citation,view]);
  const [current,setCurrent] = useState(view);
  const [params,set] = useState(defaults);
  const [tab,select] = useState('资料');
  const [data,update] = useState(null);
  const [error,fail] = useState('');
  const [busy,wait] = useState(false);
  const [copied,mark] = useState(false);
  const [picked,pick] = useState({});
  const resume = useRef();
  const change = patch => set(old=>({...old,page:0,...patch}));
  const id = current.snapshotId;
  useEffect(()=>{
    if (!visible) return;
    const task = new AbortController();
    fail(''); update(null);
    const timer = setTimeout(()=>bridge('review',{snapshotId:id,...params},task.signal)
      .then(value=>{if(!task.signal.aborted) update(value)})
      .catch(e=>{if(!task.signal.aborted) fail(e.message)}),params.search ? 250 : 0);
    return ()=>{clearTimeout(timer); task.abort()};
  },[visible,id,params,bridge]);
  useEffect(()=>()=>resume.current?.abort(),[]);
  const row = position == null ? null : data?.items[position];
  useEffect(()=>{
    if (!row) return;
    const task = new AbortController();
    fail('');
    bridge('review',{snapshotId:id,index:row.index},task.signal).then(value=>{
      if (!task.signal.aborted) read({...value,index:row.index});
    }).catch(e=>{if(!task.signal.aborted) fail(e.message)});
    return ()=>task.abort();
  },[row,id,bridge]);
  const inReader = position != null || reading;
  React.useLayoutEffect(()=>{
    if (scroll.current) scroll.current.scrollTop = inReader ? 0 : offset.current;
  },[inReader,position,reading]);
  function navigate(next){
    read(null);
    if (next<0 || next>=data.items.length) {update(null);offset.current=0}
    if (next<0) {change({page:params.page-1});move(params.size-1)}
    else if (next>=data.items.length) {change({page:params.page+1});move(0)}
    else move(next);
  }
  const assetBridge = React.useCallback((endpoint,args,signal)=>bridge(endpoint,
    endpoint==='asset' ? {...args,candidate:reading?.index} : args,signal),[bridge,reading]);
  async function more(){
    const task = resume.current = new AbortController();
    wait(true); fail('');
    try {
      const next = await bridge('resume',{snapshotId:id,query:current.query},task.signal);
      if(!task.signal.aborted){setCurrent(next); set(defaults); pick({}); select('资料')}
    } catch(e){if(!task.signal.aborted) fail(e.message)}
    finally {if(!task.signal.aborted) wait(false)}
  }
  const selected = Object.values(picked);
  const coverage = current.coverage;
  const canResume = coverage && (coverage.completed < coverage.requested || coverage.limits?.some(k=>['deadline','supplement-failed','candidate-cap'].includes(k)));
  return <>
    {!docked && <button type="button" className="tbea-text-button tbea-inspect" onClick={()=>{if(!bridge.open?.(view))show(!visible)}}>查看全部候选和检索详情 ›</button>}
    {visible && <section ref={scroll} className={'tbea-review tbea-sources '+(docked?'is-docked':'')} aria-label="检索详情">
      {inReader && <>
        <header><button onClick={()=>{read(null);move(null);fail('')}}>‹ 返回资料列表</button>
          {row && <nav><button disabled={!position && !params.page} onClick={()=>navigate(position-1)}>上一条</button>
          {params.page*params.size+position+1}/{data.matched}
          <button disabled={params.page*params.size+position+1>=data.matched} onClick={()=>navigate(position+1)}>下一条</button></nav>}
        </header>
        {row && <small>{label(row.reason)}</small>}
        {reading ? <Reader key={reading.citation.citationId} citation={reading.citation} snapshotId={id} bridge={assetBridge} initiallyExpanded reading/> :
          <p role="status">{error || '正在读取完整资料…'}</p>}
      </>}
      <div hidden={!!inReader}>
      <header><strong>检索详情</strong>{!docked && <button onClick={()=>show(false)}>关闭</button>}</header>
      <p>{current.query || data?.query}</p>
      {current.snapshotId!==view.snapshotId && <p>继续查找后新增 {data?.added ?? '…'} 条资料，原回答保持不变。<button onClick={()=>{setCurrent(view);set(defaults);pick({})}}>返回原记录</button></p>}
      <nav>{['资料','查询过程','耗时'].map(t=><button key={t} aria-pressed={tab===t} onClick={()=>select(t)}>{t}</button>)}</nav>
      {tab==='资料' && <div className="tbea-filters">
        {data?.parent && <label><input type="checkbox" checked={!!params.fresh} onChange={e=>change({fresh:e.target.checked})}/> 只看新增资料</label>}
        <input aria-label="查找文件名或正文" placeholder="查找文件名或正文" value={params.search} onChange={e=>change({search:e.target.value})}/>
        <select aria-label="资料范围" value={params.group} onChange={e=>change({group:e.target.value,reason:''})}>
          <option value="">全部候选</option><option value="sent">已提供给模型</option><option value="extra">其他相关资料</option><option value="other">其他候选</option>
        </select>
        <select aria-label="知识库" value={params.library} onChange={e=>change({library:e.target.value})}>
          <option value="">全部知识库</option>{data?.libraries.map(l=><option key={l.key} value={l.key}>{l.name}</option>)}
        </select>
        <select aria-label="处理原因" value={params.reason} onChange={e=>change({reason:e.target.value})}>
          <option value="">全部原因</option>{data?.reasons.map(r=><option key={r} value={r}>{label(r)}</option>)}
        </select>
        <select aria-label="排序" value={params.sort} onChange={e=>change({sort:e.target.value})}><option value="">按库及取回顺序</option><option value="score">按相关度</option></select>
      </div>}
      {error && <p role="alert">{error}</p>}
      {busy && <p role="status">正在继续查找…</p>}
      {!data && !error && visible && <p role="status">正在读取资料…</p>}
      {data && <>
        <p>共 {data.total} 条候选 · {data.sent} 条已提供给模型 · {data.extra} 条其他相关资料</p>
        {tab==='资料' && <>
          {data.items.map(row=><article key={id+row.index}>
            <label><input type="checkbox" checked={!!picked[row.index]} onChange={e=>{const next={...picked};if(e.target.checked) next[row.index]=row;else delete next[row.index];pick(next);mark(false)}}/> {row.name || '未命名资料'}</label>
            <small>{row.fresh && '新增 · '}{row.libraryName} · {row.score>=0?'相关度 '+row.score.toFixed(3):'无评分'} · {label(row.reason)}</small>
            <button type="button" className="tbea-abstract" onClick={()=>{offset.current=scroll.current.scrollTop;move(data.items.indexOf(row))}}>
              {row.text.replace(/^#+[^\n]*$/gm,'').trim().slice(0,96) || '查看完整资料'}
              <small>{[row.images && row.images+' 张图片',row.tables && row.tables+' 个表格',row.formula && '含公式','阅读全文 ›'].filter(Boolean).join(' · ')}</small>
            </button>
          </article>)}
          <nav><select aria-label="每页条数" value={params.size} onChange={e=>change({size:Number(e.target.value)})}>{[10,20,50].map(n=><option key={n} value={n}>每页 {n} 条</option>)}</select>
            <button disabled={!params.page} onClick={()=>change({page:params.page-1})}>上一页</button>
            第 {params.page+1} 页 · 共 {data.matched} 条
            <button disabled={(params.page+1)*params.size>=data.matched} onClick={()=>change({page:params.page+1})}>下一页</button>
          </nav>
          {selected.length>0 && <button onClick={async()=>{try{const parts=[];for(const r of selected){const {citation}=await bridge('review',{snapshotId:id,index:r.index});parts.push(sourceText(citation))}await copyText(parts.join('\n\n'));mark(true)}catch{fail('无法复制，请选中文字手动复制')}}}>{copied?'已复制':'复制所选资料（'+selected.length+'）'}</button>}
        </>}
        {tab==='查询过程' && (data.requests?.map((r,i)=><article className="tbea-timeline" key={i}>{phases[r.phase]} · {data.libraries.find(l=>l.key===r.libraryId)?.name}
          <small>请求 {r.top} 条 · {r.error?'未完成':'返回 '+r.returned+' 条 · 新增 '+r.added+' 条'} · {time(r.ms)}</small></article>) ?? <p>旧记录没有保存查询过程。</p>)}
        {tab==='耗时' && <><p>插件查找和整理资料用时 {time(data.ms)}，不含生成回答的时间。</p>
          {data.stages?.map((s,i)=><article key={i}>{phases[s.phase]} · {time(s.ms)}<progress max={data.ms||1} value={s.ms}/></article>)}
          {data.ms!=null && <p>其他处理 · {time(Math.max(0,data.ms-data.stages.reduce((n,r)=>n+r.ms,0)))}</p>}</>}
        <footer>{canResume && data.canContinue && <button disabled={busy} onClick={more}>继续查找</button>}<button onClick={()=>exportReport(data,id)}>导出概况</button>
        <small>记录编号 {id}</small></footer>
      </>}
      </div>
    </section>}
  </>;
}
