#!/usr/bin/env node
// Generate the homepage app index from the live app routes and releases.
//
// Sources (all local, deterministic):
//   <appsRoot>/routes/<name>            active and previous release ids
//   <appsRoot>/releases/<id>/app-index.json  optional {title, description}
//   <appsRoot>/releases/<id>/pages.json      optional subpage list for the homepage app
//   infra/apps/app-index-registry.json  fallback titles/descriptions by app name
//
// The output is JSON read by the homepage server from its DATA_DIR. Run by the
// clungus-app-index path unit whenever /var/lib/clungus/apps/routes changes, and
// by clungus-app on publish/rollback/remove.
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const slug = /^[a-z][a-z0-9-]{0,39}$/
const release = /^[a-f0-9]{32}$/
const pagePath = /^[a-z0-9][a-z0-9._-]{0,63}\/?$/
const here = dirname(fileURLToPath(import.meta.url))
const defaultRegistryPath = join(here, 'app-index-registry.json')

const cleanText = (value, max) => typeof value === 'string' ? value.trim().slice(0, max) : ''

export function loadRegistry(file = defaultRegistryPath) {
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
  } catch (error) {
    if (error.code !== 'ENOENT') console.warn(`Ignoring unreadable app index registry: ${error.message}`)
    return {}
  }
}

function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return undefined
  }
}

export function readRoutes(appsRoot, warn = () => {}) {
  const routesDir = join(appsRoot, 'routes')
  let names = []
  try {
    names = readdirSync(routesDir).sort()
  } catch (error) {
    if (error.code !== 'ENOENT') warn(`Could not read routes: ${error.message}`)
    return []
  }
  const routes = []
  for (const name of names) {
    if (!slug.test(name)) { warn(`Skipping unexpected route name: ${name}`); continue }
    let fields
    try {
      fields = readFileSync(join(routesDir, name), 'utf8').trim().split(/\s+/).filter(Boolean)
    } catch (error) {
      warn(`Could not read route ${name}: ${error.message}`)
      continue
    }
    const [active, previous] = fields
    if (!active || !release.test(active)) { warn(`Skipping malformed route: ${name}`); continue }
    if (previous && !release.test(previous)) { warn(`Ignoring malformed previous release for ${name}`); continue }
    let updatedAt
    try { updatedAt = new Date(statSync(join(routesDir, name)).mtimeMs).toISOString() } catch {}
    routes.push({ name, active, previous: previous || null, updatedAt })
  }
  return routes
}

function readPages(releaseDir, warn = () => {}) {
  const listed = readJson(join(releaseDir, 'pages.json'))
  if (!Array.isArray(listed)) return []
  const pages = []
  const seen = new Set()
  for (const page of listed) {
    if (!page || typeof page !== 'object' || typeof page.path !== 'string' || !pagePath.test(page.path)) {
      warn('Skipping malformed page entry')
      continue
    }
    const path = page.path
    if (seen.has(path)) continue
    const target = resolve(releaseDir, path)
    if (target !== releaseDir && !target.startsWith(releaseDir + sep)) { warn(`Skipping page outside release: ${path}`); continue }
    if (!existsSync(join(target, 'index.html'))) continue
    const title = cleanText(page.title, 80) || path.replace(/\/$/, '')
    seen.add(path)
    pages.push({ path, title, description: cleanText(page.description, 240) })
  }
  pages.sort((a, b) => a.path.localeCompare(b.path))
  return pages
}

export function buildIndex({ appsRoot = '/var/lib/clungus/apps', homepage = 'clungus', registry = {}, now = new Date(), warn = () => {} } = {}) {
  const routes = readRoutes(appsRoot, warn)
  const apps = []
  let pages = []
  for (const route of routes) {
    if (route.name === homepage) {
      pages = readPages(join(appsRoot, 'releases', route.active), warn)
      continue
    }
    const releaseDir = join(appsRoot, 'releases', route.active)
    const metadata = readJson(join(releaseDir, 'app-index.json'))
    const fallback = registry[route.name]
    const title = cleanText(metadata?.title, 80) || cleanText(fallback?.title, 80) || route.name
    const description = cleanText(metadata?.description, 240) || cleanText(fallback?.description, 240) || 'a deployed app.'
    apps.push({ name: route.name, title, description, release: route.active, previous: route.previous, updatedAt: route.updatedAt || null })
  }
  apps.sort((a, b) => a.name.localeCompare(b.name))
  return { version: 1, generatedAt: now.toISOString(), homepage, pages, apps }
}

export function writeIndex(index, output, warn = () => {}) {
  mkdirSync(dirname(output), { recursive: true })
  const temporary = `${output}.${process.pid}.tmp`
  writeFileSync(temporary, JSON.stringify(index, null, 2) + '\n')
  renameSync(temporary, output)
  return output
}

export function refreshIndex({ appsRoot = '/var/lib/clungus/apps', homepage = 'clungus', registryPath = defaultRegistryPath, output, now = new Date(), warn = console.warn } = {}) {
  const file = output || join(appsRoot, 'data', homepage, 'index.json')
  const index = buildIndex({ appsRoot, homepage, registry: loadRegistry(registryPath), now, warn })
  writeIndex(index, file, warn)
  return { output: file, apps: index.apps.length, pages: index.pages.length, generatedAt: index.generatedAt, entries: index }
}

function parseArgs(argv) {
  const options = { write: false }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--write') options.write = true
    else if (arg === '--apps-root') options.appsRoot = argv[++i]
    else if (arg === '--homepage') options.homepage = argv[++i]
    else if (arg === '--registry') options.registryPath = argv[++i]
    else if (arg === '--output') options.output = argv[++i]
    else if (arg === '-h' || arg === '--help') options.help = true
    else throw new Error(`Unknown argument: ${arg}`)
  }
  return options
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const options = parseArgs(process.argv.slice(2))
    if (options.help) {
      console.log('Usage: node infra/apps/app-index.mjs [--write] [--apps-root DIR] [--homepage NAME] [--registry FILE] [--output FILE]')
      process.exit(0)
    }
    if (options.appsRoot === undefined && process.env.CLUNGUS_APPS_ROOT) options.appsRoot = process.env.CLUNGUS_APPS_ROOT
    if (!options.write) {
      const index = buildIndex({ appsRoot: options.appsRoot ?? '/var/lib/clungus/apps', homepage: options.homepage ?? 'clungus', registry: loadRegistry(options.registryPath ?? defaultRegistryPath), warn: console.warn })
      console.log(JSON.stringify(index, null, 2))
    } else {
      const receipt = refreshIndex(options)
      console.log(JSON.stringify({ output: receipt.output, apps: receipt.apps, pages: receipt.pages, generatedAt: receipt.generatedAt }))
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  }
}
