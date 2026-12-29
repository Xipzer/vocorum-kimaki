import fs from 'node:fs'
import { smallJpeg } from './small-jpeg.ts'

const [from, to, side] = process.argv.slice(2)
const small = smallJpeg(fs.readFileSync(from!), Number(side))
if (small) fs.writeFileSync(to!, small, { mode: 0o600 })
else process.exitCode = 1
