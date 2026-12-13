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
