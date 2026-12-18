import type { JsonRecord } from './contracts.ts';
import { isRecord } from './contracts.ts';
import { evidenceScore } from './evidence.ts';
import { citationKnowledgeBaseId } from './normalize.ts';

/** 每库独立去重。旧快照只能恢复当前仍有权限的记录。 */
export function candidatePool(ids: ReadonlySet<string>, budget: number, history: JsonRecord[] = []) {
  const candidates = new Map<string, Map<string, JsonRecord>>();
  const restored = new WeakSet<JsonRecord>();
  let count = 0;
  function merge(libraryId: string, chunks: JsonRecord[]) {
    const batch = candidates.get(libraryId) ?? new Map<string, JsonRecord>();
    for (const chunk of chunks) {
      const key = JSON.stringify([chunk.document_id ?? chunk.documentId, chunk.chunk_id ?? chunk.chunkId ?? chunk.id ?? chunk,
        chunk.document_version ?? chunk.documentVersion ?? chunk.version ?? (isRecord(chunk.meta) ? chunk.meta.version : undefined)]);
      const old = batch.get(key);
      if (!old && count >= budget) { break; }
      if (!old) count++;
      if (old && restored.has(old)) restored.add(chunk);
      if (!old || evidenceScore(chunk.rank_score) > evidenceScore(old.rank_score)) batch.set(key, chunk);
    }
    candidates.set(libraryId, batch);
  }
  for (const chunk of history) {
    const library = citationKnowledgeBaseId(chunk);
    restored.add(chunk);
    if (ids.has(library)) merge(library, [chunk]);
  }
  const byLibrary = (id: string) => [...(candidates.get(id)?.values() ?? [])];
  return {
    merge, byLibrary, isNew: (chunk:JsonRecord) => !restored.has(chunk),
    all: () => [...ids].sort().flatMap(byLibrary),
    size: (id: string) => candidates.get(id)?.size ?? 0,
    get full() { return count >= budget; },
    get empty() { return count === 0; },
  };
}
