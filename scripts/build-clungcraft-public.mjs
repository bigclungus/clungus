import { createHash } from 'node:crypto'
import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const src = new URL('../apps/job-studio/',import.meta.url)
const server = new URL('../infra/apps/clungcraft/',import.meta.url)
const out = new URL('../.clungus/clungcraft-public/',import.meta.url)
const app = new URL('app/',out)
await mkdir(app,{recursive:true})
const bundle = (entry,output,platform) => build({
  entryPoints:[fileURLToPath(entry)], outfile:fileURLToPath(output),
  platform, format:'esm', target:'es2022', bundle:true, minify:platform==='browser', legalComments:'eof',
})
await Promise.all([
  bundle(new URL('public-watch.mjs',src),new URL('watch.js',app),'browser'),
  bundle(new URL('feed.mjs',server),new URL('feed.mjs',out),'node'),
  Promise.all(['watch.css','watch-votes.css'].map(file=>readFile(new URL(file,src),'utf8')))
    .then(styles=>writeFile(new URL('watch.css',app),styles.join('\n'))),
  ...['server.mjs','votes.mjs','start'].map(file=>copyFile(new URL(file,server),new URL(file,app))),
  ...['install.sh','clungcraft-public.socket','clungcraft-public.service']
    .map(file=>copyFile(new URL(file,server),new URL(file,out))),
])
const [template,css,js] = await Promise.all([
  readFile(new URL('watch.html',src),'utf8'), readFile(new URL('watch.css',app)), readFile(new URL('watch.js',app),'utf8'),
])
const version = file=>createHash('sha256').update(file).digest('hex').slice(0,12)
const icon = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 28 28"><rect width="28" height="28" rx="9" fill="#bdadff"/><path d="M9 21v-7m5 7V9m5 12v-9" stroke="#261541" stroke-width="3" transform="rotate(-6 14 14)"/></svg>'
const html = template
  .replace('</head>','  <link rel="icon" href="data:image/svg+xml,'+encodeURIComponent(icon)+'">\n</head>')
  .replace(' data-application-id="DISCORD_APPLICATION_ID"','')
  .replace('Connecting to Discord…','Connecting to camera…')
  .replace('<title>Clungus · Clungcraft</title>','<title>Clungcraft · Watch Clungus live</title>\n  <meta name="description" content="Watch Clungus play Minecraft live, suggest ideas and vote on what he should try next.">')
  .replace('./watch.css','./watch.css?v='+version(css))
  .replace('./watch.js','./watch.js?v='+version(js))
if (/DISCORD_APPLICATION_ID|Connecting to Discord|api\/watch\/session|discordsays\.com|Bearer /.test(html+js))
  throw Error('Unexpected Discord session dependency in the public bundle')
await writeFile(new URL('index.html',app),html)
console.log('Built', fileURLToPath(out))
