const anchor=Date.now()-3*60_000
const at=seconds=>new Date(anchor+seconds*1000).toISOString()
const inference=(eventId,step,offset,elapsedMs,inputTokens,outputTokens)=>({eventId,step,kind:'inference',command:'Model inference',outcome:elapsedMs===undefined?'started':'done',startedAt:at(offset),elapsedMs,model:'deepseek-v4.1-flash',inputTokens,outputTokens})
const tool=(eventId,step,offset,command,elapsedMs,exitCode=0,outputBytes)=>({eventId,step,kind:'tool',command,outcome:'exit '+exitCode,startedAt:at(offset),elapsedMs,exitCode,outputBytes})

export const preview={
  overview:{jobs:[{status:'running',count:1},{status:'waiting',count:1},{status:'completed',count:1},{status:'failed',count:1}],
    outbox:[],holds:[],services:['gateway','worker','temporal','postgres','relaypool'].map(name=>
      ({unit:'clungus-'+name+'.service',state:'active',detail:'running'})),
    inference:['chat','job','vision'].map(role=>({role,routes:[{id:'deepseek',model:'deepseek-v4.1-flash',slots:4,
      effort:role==='job'?'high':undefined}]}))},
  dreams:{schedule:{paused:false,next:at(4200),last:at(-12000),running:0},
    reviews:[{channel:'clungus-lab',windowEnd:at(-12000),throughSeq:81}],
    notes:[{channel:'clungus-lab',windowEnd:at(-12000),kind:'memory',anchorSeq:77,
      body:'The daily haiku belongs on the site. Keep the channel quiet unless publication needs attention.'}]},
  memories:{index:'# Clungus memory index\n\n- [sample-notes.md](memory/sample-notes.md)\n- [sample-links.md](memory/sample-links.md)\n',
    files:[
      {name:'sample-links.md',text:'# Sample links\n\nA made-up bookmark for the dashboard preview.\n'},
      {name:'sample-notes.md',text:'# Sample notes\n\nThis file is invented for the preview. Live memories come from the worker volume.\n'},
    ],
    limits:{fileLimit:1200,maxFiles:24},revision:'preview0'},
  jobs:[
    {id:'memory',status:'running',objective:'Update the dream memory pipeline\n\nLoad a short memory index into the prompt, then let each dream maintain the linked notes. Verify the dream worker and the first scheduled run before reporting completion.',detail:'Running inference · Step 24',updatedAt:at(172),canControl:true},
    {id:'haiku',status:'completed',objective:'Publish the daily haiku',detail:'The haiku passed verification and was published to the site.',updatedAt:at(-240)},
    {id:'assets',status:'waiting',objective:'Refresh the site artwork',detail:'Waiting for the group to choose a direction for the artwork.',updatedAt:at(-630),canControl:true},
    {id:'deploy',status:'failed',objective:'Check the staging deploy',detail:'The build exited with code 1.',updatedAt:at(-995)},
  ],
  traces:{
    memory:{runId:'a',steps:[
      tool(5,19,10,'git status',82,0,163),
      inference(10,20,14,2100,16520,210),
      tool(15,20,17,'grep -n … packages/dreaming/src/activities.ts',104,0,2112),
      inference(24,21,29,3610,19493,427),
      tool(31,21,35,'edit_file (activities.ts)',215,0,492),
      tool(36,22,57,'pnpm test',4210,1,2531),
      inference(41,22,64,2090,31488,578),
      tool(49,23,85,'read_file (workflow.ts)',274,0,2400),
      tool(53,23,95,'pnpm test',3984,0,686),
      inference(58,24,172,undefined,undefined,undefined),
    ]},
    haiku:{runId:'b',steps:[tool(6,1,-310,'temporal schedule describe',185,0,1640),tool(13,2,-275,'curl (haiku.json)',424,0,240),inference(16,3,-249,3800,6144,48)]},
    assets:{runId:'c',steps:[tool(4,1,-682,'find (artwork)',90,0,870),inference(9,2,-660,2930,10240,274)]},
    deploy:{runId:'d',steps:[tool(4,1,-1010,'pnpm build',2911,1,7360)]},
  },
}
