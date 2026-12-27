import fs from 'node:fs'
import path from 'node:path'
import { createClient, type InValue, type Row } from '@libsql/client'

export async function readPeerDb(dataDir: string, sql: string, args: InValue[] = []): Promise<Row[] | null | Error> {
  const file = path.join(dataDir, 'kimaki.db')
  if (!fs.existsSync(file)) return null
  try {
    const client = createClient({ url: `file:${file}` })
    try {
      return (await client.execute({ sql, args })).rows
    } finally {
      client.close()
    }
  } catch (error) {
    return error as Error
  }
}
