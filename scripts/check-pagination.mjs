import { readConfig } from '../src/config.ts';
import { KnowledgeService } from '../src/knowledge.ts';
import { searchPlatform } from '../src/platform.ts';
import { citationKnowledgeBaseId } from '../src/normalize.ts';

const [, , file, library, query] = process.argv;
if (!file || !library || !query?.trim()) throw new Error('需要配置路径、知识库 ID 和问题');
const config = await readConfig(file);
const service = new KnowledgeService(config);
if (config.mode !== 'live' || !(await service.catalog(AbortSignal.timeout(15000))).some(k => k.id === library))
  throw new Error('需要正式模式及已授权的知识库');

for (const top of [10, 99]) {
  async function page(skip) {
    const { chunks, totalCount } = await searchPlatform(config, query, [library], top, AbortSignal.timeout(15000), undefined, skip);
    const ids = chunks.map(c => {
      const id = c.chunk_id ?? c.chunkId ?? c.id;
      if (!id || citationKnowledgeBaseId(c) !== library) throw new Error('切片标识或范围异常');
      return id;
    });
    return { ids, totalCount };
  }
  const first = await page(0);
  const second = await page(top);
  const repeated = await page(0);
  const overlap = second.ids.filter(id => first.ids.includes(id)).length;
  const stable = JSON.stringify(first.ids) === JSON.stringify(repeated.ids);
  console.log({ top, total: first.totalCount, first: first.ids.length, second: second.ids.length, stable, overlap });
}
