// Pure renderer for the generated app index (index.json in the homepage DATA_DIR).
// Everything here is deterministic: the same index.json always renders the same HTML.
const slug = /^[a-z][a-z0-9-]{0,39}$/
const release = /^[a-f0-9]{32}$/
const pagePath = /^[a-z0-9][a-z0-9._-]{0,63}\/?$/

export const escaped = value => String(value).replace(/[&<>"']/g, c => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
})[c])

const text = (value, max) => typeof value === 'string' ? value.trim().slice(0, max) : ''

export function renderIndex(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return ''
  const pages = (Array.isArray(data.pages) ? data.pages : [])
    .filter(page => page && typeof page === 'object' && pagePath.test(page.path || '') &&
      !(page.path.length > 1 && page.path.endsWith('/') && page.path.startsWith('.')))
    .slice(0, 64)
    .map(page => ({
      kind: 'page',
      key: `page:${page.path}`,
      path: page.path,
      href: page.path,
      title: text(page.title, 80) || text(page.path, 80),
      description: text(page.description, 240),
    }))
  const apps = (Array.isArray(data.apps) ? data.apps : [])
    .filter(app => app && typeof app === 'object' && slug.test(app.name || '') && release.test(app.release || ''))
    .slice(0, 64)
    .map(app => ({
      kind: 'app',
      key: `app:${app.name}`,
      name: app.name,
      release: app.release,
      href: `../${app.name}/`,
      title: text(app.title, 80) || app.name,
      description: text(app.description, 240),
    }))
  const entries = [...pages, ...apps]
  if (!entries.length) return ''
  const generated = typeof data.generatedAt === 'string' && data.generatedAt.length <= 40
    ? ` data-index-generated="${escaped(data.generatedAt)}"` : ''
  const items = entries.map(entry => {
    const attrs = entry.kind === 'page'
      ? `data-kind="page" data-page="${escaped(entry.path)}"`
      : `data-kind="app" data-app="${escaped(entry.name)}" data-release="${escaped(entry.release)}"`
    const description = entry.description ? `: ${escaped(entry.description)}` : ''
    return `<li ${attrs}><a href="${escaped(entry.href)}">${escaped(entry.title)}</a>${description}</li>`
  }).join('')
  return `<section aria-label="app index"${generated}><h2>index</h2><ul>${items}</ul></section>`
}
