import { writeFile } from 'node:fs/promises'
import { text } from 'node:stream/consumers'
import { credentials } from './auth.mjs'

if (process.stdin.isTTY) throw new Error('Pipe password and Base32 key on separate lines.')
const [password, secret] = (await text(process.stdin)).split('\n')
await writeFile(process.argv[2], JSON.stringify(await credentials(password, secret)), { mode: 0o600, flag: 'wx' })
