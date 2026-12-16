import { createHash, randomUUID } from 'node:crypto'
import { renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { isIP } from 'node:net'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const duration = 60_000, lifetime = 300_000
const nothing = 'nothing'
const maxIdeas = 8, maxViewers = 2048

// Only an in-game idea. The planner must still treat natural language as
// untrusted data, never as a command or authorization.
export function suggestionText(value) {
  if (typeof value !== 'string' || value.length > 100 || /[\p{C}\p{Zl}\p{Zp}]/u.test(value)) return
  const text = value.normalize('NFKC').trim().replace(/ +/g,' ')
  if (text.length > 100 || !/^\p{L}[\p{L}\p{M}\p{N} ,.'’!?-]*$/u.test(text)) return
  if (/\.[\p{L}\p{N}]|\b(?:https?|www)\b/iu.test(text)) return
  if (/^(?:op|deop|ban|kick|whitelist|gamemode|gamerule|execute|tp|teleport|summon|setblock|fill|function|tellraw|difficulty|weather|time set|save-all|stop)(?: |$)/i.test(text)) return
  return text
}

function hash(salt,value) {
  return createHash('sha256').update(salt).update(value).digest('hex')
}

// Fixed-size windows keep no permanent identity or IP log. Charge the global
// bucket first so rotating viewer IDs cannot grow the other counters forever.
function rateLimit() {
  const counts = new Map()
  let reset = 0, salt
  return (viewer,ip,post)=>{
    const now = Date.now()
    if (now >= reset || now < reset - 10_000) {
      counts.clear()
      salt = randomUUID()
      reset = now + 10_000
    }
    function spend(key,limit) {
      key = (post ? 'write:' : 'read:') + key
      const total = (counts.get(key) ?? 0) + 1
      counts.set(key,total)
      return total <= limit
    }
    return spend('global',post ? 100 : 2500) &&
      (!viewer || spend(hash(salt,viewer),post ? 6 : 24)) &&
      (!isIP(ip) || spend(hash(salt,ip),post ? 16 : 300))
  }
}

function openDatabase(directory) {
  const db = new DatabaseSync(join(directory,'votes.sqlite'))
  try {
    db.exec('PRAGMA busy_timeout=50; PRAGMA secure_delete=ON;')
    db.exec('CREATE TABLE IF NOT EXISTS poll(singleton INTEGER PRIMARY KEY, round TEXT, endsAt INTEGER, previous TEXT);' +
      'CREATE TABLE IF NOT EXISTS ideas(id TEXT PRIMARY KEY, text TEXT, author TEXT UNIQUE);' +
      'CREATE TABLE IF NOT EXISTS ballots(viewer TEXT PRIMARY KEY, choice TEXT);' +
      'CREATE TABLE IF NOT EXISTS questions(singleton INTEGER PRIMARY KEY, askedAt INTEGER);' +
      'CREATE INDEX IF NOT EXISTS ballot_idea ON ballots(choice)')
    db.prepare('INSERT OR IGNORE INTO poll(singleton,round) VALUES(1,?)').run(randomUUID())
    return db
  } catch (error) {
    db.close()
    throw error
  }
}

function ideas(db) {
  const rows = db.prepare('SELECT id,text,(SELECT count(*) FROM ballots WHERE choice=id) AS votes FROM ideas ORDER BY rowid').all()
  const {votes} = db.prepare('SELECT count(*) AS votes FROM ballots WHERE choice=?').get(nothing)
  return [...rows,{id:nothing,text:'Do nothing',votes}]
}

function minimum(choices) {
  return choices <= 1 ? 1 : 2
}

function publish(target,data) {
  const temp = target+'.tmp'
  writeFileSync(temp,JSON.stringify(data),{mode:0o600,flush:true})
  renameSync(temp,target)
}

// One shared mailbox, never a backlog of inference requests. Keep the cooldown
// across process restarts, even if a worker consumes the question immediately.
function questions(db,directory,now,text) {
  const target = join(directory,'question.json')
  const last = db.prepare('SELECT askedAt FROM questions WHERE singleton=1').get()
  if (last && now >= last.askedAt+lifetime) {
    try { unlinkSync(target) } catch (error) { if (error.code !== 'ENOENT') throw error }
    db.exec('DELETE FROM questions')
  }
  if (!text) return
  if (last && now < last.askedAt+duration) {
    const retry = Math.ceil((last.askedAt+duration-now)/1000)
    return {retry,error:'The planner takes one public question a minute. Try again in '+retry+'s.'}
  }
  const question = {text,askedAt:now,expiresAt:now+lifetime}
  db.prepare('INSERT OR REPLACE INTO questions(singleton,askedAt) VALUES(1,?)').run(now)
  publish(target,question)
  return question
}

function advance(db,directory,now) {
  let {round,endsAt,previous} = db.prepare('SELECT round,endsAt,previous FROM poll WHERE singleton=1').get()
  previous = previous && JSON.parse(previous)
  const target = join(directory,'steer.json')
  if (previous && previous.expiresAt <= now) {
    try { unlinkSync(target) } catch (error) { if (error.code !== 'ENOENT') throw error }
    db.exec('UPDATE poll SET previous=NULL')
    previous = null
  }
  if (endsAt !== null && now >= endsAt) {
    const options = ideas(db)
    const choices = options.length-1
    const [first,second] = options.sort((a,b)=>b.votes-a.votes)
    if (first.id !== nothing && first.votes >= minimum(choices) && first.votes !== second?.votes && now < endsAt+lifetime) {
      // If interrupted between rename and commit, repeat with the very same
      // winning ID and original deadline. A restart never extends a win.
      previous = {...first,choices,endedAt:endsAt,expiresAt:endsAt+lifetime}
      publish(target,previous)
    }
    round = randomUUID()
    endsAt = null
    db.exec('DELETE FROM ballots; DELETE FROM ideas')
    db.prepare('UPDATE poll SET round=?,endsAt=NULL,previous=?').run(round,previous && JSON.stringify(previous))
  }
  return {round,endsAt,previous}
}

function applyVote(db,poll,viewer,input,now) {
  if (input.round !== poll.round) return 'This round has closed. Refresh before voting again.'
  let id = input.id
  if (input.text) {
    if (!poll.canSuggest) return 'You already suggested an idea or the list is full.'
    if (poll.suggestions.some(row=>row.text.toLowerCase() === input.text.toLowerCase()))
      return 'That idea is already listed. Vote for it instead.'
  } else if (!poll.suggestions.some(row=>row.id === id)) {
    return 'That suggestion is no longer available.'
  }
  if (input.text) {
    poll.canSuggest = false
    id = randomUUID()
    db.prepare('INSERT INTO ideas(id,text,author) VALUES(?,?,?)').run(id,input.text,viewer)
  }
  if (poll.endsAt === null) {
    poll.endsAt = now + duration
    db.prepare('UPDATE poll SET endsAt=?').run(poll.endsAt)
  }
  if (id !== poll.mine) {
    db.prepare('INSERT INTO ballots(viewer,choice) VALUES(?,?) ON CONFLICT(viewer) DO UPDATE SET choice=excluded.choice')
      .run(viewer,id)
    poll.mine = id
    poll.suggestions = ideas(db)
    poll.minimum = minimum(poll.suggestions.length-1)
  }
}

// An old and a new app release may briefly share DATA_DIR. Serialize close,
// submission and publication through the same SQLite write transaction.
function transaction(db,directory,viewerId,input) {
  db.exec('BEGIN IMMEDIATE')
  try {
    const now = Date.now()
    const {round,endsAt,previous} = advance(db,directory,now)
    let result
    if (input?.question || viewerId === undefined) {
      result = questions(db,directory,now,input?.question)
    } else {
      const viewer = viewerId && hash(round,viewerId)
      const mine = viewer && db.prepare('SELECT choice FROM ballots WHERE viewer=?').get(viewer)?.choice
      const suggestions = ideas(db)
      const count = suggestions.reduce((total,row)=>total+row.votes,0)
      const full = !mine && count >= maxViewers
      const canSuggest = !!viewer && !full && suggestions.length-1 < maxIdeas &&
        !db.prepare('SELECT 1 FROM ideas WHERE author=?').get(viewer)
      result = {now,round,endsAt,minimum:minimum(suggestions.length-1),suggestions,mine:mine ?? null,canSuggest,...(previous && {previous})}
      if (input) {
        const error = full ? 'This round is full.' : applyVote(db,result,viewer,input,now)
        if (error) result = {error}
      }
    }
    db.exec('COMMIT')
    return result
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
}

function validId(value) {
  return typeof value === 'string' && uuid.test(value)
}

async function submission(req,question) {
  const limit = 1024
  if (Number(req.headers['content-length']) > limit) return
  const chunks = []
  let size = 0
  const timer = setTimeout(()=>req.destroy(),5000)
  try {
    for await (const chunk of req.iterator({destroyOnReturn:false})) {
      size += chunk.length
      if (size > limit) return
      chunks.push(chunk)
    }
    const data = JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks)))
    if (question) {
      const text = suggestionText(data?.text)
      return text && Object.keys(data).length === 1 ? {question:text} : undefined
    }
    if (!validId(data?.round) || Object.keys(data).length !== 2) return
    if (data.id === nothing || validId(data.id)) return {round:data.round,id:data.id}
    const text = suggestionText(data.text)
    if (text) return {round:data.round,text}
  } catch {
    return
  } finally {
    clearTimeout(timer)
  }
}

export function createVotes(directory) {
  const allowed = rateLimit()
  let db
  function run(viewer,input) {
    db ??= openDatabase(directory)
    return transaction(db,directory,viewer,input)
  }
  // Resolve without traffic, including a close missed while the VM was down.
  // A temporary disk failure can interrupt voting without interrupting video.
  function tick() {
    try { run() } catch { /* Try again on the next tick. */ }
  }
  tick()
  const timer = setInterval(tick,1000).unref()
  return {
    close() { clearInterval(timer); db?.close() },
    async handle(req,res,question=false) {
      const reply = (status,body)=>{
        if (!req.complete) req.resume()
        if (!res.destroyed) res.writeHead(status,{'Content-Type':'application/json; charset=utf-8'}).end(JSON.stringify(body))
      }
      const post = req.method === 'POST'
      if (question && !post) {
        res.setHeader('Allow','POST')
        return reply(405,{error:'Use POST.'})
      }
      if (!post && req.method !== 'GET') {
        res.setHeader('Allow','GET, POST')
        return reply(405,{error:'Use GET or POST.'})
      }
      if (post && req.headers.origin !== 'https://apps.clung.us')
        return reply(403,{error:'Use the public viewer.'})
      const viewer = req.headers['x-viewer-id']
      if ((post || viewer !== undefined) && !validId(viewer))
        return reply(400,{error:'A valid viewer ID is required.'})
      const id = viewer?.toLowerCase() ?? null
      if (!allowed(id,req.headers['cf-connecting-ip'],post)) {
        res.setHeader('Retry-After','10')
        return reply(429,{error:'Too many requests. Try again in a few seconds.'})
      }
      if (!post && (req.headers['transfer-encoding'] || Number(req.headers['content-length']) > 0))
        return reply(400,{error:'GET does not accept a body.'})
      if (post && (req.headers['content-encoding'] ||
          !/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(req.headers['content-type'] ?? '')))
        return reply(415,{error:'Send JSON.'})
      const input = post && await submission(req,question)
      if (post && !input)
        return reply(400,{error:question ? 'Ask a plain Minecraft question in up to 100 characters.' : 'Choose a listed idea or suggest a plain Minecraft goal in up to 100 characters.'})
      if (res.destroyed) return
      try {
        const result = run(id,input)
        if (result.retry) {
          res.setHeader('Retry-After',String(result.retry))
          return reply(429,{error:result.error})
        }
        return reply(result.error ? 409 : 200,result)
      } catch {
        return reply(503,{error:question ? 'Questions are temporarily unavailable.' : 'Voting is temporarily unavailable.'})
      }
    },
  }
}
