// Only expose the short planner summary. A checkpoint may also carry internal
// commands and error details, and older sessions have no agenda at all.
type Step = {label:string; status:'done'|'active'|'pending'|'blocked'}
const statuses=new Set<Step['status']>(['done','active','pending','blocked'])

function line(value:unknown,limit:number) {
  if (typeof value!=='string') return
  return value.replace(/[\s\p{Cc}\p{Cf}]+/gu,' ').trim().slice(0,limit) || undefined
}

export function craftAgenda(view:Record<string,unknown>) {
  const checklist:Step[]=[]
  if (Array.isArray(view.checklist)) {
    for (const item of view.checklist) {
      if (!statuses.has(item?.status)) continue
      const label=line(item.label,80)
      if (label) checklist.push({label,status:item.status})
      if (checklist.length===8) break
    }
  }
  return {
    objective:line(view.objective,180),
    checklist:checklist.length ? checklist : undefined,
  }
}
