import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import type { Pool, PoolClient } from 'pg'
import { legacyBucketSql } from './legacy.js'

// minishlab/potion-base-8M, pinned by the Linux release packager. Rows use
// normalized mean WordPiece embeddings. Changing the encoder requires a new key.
const encoderId = 'potion-8m-bf8b056-v1'
const dims = 256
export const semanticSchema = `
  CREATE TABLE IF NOT EXISTS clungus_recall_vectors (
    encoder text NOT NULL, room_id text NOT NULL, seq integer NOT NULL,
    signature bit(256) NOT NULL, vector bytea NOT NULL,
    PRIMARY KEY (encoder, room_id, seq)
  );`

interface Model { vocab: Record<string, number>; weights: Float32Array }
let loaded: Promise<Model | undefined> | undefined

function loadModel(): Promise<Model | undefined> {
  if (!loaded) loaded = (async () => {
    const dir = process.env.CLUNGUS_EMBEDDING_DIR || resolve('config/embeddings')
    try {
      const [tensor, tokenizer] = await Promise.all([
        readFile(resolve(dir, 'model.safetensors')), readFile(resolve(dir, 'tokenizer.json'), 'utf8'),
      ])
      const offset = 8 + Number(tensor.readBigUInt64LE(0))
      const { embeddings } = JSON.parse(tensor.toString('utf8', 8, offset))
      const { model } = JSON.parse(tokenizer)
      if (embeddings.dtype !== 'F32' || embeddings.shape[1] !== dims || model.type !== 'WordPiece'
        || embeddings.shape[0] !== Object.keys(model.vocab).length
        || tensor.length - offset !== embeddings.shape[0] * dims * 4) throw Error('Unexpected embedding model')
      return { vocab: model.vocab, weights: new Float32Array(tensor.buffer, tensor.byteOffset + offset, (tensor.length - offset) / 4) }
    } catch (error) {
      console.warn('Semantic recall unavailable; keyword recall remains active.', (error as Error).message)
      return undefined
    }
  })()
  return loaded
}

function embed(model: Model, text: string): Float32Array {
  const result = new Float32Array(dims)
  const words = text.slice(0, 8192).toLowerCase().normalize('NFD').replace(/\p{M}/gu, '')
    .replace(/(\p{Script=Han})/gu, ' $1 ').match(/[\p{L}\p{N}]+|[^\s\p{C}]/gu) ?? []
  let count = 0
  for (const word of words) {
    if (count >= 512) break
    if (word.length > 100) continue
    const ids: number[] = []
    let start = 0
    while (start < word.length) {
      let end = word.length
      for (; end > start; end--) {
        const piece = (start ? '##' : '') + word.slice(start, end)
        if (Object.hasOwn(model.vocab, piece)) { ids.push(model.vocab[piece]!); break }
      }
      if (end === start) break
      start = end
    }
    if (start !== word.length) continue
    for (const id of ids) {
      for (let j = 0; j < dims; j++) result[j] = result[j]! + model.weights[id * dims + j]!
      count++
    }
  }
  let magnitude = 0
  for (const value of result) magnitude += value * value
  if (magnitude) {
    const scale = 1 / Math.sqrt(magnitude)
    for (let j = 0; j < dims; j++) result[j] = result[j]! * scale
  }
  return result
}

function signature(values: Float32Array) { return Array.from(values, v => v > 0 ? '1' : '0').join('') }

// Rank sign fingerprints in Postgres; rerank the shortlist by cosine on the
// compact int8 vectors. All filtering happens before either ranking step.
export async function semanticMatches(db: PoolClient, roomIds: string[], query: string, limit: number,
  before?: {roomId: string; seq: number}): Promise<{room_id: string; seq: number; score: number}[]> {
  if (!roomIds.length || !query.trim() || limit <= 0) return []
  const model = await loadModel()
  if (!model) return []
  const q = embed(model, query)
  if (!q.some(Boolean)) return []
  const { rows } = await db.query<{room_id:string; seq:number; vector:Buffer}>(`
    SELECT v.room_id, v.seq, v.vector FROM clungus_recall_vectors v
    WHERE encoder=$1 AND room_id=ANY($2::text[]) AND (room_id IS DISTINCT FROM $3 OR seq < $4)
      AND (v.room_id NOT LIKE 'archive:%' OR EXISTS (SELECT 1 FROM clungus_archive_sources m
        WHERE m.seq=v.seq AND v.room_id='archive:'||${legacyBucketSql("m")}))
    ORDER BY bit_count(signature # $5::bit(256)), room_id, seq DESC LIMIT $6`,
    [encoderId, roomIds, before?.roomId ?? null, before?.seq ?? null, signature(q), Math.max(48, limit * 8)])
  return rows.map(({room_id, seq, vector}) => {
    let dot = 0, norm = 0
    for (let i = 0; i < dims; i++) {
      const v = vector.readInt8(i)
      dot += q[i]! * v
      norm += v * v
    }
    return {room_id, seq, score: norm ? dot / Math.sqrt(norm) : 0}
  }).filter(hit => hit.score >= 0.46).sort((a,b) => b.score-a.score).slice(0, limit)
}

export async function indexSemanticBatch(pool: Pool, archive = false): Promise<number> {
  const model = await loadModel()
  if (!model) return 0
  const source = archive
    ? `SELECT 'archive:'||${legacyBucketSql()} AS room_id, seq, content FROM clungus_archive_sources`
    : 'SELECT room_id, seq, content FROM clungus_events'
  const { rows } = await pool.query<{room_id:string;seq:number;content:string}>(`
    SELECT s.room_id,s.seq,left(s.content,8192) AS content FROM (${source}) s
    WHERE NOT EXISTS (SELECT 1 FROM clungus_recall_vectors v
      WHERE v.encoder=$1 AND v.room_id=s.room_id AND v.seq=s.seq)
    ORDER BY s.seq DESC, s.room_id LIMIT 128`, [encoderId])
  if (!rows.length) return 0
  const signatures: string[] = [], vectors: string[] = []
  for (const row of rows) {
    const v = embed(model, row.content)
    const peak = Math.max(...v.map(Math.abs)) || 1
    signatures.push(signature(v))
    vectors.push(Buffer.from(Int8Array.from(v, x => Math.round(x * 127 / peak)).buffer).toString('hex'))
  }
  await pool.query(`INSERT INTO clungus_recall_vectors(encoder,room_id,seq,signature,vector)
    SELECT $1, id, seq, sig::bit(256), decode(vec,'hex')
    FROM unnest($2::text[], $3::integer[], $4::text[], $5::text[]) r(id,seq,sig,vec)
    ON CONFLICT DO NOTHING`, [encoderId, rows.map(r=>r.room_id), rows.map(r=>r.seq), signatures, vectors])
  return rows.length
}
