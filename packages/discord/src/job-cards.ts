import { ActionRowBuilder, ButtonBuilder, ButtonStyle, ComponentType, DiscordAPIError, Events, MessageFlags,
  ModalBuilder, PermissionFlagsBits, Routes, TextInputBuilder, TextInputStyle,
  type APIMessage, type Client, type Interaction } from 'discord.js'
import type { Route } from '../../core/src/types.js'
import { discordDeliveryNonce } from '../../core/src/discord-nonce.js'
import { activeJob, type CardHistory, type CardStep, type CardView } from '../../core/src/job-card.js'

type Action = 'view'|'steer'|'submit'|'stop'|'page'|'open'
export interface CardRequest {
  id:string
  action:Action
  guildId:string
  channelId:string
  messageId:string
  interactionId:string
  text?:string
  runId?:string
  before?:number
}
export type CardHandler = (req:CardRequest)=>Promise<string|CardHistory>
export type StudioLaunch = (instance:string,card:string)=>void

const prefix='jc:'
const key=(action:Action,id:string)=>prefix+action+':'+id
const safe=(text:string,max:number)=>{
  const flat=text.replace(/\s+/g,' ').trim()
  const clipped=flat.length>max ? flat.slice(0,max-1).replace(/\s+\S{0,15}$/,'')+'…' : flat
  return clipped.replace(/([*_~|\x60\\<>])/g,'\\$1')
}
const line=(s:CardStep)=>(s.step ? s.step+'. ' : '')+safe(s.command,100)+' · '+safe(s.outcome,25)

export function cardPayload(view:CardView, studio=false) {
  const open=activeJob(view.status)
  const label=view.status.replaceAll('_',' ')
  const color=view.status==='completed' ? 0x43a677 : view.status==='running' ? 0x6575da : view.status==='failed' ? 0xd35252 : 0xb98b47
  const button=(action:Action,label:string,style:ButtonStyle,disabled=false)=>({
    type:ComponentType.Button,custom_id:key(action,view.id),label,style,disabled})
  const content=['### '+safe(view.objective,200),'**'+label[0]!.toUpperCase()+label.slice(1)+'**'+(view.phase?' · '+safe(view.phase,330):'')]
  if (view.steps.length) content.push('**Recent steps**\n'+view.steps.slice(-4).map(line).join('\n'))
  return {flags:MessageFlags.IsComponentsV2,allowed_mentions:{parse:[]},components:[{
    type:ComponentType.Container,accent_color:color,components:[
      {type:ComponentType.TextDisplay,content:content.join('\n\n')},
      {type:ComponentType.ActionRow,components:[button('view','View steps',ButtonStyle.Secondary),
        button('steer','Steer',ButtonStyle.Primary,!open),button('stop','Stop',ButtonStyle.Danger,!open),
        ...(studio ? [button('open','Open studio',ButtonStyle.Secondary)] : [])]}
    ]}]}
}

export function discordJobCards(client:Client, verifyRoute:(route:Route)=>Promise<unknown>, handle?:CardHandler, launched?:StudioLaunch) {
  async function onInteraction(i:Interaction) {
    if ((!i.isButton() && !i.isModalSubmit()) || !i.customId.startsWith(prefix) || !handle) return
    const match=/^jc:(view|steer|submit|stop|page|open):([1-9]\d{0,18})(?::([0-9a-f-]{36}):(\d{1,10}))?$/.exec(i.customId)
    if (!match || !i.inGuild() || !i.channel?.isThread() || i.user.bot) return
    const action=match[1] as Action, id=match[2]!
    if (i.isModalSubmit() !== (action==='submit')) return
    const msg=i.message
    if (!msg || msg.author.id!==client.user?.id || (action==='page' && !msg.flags.has(MessageFlags.Ephemeral))) return
    try {
      if (action==='open' && i.isButton()) {
        if (!launched) {
          await i.reply({content:'Job Studio is temporarily unavailable.',flags:MessageFlags.Ephemeral})
          return
        }
        const result=await handle({id,action,guildId:i.guildId!,channelId:i.channelId!,messageId:msg.id,interactionId:i.id})
        if (result!=='launch') {
          await i.reply({content:'This card is no longer attached to this job here.',flags:MessageFlags.Ephemeral})
          return
        }
        const reply=await i.launchActivity({withResponse:true})
        const instance=reply.resource?.activityInstance?.id ?? reply.interaction.activityInstanceId
        if (instance) launched(instance,id)
        return
      }
      if (['steer','submit','stop'].includes(action) && !i.memberPermissions?.has(PermissionFlagsBits.SendMessagesInThreads)) {
        await i.reply({content:'You need permission to send messages in this thread.',flags:MessageFlags.Ephemeral})
        return
      }
      if (action==='steer' && i.isButton()) {
        const field=new TextInputBuilder().setCustomId('guidance').setLabel('What should change?')
          .setStyle(TextInputStyle.Paragraph).setMaxLength(1000).setRequired(true)
        await i.showModal(new ModalBuilder().setTitle('Steer this job').setCustomId(key('submit',id))
          .addComponents(new ActionRowBuilder<TextInputBuilder>().addComponents(field)))
        return
      }
      if (action==='page' && i.isButton()) await i.deferUpdate()
      else await i.deferReply({flags:MessageFlags.Ephemeral})
      const result=await handle({id,action,guildId:i.guildId!,channelId:i.channelId!,messageId:msg.id,
        interactionId:i.id,runId:match[3],before:Number(match[4])||undefined,
        ...(i.isModalSubmit() && {text:i.fields.getTextInputValue('guidance')})})
      if (typeof result==='string') { await i.editReply({content:result,components:[],allowedMentions:{parse:[]}}); return }
      const content='**Job steps** · oldest first on this page\n'+(result.steps.map(line).join('\n') || 'No tool steps in this run yet.')
      const buttons=new ActionRowBuilder<ButtonBuilder>()
      const run=result.older ? result.runId : result.previousRun
      if (run) buttons.addComponents(new ButtonBuilder().setStyle(ButtonStyle.Secondary).setLabel('Older steps')
        .setCustomId(key('page',id)+':'+run+':'+(result.older??0)))
      if (action==='page') buttons.addComponents(new ButtonBuilder().setStyle(ButtonStyle.Secondary).setLabel('Latest steps').setCustomId(key('page',id)))
      await i.editReply({content,components:buttons.components.length?[buttons]:[],allowedMentions:{parse:[]}})
    } catch {
      console.warn('Discord job control unavailable',action,id)
      const content='Could not confirm that action. Check the job card and try again.'
      if (i.deferred || i.replied) await i.editReply({content,components:[]}).catch(()=>{})
      else await i.reply({content,flags:MessageFlags.Ephemeral}).catch(()=>{})
    }
  }
  client.on(Events.InteractionCreate,onInteraction)
  return {
    close:()=>client.off(Events.InteractionCreate,onInteraction),
    async publish(route:Route,view:CardView,messageId:string|null,recoverSince:Date|null,editOnly=false) {
      if (!route.parentId || !route.guildId) throw new Error('A job card requires a progress thread.')
      await verifyRoute(route)
      const channel=route.channelId,body=cardPayload(view,!!launched)
      if (messageId) {
        try {
          await client.rest.patch(Routes.channelMessage(channel,messageId),{body})
          return messageId
        } catch (error) {
          if (!(error instanceof DiscordAPIError) || error.code!==10008) throw error
          // A deleted card can be replaced under the same durable job identity.
        }
      }
      if (editOnly) return null
      if (recoverSince) {
        // A previous POST may have landed before the process recorded the ID.
        // Walk backwards to its attempt time and match our own interactive card.
        let before:string|undefined
        for (;;) {
          const query=new URLSearchParams({limit:'100',...(before?{before}:{})})
          const items=await client.rest.get(Routes.channelMessages(channel),{query}) as APIMessage[]
          const found=items.find(m=>m.author.id===client.user?.id && JSON.stringify(m.components??[]).includes('"custom_id":"'+key('view',view.id)+'"'))
          if (found) {
            await client.rest.patch(Routes.channelMessage(channel,found.id),{body})
            return found.id
          }
          if (items.length<100) break
          const oldest=items.reduce((a,b)=>BigInt(a.id)<BigInt(b.id)?a:b)
          if (Date.parse(oldest.timestamp)<recoverSince.getTime()-60_000) break
          before=oldest.id
        }
      }
      const posted=await client.rest.post(Routes.channelMessages(channel),{body:{...body,
        nonce:discordDeliveryNonce(channel,'card/'+view.id),enforce_nonce:true}}) as APIMessage
      return posted.id
    }
  }
}
