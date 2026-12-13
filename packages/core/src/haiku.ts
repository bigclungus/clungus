const calendar = new Intl.DateTimeFormat('sv-SE', {
  timeZone:'America/Los_Angeles', year:'numeric', month:'2-digit', day:'2-digit',
})

export const pacificDate = (time: Date) => calendar.format(time)
