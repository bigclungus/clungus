#!/usr/bin/env node
// Routine maintenance for the Clungus VM. Safe, bounded bookkeeping only:
// stale release archives, dead app snapshots/units/data, workspace scratch and
// verification of live routes and registered schedules. No service, database
// or identity changes happen here.
import { execFileSync } from 'node:child_process'
import { existsSync, lstatSync, readdirSync, readFileSync, rmSync, statSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'

const root = process.env.CLUNGUS_MAINTENANCE_ROOT || '/var/lib/clungus'
const dryRun = process.argv.includes('--dry-run')
const hour = 3_600_000
const now = Date.now()
const expectedSchedules = ['clungus-dreams', 'clungus-maintenance', 'haiku-daily']
const receipt = {
  dryRun,
  inbox: { removed: 0, freedBytes: 0, kept: [] },
  scratch: [],
  apps: { releases: [], sockets: [], units: [], data: [], locks: [] },
  verified: { routes: [], schedules: [] },
}

function fail(reason) {
  throw new Error(`Maintenance failed: ${reason}`)
}

function listed(path) {
  try { return readdirSync(path).sort() } catch (error) {
    if (error.code === 'ENOENT') return []
    throw error
  }
}

function isDirectory(path) {
  try { return statSync(path).isDirectory() } catch { return false }
}

function remove(path) {
  if (dryRun) return
  rmSync(path, { recursive: true, force: true })
}

function protectedState() {
  const inbox = join(root, 'runtime-inbox')
  const requestPath = join(inbox, 'request')
  let activeDigest = null
  if (existsSync(requestPath)) {
    const fields = readFileSync(requestPath, 'utf8').trim().split(/\s+/)
    if (fields.length < 4 || !/^[0-9a-f]{64}$/.test(fields[1] || '')) fail('runtime-inbox/request is malformed')
    activeDigest = fields[1]
  }
  return { inbox, activeDigest }
}

function routeState() {
  const appsRoot = join(root, 'apps')
  const routes = join(appsRoot, 'routes')
  const keepIds = new Set()
  const keepNames = new Set()
  for (const name of listed(routes)) {
    if (!/^[a-z][a-z0-9-]{0,39}$/.test(name)) fail(`unexpected route name: ${name}`)
    const words = readFileSync(join(routes, name), 'utf8').trim().split(/\s+/).filter(Boolean)
    if (!words.length || words.some(id => !/^[0-9a-f]{32}$/.test(id))) fail(`route ${name} is malformed`)
    keepNames.add(name)
    for (const id of words) keepIds.add(id)
  }
  return { appsRoot, keepIds, keepNames }
}

function verifyBeforeChanges(routes) {
  // Fail loudly with one named reason before touching anything.
  try {
    execFileSync('clungus-runtime', ['status'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  } catch {
    fail('clungus-runtime status unavailable')
  }
  for (const name of [...routes.keepNames].sort()) {
    let output
    try { output = execFileSync('clungus-app', ['status', name], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim() }
    catch { fail(`app route ${name} is not healthy`) }
    if (!/^active=[0-9a-f]{32} previous=[0-9a-f]{32}/.test(output)) fail(`app route ${name} status malformed`)
    receipt.verified.routes.push(name)
  }
  for (const id of expectedSchedules) {
    try {
      execFileSync('temporal', ['schedule', 'describe', '--schedule-id', id],
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 15000 })
    } catch {
      fail(`Temporal schedule ${id} missing or unreadable`)
    }
    receipt.verified.schedules.push(id)
  }
}

function pruneInbox({ inbox, activeDigest }) {
  const tars = listed(inbox).filter(name => /^[0-9a-f]{64}\.tar$/.test(name))
  let keep = activeDigest ? activeDigest + '.tar' : [...tars].sort((a, b) =>
    statSync(join(inbox, b)).mtimeMs - statSync(join(inbox, a)).mtimeMs)[0]
  for (const name of tars) {
    const path = join(inbox, name)
    if (name === keep) { receipt.inbox.kept.push(name); continue }
    if (now - statSync(path).mtimeMs < hour) continue // let an in-flight publish settle
    receipt.inbox.removed += 1
    receipt.inbox.freedBytes += statSync(path).size
    remove(path)
  }
}

function pruneScratch() {
  const workspace = join(root, 'workspace')
  for (const name of listed(workspace)) {
    if (name.startsWith('.') || name === 'clungus') continue
    const path = join(workspace, name)
    let stat
    try { stat = lstatSync(path) } catch { continue }
    if (!stat.isFile() || now - stat.mtimeMs < hour) continue
    receipt.scratch.push(name)
    remove(path)
  }
}

function pruneApps({ appsRoot, keepIds, keepNames }) {
  for (const [subdir, bucket] of [['releases', 'releases'], ['sockets', 'sockets']]) {
    for (const name of listed(join(appsRoot, subdir))) {
      if (keepIds.has(name)) continue
      receipt.apps[bucket].push(name)
      remove(join(appsRoot, subdir, name))
    }
  }

  const units = join(process.env.HOME || '', '.config/systemd/user')
  let changedUnits = false
  for (const file of listed(units)) {
    const match = /^clungus-app-.+-([0-9a-f]{32})\.service$/.exec(file)
    if (!match || keepIds.has(match[1])) continue
    try { execFileSync('systemctl', ['--user', 'disable', '--now', file], { stdio: 'ignore' }) }
    catch { /* already stopped or absent from the bus */ }
    receipt.apps.units.push(file)
    remove(join(units, file))
    remove(join(units, 'default.target.wants', file))
    changedUnits = true
  }
  if (changedUnits && !dryRun) {
    try { execFileSync('systemctl', ['--user', 'daemon-reload'], { stdio: 'ignore' }) }
    catch { fail('systemd user daemon-reload failed') }
  }

  for (const name of listed(join(appsRoot, 'data'))) {
    if (keepNames.has(name)) continue
    receipt.apps.data.push(name)
    remove(join(appsRoot, 'data', name))
  }
  for (const name of listed(join(appsRoot, 'locks'))) {
    if (keepNames.has(name)) continue
    receipt.apps.locks.push(name)
    remove(join(appsRoot, 'locks', name))
  }
}

try {
  const inbox = protectedState()
  const routes = routeState()
  verifyBeforeChanges(routes)
  pruneInbox(inbox)
  pruneScratch()
  pruneApps(routes)
  console.log(JSON.stringify(receipt, null, 2))
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error))
  process.exitCode = 1
}
