import fs from 'node:fs'
import path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import assert from 'node:assert/strict'

const sha = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
const rev = value => typeof value === 'string' && /^[a-f0-9]{40}$/.test(value)
const maximumTar = 1024 ** 3
const maximumEntries = 100000

function flushDirectory(dir) {
  const fd = fs.openSync(dir,'r')
  try { fs.fsyncSync(fd) } finally { fs.closeSync(fd) }
}

function replace(file, contents) {
  const temp = file + '.new-' + randomUUID()
  const fd = fs.openSync(temp,'wx',0o644)
  try {
    fs.writeFileSync(fd,contents)
    fs.fsyncSync(fd)
  } finally { fs.closeSync(fd) }
  fs.renameSync(temp,file)
  flushDirectory(path.dirname(file))
}

function field(header, offset, length) {
  const b = header.subarray(offset,offset+length)
  const zero = b.indexOf(0)
  return new TextDecoder('utf-8',{fatal:true}).decode(zero < 0 ? b : b.subarray(0,zero))
}

function octal(header, offset, length) {
  const value = field(header,offset,length).trim()
  assert.match(value,/^[0-7]+$/,'Invalid tar number')
  return Number.parseInt(value,8)
}

// Interpret only file and directory records. Do not pass an agent-built tar to
// a root tar process or honor its owners, modes, links, sparse maps or pax fields.
export function unpack(archive, destination, expectedSha) {
  assert.ok(sha(expectedSha))
  const fd = fs.openSync(archive, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK)
  const hash = createHash('sha256')
  const chunk = Buffer.alloc(128*1024)
  try {
    const stat = fs.fstatSync(fd)
    assert.ok(stat.isFile() && stat.size >= 1024 && stat.size <= maximumTar && stat.size % 512 === 0,'Invalid archive size')
    let left = stat.size
    function read(buffer, count) {
      assert.ok(count <= left,'Truncated archive')
      let used = 0
      while (used < count) {
        const size = fs.readSync(fd,buffer,used,count-used,null)
        assert.ok(size,'Unexpected end of archive')
        used += size
      }
      left -= count
      hash.update(buffer.subarray(0,count))
    }
    const header = Buffer.alloc(512)
    let longName, records = 0
    for (;;) {
      read(header,512)
      if (header.every(n=>n===0)) {
        assert.ok(!longName && left >= 512,'Incomplete end of archive')
        while (left) {
          const count = Math.min(left,chunk.length)
          read(chunk,count)
          assert.ok(chunk.subarray(0,count).every(n=>n===0),'Unexpected trailing tar record')
        }
        break
      }
      assert.ok(++records <= maximumEntries,'Too many tar records')
      assert.equal(header.toString('ascii',257,262),'ustar','Expected a plain GNU or USTAR tar')
      const checksum = header.reduce((sum,c,i)=>sum+(i>=148 && i<156 ? 32 : c),0)
      assert.equal(checksum,octal(header,148,8),'Invalid tar header checksum')
      const size = octal(header,124,12)
      const type = header[156]
      if (type === 76) { // GNU LongLink name for the following member
        assert.ok(!longName && size > 1 && size <= 4096,'Invalid long name')
        read(chunk,size)
        assert.equal(chunk[size-1],0,'Unterminated long name')
        longName = new TextDecoder('utf-8',{fatal:true}).decode(chunk.subarray(0,size-1))
      } else {
        assert.ok([0,48,53].includes(type),'Only regular files and directories are permitted')
        const prefix = header[262] === 0 ? field(header,345,155) : ''
        const name = (longName ?? ((prefix ? prefix+'/' : '')+field(header,0,100))).replace(/\/$/,'')
        longName = undefined
        const parts = name.split('/')
        assert.ok(parts[0]==='dist' && parts.every(p=>p && p!=='.' && p!=='..' && !/[\\\x00-\x1f\x7f]/u.test(p)), 'Invalid archive path')
        const target = path.join(destination,...parts)
        if (type === 53) {
          assert.equal(size,0,'Directory has payload')
          fs.mkdirSync(target,{recursive:true,mode:0o755})
        } else {
          assert.ok(parts.length > 1,'dist must be a directory')
          fs.mkdirSync(path.dirname(target),{recursive:true,mode:0o755})
          const mode = (octal(header,100,8) & 0o111) ? 0o755 : 0o644
          const out = fs.openSync(target,'wx',mode)
          try {
            for (let remaining=size;remaining;) {
              const count = Math.min(chunk.length,remaining)
              read(chunk,count)
              fs.writeFileSync(out,chunk.subarray(0,count))
              remaining -= count
            }
          } finally { fs.closeSync(out) }
        }
      }
      read(chunk,(512-size%512)%512)
    }
    assert.equal(hash.digest('hex'),expectedSha,'Candidate archive digest mismatch')
  } finally { fs.closeSync(fd) }
}

function pair(value) {
  return value===null || (value && rev(value.revision) && sha(value.digest))
}

export function supervisor({store,units,base,basePath,archive,roles,restart,healthy,reload,sync}) {
  assert.ok(sha(base),'Operator base is not a release digest')
  fs.mkdirSync(store,{recursive:true,mode:0o755})
  const journal = path.join(store,'state.json')
  const fresh = () => ({base,active:null,previous:null,pending:false,restoring:false})
  let state = fs.existsSync(journal) ? JSON.parse(fs.readFileSync(journal,'utf8')) : fresh()
  assert.ok(sha(state.base) && pair(state.active) && pair(state.previous) && typeof state.pending==='boolean' &&
    typeof state.restoring==='boolean','Invalid runtime state journal')
  const save = next => {
    replace(journal,JSON.stringify(next)+'\n')
    state = next
  }
  function status() {
    return {base:state.base,operatorBase:base,active:state.active?.revision??null,previous:state.previous?.revision??null,
      pending: state.pending ? state.active.revision : null,restoring:state.restoring}
  }
  const builds = path.join(store,'builds')
  const location = target => target ? path.join(builds,base+'-'+target.revision+'-'+target.digest) : basePath
  function collect() {
    if (!fs.existsSync(builds)) return
    const keep = new Set([state.active,state.previous].filter(Boolean).map(t=>location(t)))
    for (const entry of fs.readdirSync(builds,{withFileTypes:true})) {
      if (!entry.isDirectory() || !/^(?:[0-9a-f]{64}-[0-9a-f]{40}-[0-9a-f]{64}|\.stage-[A-Za-z0-9]{6})$/.test(entry.name)) continue
      const dir = path.join(builds,entry.name)
      if (!keep.has(dir)) fs.rmSync(dir,{recursive:true})
    }
  }
  function prepare(target) {
    const dir = location(target)
    if (fs.existsSync(dir)) return
    fs.mkdirSync(builds,{recursive:true,mode:0o755})
    const stage = fs.mkdtempSync(path.join(builds,'.stage-'))
    try {
      unpack(archive,stage,target.digest)
      for (const role of ['worker','gateway']) {
        assert.ok(fs.statSync(path.join(stage,'dist/packages/runtime/src/'+role+'.js')).isFile(),role+' entry point missing')
      }
      // The overlay inherits operator dependencies and non-code assets. The tar
      // parser admits only dist/, so it cannot populate any of these paths.
      for (const name of ['bin','node_modules','config','docs','infra','README.md','package.json','NODE_VERSION','pnpm-lock.yaml']) {
        const original = path.join(basePath,name)
        if (fs.existsSync(original)) fs.symlinkSync(original,path.join(stage,name))
      }
      fs.writeFileSync(path.join(stage,'REVISION'),target.revision+'\n',{mode:0o644})
      fs.chmodSync(stage,0o755)
      sync(stage)
      fs.renameSync(stage,dir)
      flushDirectory(builds)
    } finally { fs.rmSync(stage,{recursive:true,force:true}) }
  }

  function project(target,run=true) {
    const dir = location(target)
    if (target) assert.ok(fs.statSync(dir).isDirectory(),'Candidate directory missing')
    let changed = false
    // Clear stale gateway overrides even if the operator disables that role.
    for (const role of ['worker','gateway']) {
      const folder = path.join(units,'clungus-'+role+'.service.d')
      const file = path.join(folder,'60-runtime-overlay.conf')
      if (target) {
        const contents = '[Service]\nWorkingDirectory='+dir+'\n'
        if (fs.existsSync(file) && fs.readFileSync(file,'utf8')===contents) continue
        fs.mkdirSync(folder,{recursive:true,mode:0o755})
        replace(file,contents)
      } else {
        if (!fs.existsSync(file)) continue
        fs.unlinkSync(file)
        flushDirectory(folder)
      }
      changed = true
    }
    // A previous process may have died after writing a drop-in but before
    // daemon-reload. Reload even when projection files already match.
    reload()
    if (run) for (const role of roles()) {
      if (!changed && healthy(role,dir)) continue
      restart(role)
      assert.ok(healthy(role,dir),role+' readiness failed for '+dir)
    }
  }
  function restore() {
    if (!state.restoring) save({...state,restoring:true})
    project(state.previous)
    save({...fresh(),active:state.previous})
    collect()
  }
  return function command(action,...args) {
    if (action==='status' && args.length===0) return status()
    if (action==='reconcile' && args.length===1 && args[0]===base) {
      if (state.base!==base) {
        project(null)
        save(fresh())
      } else if (state.pending || state.restoring) restore()
      else project(state.active)
      collect()
      return status()
    }
    assert.equal(state.base,base,'Reconcile the changed operator base first')
    if (action==='suspend' && args.length===1 && args[0]===base) {
      project(null,false)
      return status()
    }
    if (action==='rollback' && args.length===1 && rev(args[0]) && args[0]===state.active?.revision) {
      restore()
      return status()
    }
    assert.ok(!state.restoring,'Finish interrupted rollback first')
    if (action==='confirm' && args.length===1 && rev(args[0]) && args[0]===state.active?.revision) {
      for (const role of roles()) assert.ok(healthy(role,location(state.active)),role+' is unhealthy')
      if (state.pending) save({...state,pending:false})
      collect()
      return status()
    }
    assert.ok(action==='activate' && args.length===3,'Invalid command or stale expected revision')
    const [revision,digest,expectedBase] = args
    assert.ok(rev(revision) && sha(digest) && expectedBase===base,'Invalid candidate identity or stale base')
    if (state.active?.revision===revision) {
      assert.equal(state.active.digest,digest,'Revision already active with different contents')
      project(state.active)
      return status()
    }
    assert.ok(!state.pending,'Another candidate is awaiting confirmation')
    const target = {revision,digest}
    prepare(target)
    save({base,active:target,previous:state.active,pending:true,restoring:false})
    try { project(target) } catch (e) {
      restore()
      throw new Error('Candidate readiness failed; previous runtime restored. '+e.message)
    }
    return status()
  }
}

if (process.argv[1]===fileURLToPath(import.meta.url)) {
  try {
    assert.equal(process.getuid(),0,'Operator access required')
    process.umask(0o022)
    const systemctl = (...args) => execFileSync('/usr/bin/systemctl',args,{encoding:'utf8',timeout:275000}).trim()
    const basePath = fs.realpathSync('/opt/clungus/current')
    const store = '/var/lib/clungus/runtime-releases'
    for (const dir of ['/var/lib/clungus',store]) {
      if (!fs.existsSync(dir)) continue
      const st = fs.lstatSync(dir)
      assert.ok(st.uid===0 && !(st.mode&0o022) && st.isDirectory(),'Untrusted deployment directory '+dir)
    }
    const run = supervisor({
      store,units:'/etc/systemd/system',base:path.basename(basePath),basePath,
      archive:'/var/lib/clungus/operator-candidates/candidate.tar',
      sync:dir=>execFileSync('/usr/bin/sync',['-f',dir]),
      roles:()=>{
        const required = systemctl('show','--property=Requires','--value','clungus.target').split(/\s+/)
        assert.ok(required.includes('clungus-worker.service'),'Unexpected Clungus service target')
        return required.includes('clungus-gateway.service') ? ['worker','gateway'] : ['worker']
      },
      reload:()=>systemctl('daemon-reload'),
      restart:role=>{
        const unit = 'clungus-'+role+'.service'
        systemctl('reset-failed',unit)
        systemctl('--job-mode=ignore-dependencies','restart',unit)
      },
      healthy:(role,dir)=>{
        const unit = 'clungus-'+role+'.service'
        if (systemctl('show','--property=ActiveState','--value',unit)!=='active') return false
        const pid = systemctl('show','--property=MainPID','--value',unit)
        if (!/^[1-9][0-9]*$/.test(pid)) return false
        try {
          return fs.realpathSync('/proc/'+pid+'/cwd')===dir && fs.realpathSync('/proc/'+pid+'/exe')===path.join(basePath,'bin/node')
        } catch { return false }
      },
    })
    console.log(JSON.stringify(run(...process.argv.slice(2))))
  } catch(e) { console.error(e.message); process.exitCode=1 }
}
