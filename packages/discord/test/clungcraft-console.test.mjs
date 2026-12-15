import assert from 'node:assert/strict'
import test from 'node:test'
import {
  ApplicationCommandOptionType, ApplicationCommandType, ChannelType, ChatInputCommandInteraction,
  Client, InteractionType, MessageFlags, PermissionFlagsBits, Routes,
} from 'discord.js'
import { clungcraftConsole } from '../../../dist/packages/discord/src/clungcraft-console.js'

const app = '100000000000000001'
const guild = '100000000000000002'
const owner = '100000000000000003'
const room = '100000000000000004'
const thread = '100000000000000005'
const other = '100000000000000006'
const {ViewChannel, SendMessages, SendMessagesInThreads} = PermissionFlagsBits

// Exercise Discord's actual command parsing, acknowledgment and edit paths with
// a local transport. No Discord or Minecraft connection is created.
function setup(t, {allowed = [room], channels = [room, thread], result = () => 'Daytime is 123'} = {}) {
  const client = new Client({intents: []})
  client.application = client.user = {id: app}
  const posts = [], edits = [], sent = []
  client.rest.post = async (path, {body}) => { posts.push({path, body}) }
  client.rest.patch = async (path, {body}) => {
    edits.push({path, body})
    return {id: '100000000000000007', channel_id: room, content: body.content}
  }
  t.after(() => client.destroy())
  const handler = clungcraftConsole(client, new Set(allowed), {
    guildId: guild, ownerId: owner, channelIds: channels,
    async send(...args) { sent.push(args); return result() },
  })
  let serial = 100000000000000010n
  function interact(opts = {}) {
    const type = opts.type ?? ChannelType.GuildText
    const isThread = [ChannelType.PrivateThread, ChannelType.PublicThread, ChannelType.AnnouncementThread].includes(type)
    const channel = {id: opts.channel ?? (isThread ? thread : room), guildId: opts.channelGuild ?? guild,
      type, isThread: () => isThread, parentId: isThread ? (opts.parent ?? room) : null}
    if (opts.uncached) client.channels.cache.delete(channel.id)
    else client.channels.cache.set(channel.id, channel)
    const user = {id: opts.user ?? owner, bot: !!opts.bot}
    const i = new ChatInputCommandInteraction(client, {
      id: opts.id ?? String(++serial), token: 'test-token', application_id: opts.app ?? app,
      type: InteractionType.ApplicationCommand, entitlements: [], channel,
      data: {id: '100000000000000008', name: opts.name ?? 'mc', type: ApplicationCommandType.ChatInput,
        guild_id: opts.global ? undefined : (opts.commandGuild ?? guild),
        options: [{name: 'command', value: opts.raw ?? 'time query daytime', type: ApplicationCommandOptionType.String}]},
      ...(opts.dm ? {user} : {guild_id: opts.guild ?? guild, member: {user, permissions: String(
        opts.permissions ?? (ViewChannel | (isThread ? SendMessagesInThreads : SendMessages)))}}),
    })
    if (opts.acknowledged) i.deferred = true
    return handler.interact(i)
  }
  return {client, posts, edits, sent, register: handler.register, interact}
}

test('only the guild /mc command is registered with one required command string', async t => {
  const {register, posts} = setup(t)
  await register()
  assert.equal(posts.length, 1)
  const [{path, body}] = posts
  assert.equal(path, Routes.applicationGuildCommands(app, guild))
  assert.equal(body.name, 'mc')
  assert.equal(body.options.length, 1)
  const [option] = body.options
  assert.equal(option.name, 'command')
  assert.equal(option.type, ApplicationCommandOptionType.String)
  assert.equal(option.required, true)
  assert.equal(option.max_length, 4000)
})

test('owner receives private output in the opted-in room and public thread, preserving raw arguments', async t => {
  const {interact, posts, sent, edits} = setup(t)
  const command = 'execute as Clungus at @s run tellraw @s {"text":"a \\n b!"}'
  await interact()
  await interact({raw: ' /' + command, type: ChannelType.PublicThread})
  assert.deepEqual(sent, [[room, 'time query daytime'], [thread, command]])
  assert.deepEqual(posts.map(({body}) => body.type), [5, 5])
  for (const {body} of posts) assert.equal(body.data.flags, MessageFlags.Ephemeral)
  assert.equal(edits.length, 2)
  for (const {path, body} of edits) {
    assert.equal(path, Routes.webhookMessage(app, 'test-token', '@original'))
    assert.match(body.content, /Daytime is 123/)
    assert.deepEqual(body.allowed_mentions, {parse: []})
  }
})

test('wrong apps, guilds, bots, DMs, global commands and completed interactions do nothing', async t => {
  const {interact, posts, sent} = setup(t)
  for (const options of [
    {app: other}, {guild: other}, {commandGuild: other}, {global: true}, {dm: true},
    {name: 'clungus-invite'}, {acknowledged: true}, {bot: true},
  ]) await interact(options)
  assert.deepEqual(posts, [])
  assert.deepEqual(sent, [])
})

test('non-owners, disallowed rooms, missing permissions and malformed commands fail privately', async t => {
  const {interact, posts, sent} = setup(t)
  const attempts = [
    {user: other, permissions: PermissionFlagsBits.Administrator}, {channel: other}, {channelGuild: other},
    {type: ChannelType.PrivateThread}, {type: ChannelType.PublicThread, parent: other},
    {type: ChannelType.PublicThread, channel: other}, {type: ChannelType.PublicThread, permissions: ViewChannel | SendMessages},
    {permissions: ViewChannel}, {permissions: SendMessages}, {uncached: true},
    ...['', ' / ', 'a'.repeat(4001), 'list\nstop', 'list\rstop', 'list\u0000stop', 'list\u2028stop', 'list\n'].map(raw => ({raw})),
  ]
  for (const options of attempts) await interact(options)
  assert.equal(posts.length, attempts.length)
  for (const {body} of posts) {
    assert.equal(body.type, 4)
    assert.equal(body.data.flags, MessageFlags.Ephemeral)
  }
  assert.deepEqual(sent, [])
  for (const config of [{allowed: [thread]}, {channels: [thread]}, {channels: [room]}]) {
    const restricted = setup(t, config)
    await restricted.interact({type: ChannelType.PublicThread})
    assert.deepEqual(restricted.sent, [])
  }
})

test('the Discord acknowledgment gates delivery and duplicate interactions never resubmit', async t => {
  const {client, interact, sent, posts, edits} = setup(t, {result() { throw Error('private detail') }})
  const opts = {id: '100000000000000011'}
  await Promise.all([interact(opts), interact(opts)])
  await interact(opts)
  assert.equal(posts.length, 1)
  assert.equal(sent.length, 1)
  assert.equal(edits.length, 1)
  assert.match(edits[0].body.content, /uncertain/)
  assert.doesNotMatch(edits[0].body.content, /private detail/)
  client.rest.post = async () => { throw Error('ack failed') }
  await assert.rejects(interact({id: '100000000000000012'}), /ack failed/)
  assert.equal(sent.length, 1)
})

test('server output stays bounded and cannot break its code block or ping users', async t => {
  const {interact, edits} = setup(t, {result: () => '```\n@everyone\n' + '👋'.repeat(2000)})
  await interact()
  const {body} = edits[0]
  assert.ok(body.content.length <= 2000)
  assert.match(body.content, /truncated/)
  assert.equal(body.content.match(/```/g).length, 2)
  assert.ok(body.content.isWellFormed())
  assert.deepEqual(body.allowed_mentions, {parse: []})
})
