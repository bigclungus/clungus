import { createRequire } from 'node:module'
import { randomInt } from 'node:crypto'
import { openDb } from './db.mjs'

// The installer runs this once with read access to the archive. The web service only uses SQLite.
const { Client } = createRequire('/opt/clungus/current/package.json')('pg')
const pg = new Client({ connectionString: process.env.DATABASE_URL })
const db = openDb()
try {
  const count = db.prepare('SELECT count(*) AS n FROM examples').get().n
  if (count >= 100) process.exitCode = 0
  else {
    await pg.connect()
    const {rows} = await pg.query(`SELECT seq, channel_id AS channel, archive_bucket IS NOT NULL AS supplement,
      sender_name, historical_self, content, created_at, message_id FROM clungus_archive_sources
      WHERE channel_id ~ '^[0-9]{15,22}$' ORDER BY channel_id, archive_bucket NULLS FIRST, created_at,seq`)
    let thread, prior = []
    const buckets = new Map()
    const seen = new Set()
    for (const r of rows) {
      const key = r.channel + '/' + r.supplement
      if (key !== thread) { thread = key; prior = [] }
      const time = r.created_at.getTime()
      prior = prior.filter(p => time - p.time < 45*60_000).slice(-5)
      const value = r.content.trim()
      if (value && value.length <= 1800 && r.historical_self && prior.length && !prior.at(-1).self &&
          prior.every(p => p.text.length <= 1800) && !seen.has(value)) {
        const source = [key,r.seq].join('/')
        const context = prior.map(({time,self,name,text,id}) => ({time,self,name,text,id}))
        const bucket = r.channel + '/' + Math.floor(time / 3_600_000)
        if (!buckets.has(bucket)) buckets.set(bucket, [])
        buckets.get(bucket).push({ source, channel:r.channel, context, value })
        seen.add(value)
      }
      prior.push({time,self:r.historical_self,name:r.sender_name,text:value,id:r.message_id || 'archive:'+r.seq})
    }
    const pool = [...buckets.values()].map(group => group[randomInt(group.length)])
    const insert = db.prepare('INSERT OR IGNORE INTO examples(source,channel,context,original,original_first) VALUES (?,?,?,?,?)')
    db.exec('BEGIN IMMEDIATE')
    let n = count
    while (pool.length && n < 100) {
      const i = randomInt(pool.length)
      const item = pool[i]
      pool[i] = pool.at(-1)
      pool.pop()
      n += Number(insert.run(item.source,item.channel,JSON.stringify(item.context),item.value,randomInt(2)).changes)
    }
    db.exec('COMMIT')
    if (n < 100) throw Error('Insufficient eligible conversations: ' + n)
    console.log(n + ' archive comparisons seeded')
  }
} finally {
  await pg.end()
  db.close()
}

