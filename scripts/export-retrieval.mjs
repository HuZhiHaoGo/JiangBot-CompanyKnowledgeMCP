import {readConfig} from '../src/config.ts';
import {KnowledgeService} from '../src/knowledge.ts';
import {Store,requireSnapshotId} from '../src/store.ts';
import {diagnosticCredentials,diagnosticText} from '../src/diagnostics.ts';
import {writeFile} from 'node:fs/promises';

const [, , filename, id] = process.argv;
if (!filename || !id) throw new Error('请指定配置路径和检索记录编号');
const config = await readConfig(filename);
const snapshot = await new Store(config).load(requireSnapshotId(id));
const state = snapshot.retrievalState;
if (!state?.report) throw new Error('该记录没有保存详细过程');
const catalog = await new KnowledgeService(config).catalog(AbortSignal.timeout(15000));
if (!state.ids.every(key=>catalog.some(k=>k.id===key))) throw new Error('知识库授权已变化');
const credentials = diagnosticCredentials(config);
const clean = s=>diagnosticText(String(s??''),1024,credentials);
const requests = state.report.requests.map(({query,libraryId,top,...info})=>({...info,
  body:{type:'hybrid',query:clean(query),knowledgebase_ids:[libraryId],top,skip:0,expand_chunk:true,enable_cache:false,
    projectId:config.platform.projectId,rerankModelName:config.platform.rerankModelName,rank_score_threshold:config.platform.rankScoreThreshold}}));
const candidates = state.chunks.map((c,i)=>({library:clean(c.knowledgebase_id??c.knowledgeBaseId),document:clean(c.document_name),
  chunk:clean(c.chunk_id??c.chunkId),score:typeof c.rank_score==='number'?c.rank_score:null,reason:state.report.reasons[i]}));
const output = '检索记录-'+id+'.json';
await writeFile(output,JSON.stringify({id,query:clean(snapshot.query),ms:state.report.ms,stages:state.report.stages,
  requests,candidates,notice:'项目、重排模型和后台阈值来自当前配置。请按内部资料保管。'},null,2),{flag:'wx'});
console.log(output);
