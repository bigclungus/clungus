import { ActionRowBuilder, ApplicationCommandType, ButtonBuilder, ButtonStyle, MessageFlags, ModalBuilder,
  PermissionFlagsBits, TextInputBuilder, TextInputStyle, type Client, type Interaction } from 'discord.js'
import type { FeedbackChange, FeedbackField, FeedbackState, FeedbackStore, FeedbackTarget } from '../../core/src/feedback.js'

export const feedbackName='Clungus feedback'
const permissions=[PermissionFlagsBits.ViewChannel,PermissionFlagsBits.ReadMessageHistory,PermissionFlagsBits.UseApplicationCommands]
const voiceChoices=[
  ['favorite','🔥','Banger (Use this)'],['good','👍','Good'],['bad','👎','Bad'],['out_of_character','🎭','Out of character'],
] as const
const denied='Feedback is unavailable for this message or you no longer have access.'
const prefix='cf1:'

export async function registerFeedback(client:Client,guild:string) {
  const commands=client.application!.commands
  const existing=await commands.fetch({guildId:guild})
  if (!existing.some(c=>c.name===feedbackName && c.type===ApplicationCommandType.Message)) {
    await commands.create({name:feedbackName,type:ApplicationCommandType.Message},guild)
  }
}

function panel(t:FeedbackTarget,s:FeedbackState,notice:string) {
  const key=(action:string)=>[prefix+action,t.channel,t.message,t.reviewer].join(':')
  const button=(action:string,label:string,emoji?:string,selected=false)=>{
    const b=new ButtonBuilder().setCustomId(key(action)).setLabel(label).setStyle(selected?ButtonStyle.Primary:ButtonStyle.Secondary)
    return emoji?b.setEmoji(emoji):b
  }
  const row=(...buttons:ButtonBuilder[])=>new ActionRowBuilder<ButtonBuilder>().addComponents(buttons)
  const components:ActionRowBuilder<ButtonBuilder>[]=[]
  if (t.author==='clungus') {
    components.push(row(...voiceChoices.map(([v,e,l])=>button(v,l,e,s.voice===v)),button('rewrite',s.rewrite?'Edit rewrite':'Rewrite','✏️',!!s.rewrite)))
    components.push(row(button('quiet','Should’ve stayed quiet','🤐',s.participation==='quiet')))
  } else {
    components.push(row(button('reply','Should’ve replied','💬',s.participation==='reply'),button('quiet','Stay quiet','🤐',s.participation==='quiet')))
  }
  const clear=(['voice','participation','rewrite'] as const).filter(f=>s[f]).map(f=>button('undo_'+f,'Undo '+f))
  if (clear.length) components.push(row(...clear))
  return {content:notice+' · [Selected message](https://discord.com/channels/'+t.guild+'/'+t.channel+'/'+t.message+')',
    components,allowedMentions:{parse:[] as never[]}}
}

export function feedbackInteractions(client:Client,guild:string,allowed:Set<string>,store:FeedbackStore) {
  return async (i:Interaction) => {
    const menu=i.isMessageContextMenuCommand() && i.commandName===feedbackName
    if (!menu && !((i.isButton() || i.isModalSubmit()) && i.customId.startsWith(prefix))) return
    try {
      if (!i.inGuild() || i.guildId!==guild || !i.channelId || i.user.bot || !i.memberPermissions?.has(permissions) ||
          !i.channel || !('messages' in i.channel) || !(allowed.has(i.channelId) ||
          (i.channel.isThread() && !!i.channel.parentId && allowed.has(i.channel.parentId)))) {
        await i.reply({content:denied,flags:MessageFlags.Ephemeral});return
      }
      let action='open',messageId:string
      if (i.isMessageContextMenuCommand()) {
        if (i.commandGuildId!==guild) {await i.reply({content:denied,flags:MessageFlags.Ephemeral});return}
        messageId=i.targetId
      } else {
        const match=/^cf1:([a-z_]+):([0-9]{15,20}):([0-9]{15,20}):([0-9]{15,20})$/.exec(i.customId)
        if (!match || match[2]!==i.channelId || match[4]!==i.user.id || !i.message?.flags.has(MessageFlags.Ephemeral) ||
            i.message.author.id!==client.user?.id || i.isModalSubmit()!==(match[1]==='submit')) {
          await i.reply({content:denied,flags:MessageFlags.Ephemeral});return
        }
        action=match[1]!;messageId=match[3]!
      }
      // Discord requires an immediate modal response. The submission rechecks
      // access and fetches the original target again before any write.
      if (action==='rewrite' && i.isButton()) {
        const field=new TextInputBuilder().setCustomId('preferred').setLabel('Preferred reply').setStyle(TextInputStyle.Paragraph)
          .setRequired(true).setMaxLength(2000)
        await i.showModal(new ModalBuilder().setTitle('Rewrite Clungus’s reply')
          .setCustomId(i.customId.replace('cf1:rewrite:','cf1:submit:'))
          .addComponents(new ActionRowBuilder<TextInputBuilder>().addComponents(field)))
        return
      }
      if (i.isMessageContextMenuCommand()) await i.deferReply({flags:MessageFlags.Ephemeral})
      else if (i.isButton() || (i.isModalSubmit() && i.isFromMessage())) await i.deferUpdate()
      else { await i.reply({content:denied,flags:MessageFlags.Ephemeral});return }
      const message=i.isMessageContextMenuCommand()?i.targetMessage:await i.channel.messages.fetch({message:messageId,force:true,cache:false})
      if (message.id!==messageId || message.guildId!==guild || message.channelId!==i.channelId || message.system || message.webhookId || message.messageSnapshots.size) {
        await i.editReply({content:denied,components:[]});return
      }
      let author:FeedbackTarget['author']='human'
      if (message.author.bot) {
        if (message.author.id!==client.user?.id && !await store.historicalSelf(i.channelId,messageId)) {
          await i.editReply({content:'Choose a human message or a Clungus reply.',components:[]});return
        }
        author='clungus'
      }
      const t:FeedbackTarget={guild,channel:i.channelId,message:messageId,reviewer:i.user.id,author}
      let change:FeedbackChange|undefined
      if (action!=='open') {
        let field:FeedbackField,value:string|null
        if (action.startsWith('undo_') && ['voice','participation','rewrite'].includes(action.slice(5))) {
          field=action.slice(5) as FeedbackField;value=null
        } else if (action==='quiet' || (action==='reply' && author==='human')) {field='participation';value=action}
        else if (action==='submit' && i.isModalSubmit()) {field='rewrite';value=i.fields.getTextInputValue('preferred').trim()}
        else if (voiceChoices.some(([v])=>v===action)) {field='voice';value=action}
        else {await i.editReply({content:denied,components:[]});return}
        if ((field!=='participation' && author!=='clungus') || value==='') {await i.editReply(panel(t,await store.review(t),'No change saved'));return}
        change={field,value,interaction:i.id}
      }
      const state=await store.review(t,change)
      const saved=change && (state[change.field]??null)===change.value
      const notice=!change?'Your private feedback':!saved?'Your newer choice is still saved'
        :change.value===null?'Feedback removed':'Feedback saved'
      await i.editReply(panel(t,state,notice))
    } catch {
      // Discord errors can contain response bodies. Exclude them from logs.
      console.warn('Discord feedback interaction unavailable')
      const response={content:'Could not confirm your feedback. Reopen the menu to check.',components:[]}
      if (i.deferred || i.replied) await i.editReply(response).catch(()=>{})
      else await i.reply({...response,flags:MessageFlags.Ephemeral}).catch(()=>{})
    }
  }
}
