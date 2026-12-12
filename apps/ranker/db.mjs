import { DatabaseSync } from 'node:sqlite'

export function openDb() {
  const db = new DatabaseSync(process.env.RANK_DB || '/var/lib/clungus/ranker/data/rank.sqlite')
  db.exec("PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000; PRAGMA synchronous=FULL")
  db.exec(`CREATE TABLE IF NOT EXISTS examples (
    id INTEGER PRIMARY KEY, source TEXT UNIQUE NOT NULL, channel TEXT NOT NULL, context TEXT NOT NULL,
    original TEXT NOT NULL, generated TEXT, generation TEXT, original_first INTEGER NOT NULL,
    choice TEXT CHECK(choice IN ('a','b','neither','rewrite','skip')), rewrite TEXT, mode TEXT, voted_at INTEGER
  )`)
  return db
}

