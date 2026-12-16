import { watchTemplate } from './watch-template.mjs'
import { copyFile, mkdir, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const src=new URL('../apps/job-studio/',import.meta.url)
const dest=new URL('../dist/packages/runtime/src/job-studio-web/',import.meta.url)
await mkdir(dest,{recursive:true})
await Promise.all([
  copyFile(new URL('index.html',src),new URL('index.html',dest)),
  copyFile(new URL('studio.css',src),new URL('studio.css',dest)),
  watchTemplate(src).then(html=>writeFile(new URL('watch.html',dest),html)),
  copyFile(new URL('watch.css',src),new URL('watch.css',dest)),
  build({entryPoints:{studio:fileURLToPath(new URL('studio.mjs',src)),watch:fileURLToPath(new URL('activity.mjs',src))},
    outdir:fileURLToPath(dest),
    bundle:true,platform:'browser',target:'es2022',format:'esm',minify:true,legalComments:'eof'}),
])
