// The rooms of a computer, as a program of its own, so that nobody waits while it looks through large folders:
//
//   node --experimental-strip-types serve.ts <whose rooms>
//
// One line of JSON for a question on stdin, `{ request, op, … }`, and one for the answer on stdout, `{ request, status, body }`. When
// stdin ends, every room is closed and this ends. `sum`: which room the one who asks knows (roomSum).
import readline from 'node:readline'
import { RoomError } from './files.ts'
import { RoomHost, roomSum } from './host.ts'

const host = new RoomHost(process.argv[2]!), said = new Set<Promise<void>>(), sum = roomSum()
const say = (o: object) => void process.stdout.write(`${JSON.stringify(o)}\n`)
async function answer(line: string) {
  const { request, op, sum: theirs, ...q } = JSON.parse(line) as { request: string; op: string; sum?: string }
  try {
    if (theirs !== undefined && theirs !== sum) throw new RoomError(409, 'The hub and Kimaki on that computer are not of the same version. Update the older one first.')
    say({ request, status: 200, body: await host.ask(op, q) })
  } catch (error) { say({ request, status: error instanceof RoomError ? error.status : 500, body: { error: (error as Error).message } }) }
}
const lines = readline.createInterface({ input: process.stdin })
lines.on('line', (line) => { const one = answer(line).catch((error) => console.error('[room]', (error as Error).message)); said.add(one); void one.finally(() => said.delete(one)) })
let ending = false
const end = async () => { if (ending) return; ending = true; await host.stop(); await Promise.race([Promise.all(said), new Promise((r) => setTimeout(r, 3_000))]); process.exit(0) }
lines.on('close', end)
process.on('SIGTERM', end); process.on('SIGINT', end)
