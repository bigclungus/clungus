import assert from 'node:assert/strict'
import { setImmediate } from 'node:timers/promises'
import test from 'node:test'
import {
  ApplicationCommandType, Client, Events, InteractionType, MessageFlags,
  PermissionFlagsBits, PrimaryEntryPointCommandInteraction,
} from 'discord.js'
import { clungcraftLauncher } from '../../../dist/packages/discord/src/clungcraft-launch.js'

const app = '100000000000000001'
const guild = '100000000000000002'
const room = '100000000000000003'
const other = '100000000000000004'
const permissions = PermissionFlagsBits.ViewChannel | PermissionFlagsBits.ReadMessageHistory

// Use the installed discord.js interaction response code with a local-only
// transport so tests cover the actual callback type, flags and request count.
function setup(t, allowed = [room, other], watch = [room]) {
  const client = new Client({intents: []})
  client.application = {id: app}
  const requests = []
  client.rest.post = async (path, options) => { requests.push({path, ...options}) }
  const close = clungcraftLauncher(client, new Set(allowed), watch)
  t.after(async () => { close?.(); await client.destroy() })
  async function dispatch(options = {}) {
    const channel = {
      id: options.room ?? room, guildId: options.channelGuild ?? guild,
      isTextBased: () => options.text ?? true, isVoiceBased: () => !!options.voice,
    }
    if (!options.uncached) client.channels.cache.set(channel.id, channel)
    else client.channels.cache.delete(channel.id)
    const user = {id: '100000000000000005', username: 'Viewer', bot: !!options.bot}
    const interaction = new PrimaryEntryPointCommandInteraction(client, {
      id: '100000000000000006', token: 'test-token', application_id: options.app ?? app,
      type: options.type ?? InteractionType.ApplicationCommand, entitlements: [],
      data: {id: '100000000000000007', type: options.commandType ?? ApplicationCommandType.PrimaryEntryPoint,
        name: options.name ?? 'launch', guild_id: options.commandGuild},
      channel, ...(options.dm ? {user} : {guild_id: guild, member: {user, permissions: String(options.permissions ?? permissions)}}),
    })
    if (options.acknowledged) interaction.replied = true
    client.emit(Events.InteractionCreate, interaction)
    await setImmediate()
  }
  return {client, close, requests, dispatch}
}

test('global Clungcraft launch uses exactly one type-12 callback without a public card', async t => {
  const {dispatch, requests, close, client} = setup(t)
  await dispatch()
  assert.equal(requests.length, 1)
  assert.equal(requests[0].path, '/interactions/100000000000000006/test-token/callback')
  assert.deepEqual(requests[0].body, {type: 12})
  assert.equal(requests[0].auth, false)
  close()
  assert.equal(client.listenerCount(Events.InteractionCreate), 0)
  await dispatch()
  assert.equal(requests.length, 1)
})

test('unrelated commands, other apps, components and acknowledged interactions stay untouched', async t => {
  const {dispatch, requests} = setup(t)
  for (const options of [
    {commandType: ApplicationCommandType.ChatInput, name: 'clungus-invite'},
    {commandType: ApplicationCommandType.ChatInput}, {type: InteractionType.MessageComponent},
    {commandGuild: guild}, {name: 'other'}, {app: other}, {bot: true}, {acknowledged: true},
  ]) await dispatch(options)
  assert.deepEqual(requests, [])
})

test('disabled or disjoint allowlists install no interaction handler', async t => {
  for (const watch of [[], [other]]) {
    const {client, dispatch, requests} = setup(t, [room], watch)
    assert.equal(client.listenerCount(Events.InteractionCreate), 0)
    await dispatch()
    assert.deepEqual(requests, [])
  }
})

test('unauthorized launches receive only an ephemeral denial', async t => {
  const {dispatch, requests} = setup(t)
  for (const options of [
    {room: other}, {dm: true}, {channelGuild: other}, {permissions: PermissionFlagsBits.ViewChannel},
    {permissions: PermissionFlagsBits.ReadMessageHistory}, {text: false}, {voice: true}, {uncached: true},
  ]) {
    requests.length = 0
    await dispatch(options)
    assert.equal(requests.length, 1)
    assert.equal(requests[0].body.type, 4)
    assert.equal(requests[0].body.data.flags, MessageFlags.Ephemeral)
    assert.equal(requests[0].body.data.content, 'Clungcraft is unavailable here.')
  }
  requests.length = 0
  await dispatch({voice: true, permissions: permissions | PermissionFlagsBits.Connect})
  assert.deepEqual(requests.map(r => r.body), [{type: 12}])
})
