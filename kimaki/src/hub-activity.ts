import type { Bot } from './bot.ts'
import { ALIVE_MOST, hubJson, hubSender, transient } from './hub-sender.ts'
import { backgroundCount, backgroundEnd } from './thread-background.ts'

const ENDS_MS = 10 * 60_000

export function activityProducer(bot:Bot, hello:()=>void) {
  let epoch:string | undefined
  let seq = 0
  let timer:NodeJS.Timeout | undefined
  let renewal:NodeJS.Timeout | undefined
  let previous = ''
  let tellsBackground = false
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
    const digest = JSON.stringify([threads,ended])
    if (!force && digest===previous) return
    previous = digest
    const body = {epoch,seq:++seq,threads,ended}
    hubSender(bot).submit('activity',{latest:true,most:ALIVE_MOST,send:async()=>{
      if (epoch !== body.epoch) return true
      const response = await hubJson(bot.token,`${bot.hubGateway}/hub/activity`,body)
      if (epoch===body.epoch && response.status===409) {stop();hello()}
      return !transient(response.status)
    }})
  }
  return {
    start(value:unknown, background=false) {
      stop()
      tellsBackground=background
      if (typeof value!=='string' || !value) return
      epoch=value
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
