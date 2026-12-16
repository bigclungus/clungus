import { copyFile, mkdir } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const src=new URL('../apps/job-studio/',import.meta.url)
const dest=new URL('../dist/packages/runtime/src/job-studio-web/',import.meta.url)
await mkdir(dest,{recursive:true})
await Promise.all([
  copyFile(new URL('index.html',src),new URL('index.html',dest)),
  copyFile(new URL('fav.ico',src),new URL('fav.ico',dest)),
  copyFile(new URL('studio.css',src),new URL('studio.css',dest)),
  build({entryPoints:[fileURLToPath(new URL('studio.mjs',src))],outfile:fileURLToPath(new URL('studio.js',dest)),
    bundle:true,platform:'browser',target:'es2022',format:'esm',minify:true,legalComments:'eof'}),
])
