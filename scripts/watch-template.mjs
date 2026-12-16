import { readFile } from 'node:fs/promises'

// Both hosts serve a fixed set of assets. Embed the same small transparent
// logo in the header and browser tab without requiring another public route.
export async function watchTemplate(src) {
  const [html,logo]=await Promise.all([
    readFile(new URL('watch.html',src),'utf8'),
    readFile(new URL('clungus.png',src),'base64'),
  ])
  return html.replaceAll('./clungus.png','data:image/png;base64,'+logo)
}
