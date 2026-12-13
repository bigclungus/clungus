import { randomUUID } from 'node:crypto'
import { link, mkdir, readFile, readdir, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { Context } from '@temporalio/activity'
import type { Pool } from 'pg'
import { pacificDate } from '../../core/src/haiku.js'
import { inferOnBackend } from '../../harness/src/index.js'
import type { createInferenceScheduler } from '../../harness/src/inference.js'
import { assertAllowed } from '../../operator/src/control.js'

const datedFile=/^\d{4}-\d{2}-\d{2}\.json$/

function poem(text:string) {
  const lines=text.trim().replace(/^```(?:text)?\s*\n|\n```$/g,'').split(/\r?\n/).map(line=>line.trim())
  if (lines.length!==3 || lines.some(line=>!line || [...line].length>96))
    throw new Error('Haiku generation must return exactly three short lines.')
  return lines
}

export function haikuActivities(control:Pool,schedule:ReturnType<typeof createInferenceScheduler>,
  directory='/var/lib/clungus/apps/data/clungus/haikus') {
  async function read(name:string) {
    try { return JSON.parse(await readFile(join(directory,name),'utf8')).lines.join('\n') as string }
    catch (error) { if ((error as NodeJS.ErrnoException).code==='ENOENT') return null; throw error }
  }
  function filename(date:string) {
    const name=date+'.json'
    if (!datedFile.test(name)) throw new Error('Expected a YYYY-MM-DD haiku date.')
    return name
  }
  return {
    async generateHaiku(date=pacificDate(new Date())) {
      const ctx=Context.current()
      const beat=setInterval(()=>ctx.heartbeat(),3000)
      const signal=AbortSignal.any([ctx.cancellationSignal,AbortSignal.timeout(150_000)])
      try {
        await assertAllowed(control,'scheduled')
        const existing=await read(filename(date))
        if (existing) return existing
        const files=await readdir(directory).catch((error:NodeJS.ErrnoException)=>{
          if (error.code==='ENOENT') return []
          throw error
        })
        const previous=files.filter(name=>datedFile.test(name) && name<filename(date)).sort().at(-1)
        const prior=previous ? await read(previous) : null
        const step=await schedule('job',signal,(backend,abort)=>inferOnBackend(backend,{
          kind:'job',tools:[],messages:[
            {role:'system',content:'You are Clungus writing a daily haiku for your website. Write exactly three lines in English, with 5, 7 and 5 syllables. Use concrete images. Output the poem only.'},
            {role:'user',content:'Write a fresh haiku for '+date+(prior ? '. Use a different image from this previous poem:\n'+prior : '.')},
          ],
        },abort))
        return poem(step.text).join('\n')
      } finally {clearInterval(beat)}
    },
    async publishHaiku(text:string,date=pacificDate(new Date())) {
      await assertAllowed(control,'scheduled')
      const name=filename(date), lines=poem(text)
      await mkdir(directory,{recursive:true,mode:0o700})
      const tmp=join(directory,'.'+randomUUID())
      try {
        await writeFile(tmp,JSON.stringify({date,lines})+'\n',{flag:'wx',mode:0o600})
        Context.current().cancellationSignal.throwIfAborted()
        // A dated artifact is immutable. A retry can confirm the same publication.
        try {await link(tmp,join(directory,name))}
        catch (error) {if ((error as NodeJS.ErrnoException).code!=='EEXIST') throw error}
        const published=await read(name)
        if (!published) throw new Error('Cannot read the published haiku.')
        return published
      } finally {await unlink(tmp).catch((error:NodeJS.ErrnoException)=>{if(error.code!=='ENOENT') throw error})}
    },
  }
}
