import type { Bot } from './bot.ts'
import type { Obligation } from './delivery.ts'
import { journal } from './delivery-store.ts'
import { hubJson, hubSender } from './hub-sender.ts'
import { createLogger } from './logger.ts'

const logger = createLogger('INGRESS')

export type Receipt = (sessionId:string|null, reason?:string)=>void

export function obligationReceipt(bot: Bot, obligation: Obligation | undefined, messageId:string, threadId:string):Receipt | null {
  if (!bot.hubGateway) return ()=>{}
  const db=journal(bot)
  const messageKey=JSON.stringify(['accepted',threadId,messageId])
  const read=db.prepare('SELECT result FROM receipts WHERE id=?')
  const accepted=read.get(messageKey)
  const keep=db.prepare('INSERT OR IGNORE INTO receipts VALUES(?,?)')
  if (!obligation) {
    if (accepted) return null
    return (sessionId,reason)=>{
      if (!reason) keep.run(messageKey,JSON.stringify({sessionId}))
    }
  }
  const {id,revision}=obligation
  const key=JSON.stringify(['delivery',id,revision])
  const post=(body:unknown)=>hubSender(bot).submit(key,{send:async()=>{
    const response=await hubJson(bot.token,`${bot.hubGateway}/hub/delivery/${encodeURIComponent(id)}/ack`,body,'POST')
    return response.ok || [400,404,409].includes(response.status)
  }})
  const saved=read.get(key)
  if(saved){
    post(JSON.parse(String(saved.result)))
    return null
  }
  const finish:Receipt = (sessionId,reason)=>{
    if (reason && bot.features.ingress.closing()) return logger.log(`message ${messageId} is left for the next start: ${reason}`)
    const body={messageId,threadId,sessionId,revision,outcome:reason?'undelivered':'accepted',...(reason && {reason})}
    db.exec('BEGIN IMMEDIATE')
    try {
      if (!reason) keep.run(messageKey,JSON.stringify({sessionId,id,revision}))
      keep.run(key,JSON.stringify(body))
      db.exec('COMMIT')
    } catch (error) { db.exec('ROLLBACK'); throw error }
    post(body)
  }
  if (accepted) {
    const prior=JSON.parse(String(accepted.result))
    if (prior.id !== id || prior.revision >= revision) {
      finish(prior.sessionId)
      return null
    }
  }
  return finish
}
