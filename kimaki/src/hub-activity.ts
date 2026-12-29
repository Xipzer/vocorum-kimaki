import type { Bot } from './bot.ts'
import { ALIVE_MOST, hubJson, hubSender, transient } from './hub-sender.ts'
import { backgroundCount, backgroundEnd } from './thread-background.ts'

const ENDS_MS = 10 * 60_000
export const AGENT_NOW_FEATURE = 'agent-now-v1'

export function activityProducer(bot:Bot, hello:()=>void) {
  let epoch:string | undefined
  let seq = 0
  let timer:NodeJS.Timeout | undefined
  let renewal:NodeJS.Timeout | undefined
  let previous = ''
  let tellsBackground = false
  let taken: Map<string,string> | null = null
  function news() {
    if (!taken) return []
    return Object.entries(bot.store.getState().threads).flatMap(([id,{runsOn}])=>{
      if (!runsOn) return []
      const {model:{providerID,id:name,variant},tokens,percent,at}=runsOn
      const said={id,model:`${providerID}/${name}`,...(variant && {effort:variant}),...(tokens===null ? {context:null} : percent!==undefined && {context:percent})}
      const key=JSON.stringify(said)
      return taken!.get(id)===key ? [] : [{key,entry:{...said,at}}]
    })
  }
  function stop() {
    epoch = undefined
    clearTimeout(timer); clearInterval(renewal)
    timer = renewal = undefined
  }
  function snapshot(force=false) {
    if (!epoch) return
    const threads = Object.entries(bot.store.getState().threads).flatMap(([id,v])=>{
      const running = !!v.turn
      const workers = Object.values(v.children).some(child=>child.running)
      const waiting = !!(Object.keys(v.forms).length || Object.keys(v.permissions).length)
      const background = tellsBackground ? backgroundCount(v) : 0
      return running || workers || waiting || background ? [{id,running,workers,waiting,...(v.turn && {startedAt:v.turn.startedAt}),...(background && {background,...backgroundEnd(v)})}] : []
    })
    const ended = Object.entries(bot.store.getState().threads).flatMap(([id,v])=>
      v.ended && !v.turn && Date.now()-v.ended.at<ENDS_MS ? [{id,how:v.ended.how,at:v.ended.at}] : [])
    const told = news(), digest = JSON.stringify([threads,ended,told.map(({key})=>key)])
    if (!force && digest===previous) return
    previous = digest
    const body = {epoch,seq:++seq,threads,ended,...(taken && {now:told.map(({entry})=>entry)})}
    hubSender(bot).submit('activity',{latest:true,most:ALIVE_MOST,send:async()=>{
      if (epoch !== body.epoch) return true
      const response = await hubJson(bot.token,`${bot.hubGateway}/hub/activity`,body)
      if (epoch===body.epoch && response.status===409) {stop();hello()}
      if (response.ok && told.length) {
        for (const {key,entry} of told) taken?.set(entry.id,key)
        if (previous===digest) previous=JSON.stringify([threads,ended,[]])
      }
      return !transient(response.status)
    }})
  }
  return {
    start(value:unknown, background=false, agentNow=false) {
      stop()
      tellsBackground=background
      const known=typeof value==='string' && value!==''
      const {threads}=bot.store.getState()
      taken=known && agentNow ? new Map([...(taken ?? [])].filter(([id])=>threads[id] && !threads[id].turn)) : null
      if (!known) return
      epoch=value as string
      snapshot(true)
      renewal=setInterval(()=>snapshot(true),10_000).unref()
    },
    changed() {
      if (!epoch || timer) return
      timer=setTimeout(()=>{timer=undefined;snapshot()},120).unref()
    },
    stop,
  }
}
