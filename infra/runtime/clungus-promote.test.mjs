// Run on Linux with node --test infra/runtime/clungus-promote.test.mjs.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { supervisor, unpack } from './clungus-promote.mjs'

function setup(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(),'clungus-promotion-test-'))
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}))
  const base = '0'.repeat(64), basePath = path.join(root,base), units = path.join(root,'units')
  const archive = path.join(root,'candidate.tar'), store = path.join(root,'store')
  const tree = path.join(root,'source')
  const runtimes = path.join(tree,'dist/packages/runtime/src')
  fs.mkdirSync(runtimes,{recursive:true})
  fs.mkdirSync(units)
  fs.mkdirSync(basePath)
  const running = new Map([['worker',basePath],['gateway',basePath]])
  let rejectRevision
  const options = {base,basePath,units,archive,store,roles:()=>['worker','gateway'],reload:()=>{},sync:()=>{},
    healthy:(role,dir)=>running.get(role)===dir,
    restart:role=>{
      const file = path.join(units,'clungus-'+role+'.service.d/60-runtime-overlay.conf')
      const dir = fs.existsSync(file) ? fs.readFileSync(file,'utf8').split('WorkingDirectory=')[1].trim() : basePath
      if (rejectRevision && role==='gateway' && fs.readFileSync(path.join(dir,'REVISION'),'utf8').trim()===rejectRevision)
        throw new Error('gateway readiness fixture failed')
      running.set(role,dir)
    }}
  // Each command opens a fresh supervisor, as it would through a separate SSH connection.
  const cmd = (...args)=>supervisor(options)(...args)
  const candidate = char=>{
    const revision = char.repeat(40)
    for (const role of ['worker','gateway']) fs.writeFileSync(path.join(runtimes,role+'.js'),revision)
    execFileSync('tar',['--format=ustar','-cf',archive,'-C',tree,'dist'])
    const digest = createHash('sha256').update(fs.readFileSync(archive)).digest('hex')
    return {revision,digest,apply:()=>cmd('activate',revision,digest,base)}
  }
  return {root,base,basePath,units,archive,tree,store,cmd,candidate,running,reject:rev=>{rejectRevision=rev},options}
}

test('worker and gateway health, external canary, interruption, and explicit rollback',t=>{
  const {cmd,base,basePath,candidate,running,reject} = setup(t)
  const a = candidate('a')
  assert.equal(a.apply().pending,a.revision)
  assert.equal(cmd('confirm',a.revision).pending,null)
  const aDir = running.get('worker')
  assert.equal(fs.readFileSync(path.join(aDir,'REVISION'),'utf8').trim(),a.revision)
  assert.equal(running.get('gateway'),aDir)
  const b = candidate('b')
  reject(b.revision)
  assert.throws(b.apply,/previous runtime restored/)
  assert.equal(cmd('status').active,a.revision)
  assert.equal(running.get('worker'),aDir)
  assert.equal(running.get('gateway'),aDir)
  reject(undefined)
  b.apply()
  assert.throws(()=>cmd('rollback',a.revision))
  // External canary rejects a process-healthy candidate.
  assert.equal(cmd('rollback',b.revision).active,a.revision)
  assert.equal(running.get('worker'),aDir)
  b.apply()
  // Host crashed between activation and confirmation.
  assert.equal(cmd('reconcile',base).active,a.revision)
  b.apply()
  assert.equal(cmd('confirm',b.revision).previous,a.revision)
  assert.equal(cmd('rollback',b.revision).active,a.revision)
  cmd('suspend',base)
  assert.equal(cmd('reconcile',base).active,a.revision)
  assert.equal(cmd('rollback',a.revision).active,null)
  assert.equal(running.get('gateway'),basePath)
})

test('candidate payload contains regular dist files only and is bound to the checked digest',t=>{
  const {root,tree,archive,candidate}=setup(t)
  const a=candidate('a')
  const out=()=>fs.mkdtempSync(path.join(root,'out-'))
  assert.throws(()=>unpack(archive,out(),'1'.repeat(64)),/digest mismatch/)
  const valid=fs.readFileSync(archive)
  const check = (name,type) => {
    const bad=Buffer.from(valid)
    bad.fill(0,0,100)
    bad.write(name,0,100)
    bad[156]=type.charCodeAt(0)
    bad.fill(32,148,156)
    const sum=bad.subarray(0,512).reduce((total,n)=>total+n,0)
    bad.write(sum.toString(8).padStart(6,'0')+'\0 ',148,'ascii')
    fs.writeFileSync(archive,bad)
    const digest=createHash('sha256').update(bad).digest('hex')
    assert.throws(()=>unpack(archive,out(),digest))
  }
  check('../escape','5')
  check('dist/../escape','5')
  check('dist/link','2')
  check('dist/link','1')
  check('dist/pax','x')
  fs.writeFileSync(archive,valid)
  fs.symlinkSync(archive,path.join(tree,'archive-link'))
  assert.throws(()=>unpack(path.join(tree,'archive-link'),out(),a.digest))
  const longDirectory='dist/'+'a'.repeat(155)+'/'+'b'.repeat(155)
  fs.mkdirSync(path.join(tree,longDirectory),{recursive:true})
  fs.writeFileSync(path.join(tree,longDirectory,'test'),'long')
  execFileSync('tar',['--format=gnu','-cf',archive,'-C',tree,'dist'])
  const dest=out()
  unpack(archive,dest,createHash('sha256').update(fs.readFileSync(archive)).digest('hex'))
  assert.equal(fs.readFileSync(path.join(dest,longDirectory,'test'),'utf8'),'long')
})
