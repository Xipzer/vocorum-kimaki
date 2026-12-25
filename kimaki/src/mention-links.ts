import path from 'node:path'
import { readState, saveState } from './fork-state.ts'
import { createLogger } from './logger.ts'

const logger = createLogger('MENTIONS')

type Link = { hubId: string; discordId: string; name?: string }
const snowflake = (id: unknown): id is string => typeof id === 'string' && /^\d{1,20}$/.test(id)
const valid = (row: Link) => row && snowflake(row.hubId) && snowflake(row.discordId)
const textFields = new Set(['content','description','title','text','value','name'])

export function mentionLinks(dataDir: string, peers: readonly string[], hub: boolean, local: (id:string)=>boolean = ()=>false) {
  const file = (dir:string) => path.join(dir,'mention-links.json')
  const read = (dir:string): {links:Link[]; names:Record<string,string>} => {
    try {
      const state=readState(file(dir))
      return {links:Array.isArray(state.links) ? state.links.filter(valid) : [], names:state.names ?? {}}
    } catch { return {links:[],names:{}} }
  }
  const own=read(dataDir)
  let warned = false
  const save = () => {
    try { saveState(file(dataDir),own) }
    catch {
      if (!warned) logger.warn('Could not persist mention links; keeping the last readable file.')
      warned = true
    }
  }
  const lookup = () => {
    const other=peers.map(read)
    const links=hub ? own.links : other.flatMap(p=>p.links)
    const names=Object.assign({},...other.map(p=>p.names),own.names)
    const target=(id:string)=>{
      const link=links.find(pair=>pair.discordId===id || pair.hubId===id)
      if (link) return hub ? link.hubId : link.discordId
      return local(id) || own.names[id] ? id : undefined
    }
    const rewrite=(text:string)=>text.replace(/<@!?(\d{1,20})>/g,(raw,id:string)=>{
      const replacement=target(id)
      if (replacement) return replacement===id ? raw : `<@${replacement}>`
      const name=String(names[id] ?? `user-${id}`).replace(/[^\p{L}\p{N}_.-]/gu,'').slice(0,64)
      return `@${/^(here|everyone)$/i.test(name) ? '\u200b' : ''}${name || `user-${id}`}`
    })
    return {rewrite,target}
  }
  function json(text:string) {
    if (!text.includes('<@') && !text.includes('allowed_mentions')) return text
    const {rewrite,target}=lookup()
    return JSON.stringify(JSON.parse(text), (key,value)=>{
      if (key==='allowed_mentions' && Array.isArray(value?.users)) return {...value,users:value.users.map(target).filter(Boolean)}
      return typeof value==='string' && textFields.has(key) ? rewrite(value) : value
    })
  }
  return {
    update(rows:unknown) {
      if (!hub || !Array.isArray(rows) || !rows.every(valid)) return
      if (JSON.stringify(own.links)===JSON.stringify(rows)) return
      own.links=rows; save()
    },
    remember(id:string,name:string) {
      if (!snowflake(id) || !name || own.names[id]===name) return
      own.names[id]=name.slice(0,80); save()
    },
    forAgent(id:string) { return own.links.find(link=>link.hubId===id)?.discordId ?? id },
    isOwner(id:string) { return [own,...peers.map(read)].some(({links})=>links.some(link=>link.hubId===id || link.discordId===id)) },
    forHub(id:string) { return own.links.find(link=>link.discordId===id)?.hubId ?? id },
    body<T>(value:T):T {
      if (typeof value==='string') return json(value) as T
      if (value instanceof FormData) {
        const payload=value.get('payload_json')
        if (typeof payload==='string') value.set('payload_json',json(payload))
      }
      return value
    },
  }
}
