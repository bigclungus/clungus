import http from 'node:http'
import { readFile, readdir } from 'node:fs/promises'

const root = '/var/lib/clungus/apps'
const slug = /^[a-z][a-z0-9-]{0,39}$/
const release = /^[a-f0-9]{32}$/
const server = http.createServer(async (req, res) => {
  const fail = (status, text) => {
    if (res.headersSent) return res.destroy()
    res.writeHead(status, { 'content-type': 'text/plain', 'cache-control': 'no-store' }).end(text)
  }
  try {
    const [pathname, query] = req.url.split(/\?(.*)/s)
    if (pathname === '/') {
      const names = (await readdir(root + '/routes')).filter(name => slug.test(name)).sort()
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
      return res.end('<link rel="icon" href="/clungus/fav.ico" type="image/x-icon"><title>Clungus apps</title><h1>Clungus apps</h1><ul>' +
        names.map(name => `<li><a href="/${name}/">${name}</a></li>`).join('') + '</ul>')
    }
    const [, name] = pathname.split('/')
    if (!slug.test(name)) return fail(404, 'Unknown app')
    const tail = pathname.slice(name.length + 1)
    const search = query === undefined ? '' : '?' + query
    if (!tail) return res.writeHead(308, { location: '/' + name + '/' + search }).end()
    const headers = { ...req.headers, 'x-forwarded-prefix': '/' + name }
    delete headers.connection
    delete headers.upgrade
    // The authenticated studio is part of the gateway, outside the public app sandbox.
    let destination = {hostname:'127.0.0.1',port:18781}
    if (name !== 'job-studio') {
      const [version] = (await readFile(root + '/routes/' + name, 'utf8')).trim().split(' ')
      if (!release.test(version)) return fail(503, 'App unavailable')
      destination = {socketPath:root + '/sockets/' + version + '/http.sock'}
    }
    const upstream = http.request({ ...destination,
      path: tail + search, method: req.method, headers }, reply => {
      res.writeHead(reply.statusCode, reply.headers)
      reply.on('error', () => res.destroy()).pipe(res)
    })
    upstream.on('error', () => fail(502, 'App unavailable'))
    res.on('close', () => upstream.destroy())
    req.pipe(upstream)
  } catch (error) { fail(error.code === 'ENOENT' ? 404 : 503, error.code === 'ENOENT' ? 'Unknown app' : 'App unavailable') }
})
server.listen(18780, '127.0.0.1')
