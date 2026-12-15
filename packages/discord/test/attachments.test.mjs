import assert from 'node:assert/strict'
import test from 'node:test'
import {discordAttachment, downloadDiscordImage, readDiscordText} from '../../../dist/packages/discord/src/attachments.js'

const signal = AbortSignal.timeout(15000)
const file = {id:'987',filename:'build.log',url:'https://cdn.discordapp.com/attachments/123/987/build.log'}
const rest = attachments => ({get:async()=>({id:'456',channel_id:'123',attachments})})
const select = (uploads,name) => discordAttachment(rest(uploads),'123','456',name,signal)

test('range and full-response CDN servers preserve UTF-8 across page boundaries',async t=>{
  const source = 'a'.repeat(4095)+'🛠\nfinished'
  const bytes = Buffer.from(source)
  const upload = await select([{...file,size:bytes.length}])
  let partial = true
  t.mock.method(globalThis,'fetch',async (url,options)=>{
    assert.equal(url.href,file.url)
    assert.equal(options.redirect,'error')
    const [,from,to] = /^bytes=(\d+)-(\d+)$/.exec(options.headers.Range)
    return partial ? new Response(bytes.subarray(+from,+to+1),{status:206,headers:{'content-range':`bytes ${from}-${to}/${bytes.length}`}}) : new Response(bytes)
  })
  for (partial of [true,false]) {
    const first = JSON.parse(await readDiscordText(upload,1,0,signal))
    assert.equal(first.nextOffset,4095)
    const last = JSON.parse(await readDiscordText(upload,1,first.nextOffset,signal))
    assert.equal(last.nextOffset,null)
    assert.equal(first.untrustedText+last.untrustedText,source)
    await assert.rejects(readDiscordText(upload,1,4096,signal),/UTF-8/)
  }
})

test('a room-scoped upload must match the message, attachment and CDN channel',async t=>{
  const text = {...file,size:2,content_type:'text/plain'}
  const image = {...file,id:'988',filename:'shot.png',url:'https://cdn.discordapp.com/attachments/123/988/shot.png',
    content_type:'image/png',size:8,width:2,height:2}
  await assert.rejects(select([text,image]),/exact filename/)
  await assert.rejects(discordAttachment(rest([text]),'124','456',undefined,signal),/different message/)
  const upload = await select([text,image],file.id)
  await assert.rejects(readDiscordText({...upload,url:file.url.replace('/123/','/124/')},1,0,signal),/unexpected Discord CDN/)
  const mock = t.mock.method(globalThis,'fetch',async()=>new Response(Buffer.from([0,0])))
  await assert.rejects(readDiscordText(upload,1,0,signal),/binary/)
  mock.mock.mockImplementation(async()=>new Response('too long'))
  await assert.rejects(readDiscordText(upload,1,0,signal),/size limit/)
  mock.mock.mockImplementation(async()=>new Response('ok',{status:206,headers:{'content-range':'bytes 1-2/3'}}))
  await assert.rejects(readDiscordText(upload,1,0,signal),/different attachment range/)
  const png = Buffer.from('89504e470d0a1a0a','hex')
  mock.mock.mockImplementation(async()=>new Response(png))
  assert.deepEqual(await downloadDiscordImage(await select([text,image],image.id),signal),png)
})

test('oversized images are resized through the Discord media proxy',async t=>{
  const jpeg = Buffer.from('ffd8ffe000104a464946','hex')
  const large = {id:'989',filename:'photo.jpg',
    url:'https://cdn.discordapp.com/attachments/123/989/photo.jpg',
    proxy_url:'https://media.discordapp.net/attachments/123/989/photo.jpg?ex=1&is=2&hm=abc',
    content_type:'image/jpeg',size:12*1024*1024,width:8000,height:6000}
  const upload = await select([large])
  assert.equal(upload.mimeType,'image/jpeg')
  assert.equal(upload.size,undefined)
  assert.equal(upload.url,large.proxy_url)
  const mock = t.mock.method(globalThis,'fetch',async url=>{
    assert.equal(url.origin,'https://media.discordapp.net')
    assert.equal(url.searchParams.get('format'),'jpeg')
    assert.equal(url.searchParams.get('quality'),null)
    assert.equal(url.searchParams.get('width'),'1024')
    assert.equal(url.searchParams.get('height'),'768')
    assert.equal(url.searchParams.get('hm'),'abc')
    return new Response(jpeg)
  })
  assert.deepEqual(await downloadDiscordImage(upload,signal),jpeg)
  // A wide PNG within the byte limit still gets scaled to the 2048 px side cap.
  const pngHeader = Buffer.from('89504e470d0a1a0a','hex')
  const wide = {...large,id:'990',filename:'shot.png',
    url:'https://cdn.discordapp.com/attachments/123/990/shot.png',
    proxy_url:'https://media.discordapp.net/attachments/123/990/shot.png?ex=1&is=2&hm=def',
    content_type:'image/png',size:1024*1024,width:4000,height:3000}
  const resized = await select([wide])
  assert.equal(resized.mimeType,'image/png')
  assert.equal(resized.size,undefined)
  mock.mock.mockImplementation(async url=>{
    assert.equal(url.searchParams.get('format'),'png')
    assert.equal(url.searchParams.get('quality'),'lossless')
    assert.equal(url.searchParams.get('width'),'2048')
    assert.equal(url.searchParams.get('height'),'1536')
    return new Response(pngHeader)
  })
  assert.deepEqual(await downloadDiscordImage(resized,signal),pngHeader)
  // A dense PNG over the byte limit is also scaled below the 1024 px byte cap.
  const dense = {...wide,id:'994',filename:'dense.png',
    url:'https://cdn.discordapp.com/attachments/123/994/dense.png',
    proxy_url:'https://media.discordapp.net/attachments/123/994/dense.png?ex=1&is=2&hm=jkl',
    size:9*1024*1024,width:2000,height:2000}
  const denseUpload = await select([dense])
  mock.mock.mockImplementation(async url=>{
    assert.equal(url.searchParams.get('format'),'png')
    assert.equal(url.searchParams.get('width'),'1024')
    assert.equal(url.searchParams.get('height'),'1024')
    return new Response(pngHeader)
  })
  assert.deepEqual(await downloadDiscordImage(denseUpload,signal),pngHeader)
  // WebP keeps its existing PNG transcode path.
  const webp = {...wide,id:'991',filename:'shot.webp',
    url:'https://cdn.discordapp.com/attachments/123/991/shot.webp',
    proxy_url:'https://media.discordapp.net/attachments/123/991/shot.webp?ex=1&is=2&hm=ghi',
    content_type:'image/webp',size:2048,width:64,height:64}
  const transcoded = await select([webp])
  assert.equal(transcoded.mimeType,'image/png')
  mock.mock.mockImplementation(async url=>{
    assert.equal(url.searchParams.get('format'),'png')
    assert.equal(url.searchParams.get('width'),null)
    return new Response(pngHeader)
  })
  assert.deepEqual(await downloadDiscordImage(transcoded,signal),pngHeader)
  // A small in-limit image still downloads from the original CDN URL unchanged.
  const small = {...wide,id:'992',filename:'small.png',
    url:'https://cdn.discordapp.com/attachments/123/992/small.png',
    proxy_url:'https://media.discordapp.net/attachments/123/992/small.png',
    size:2048,width:64,height:64}
  const plain = await select([small])
  assert.equal(plain.size,2048)
  assert.equal(plain.url,small.url)
})

test('images without valid dimensions are still rejected',async()=>{
  const base = {id:'993',filename:'bad.jpg',url:'https://cdn.discordapp.com/attachments/123/993/bad.jpg',
    proxy_url:'https://media.discordapp.net/attachments/123/993/bad.jpg',content_type:'image/jpeg'}
  for (const upload of [{...base,size:0,width:10,height:10},{...base,size:10},{...base,size:10,width:0,height:10},
    {...base,size:10,width:10,height:10.5}]) {
    await assert.rejects(select([upload]),/missing its size or dimensions/)
  }
})
