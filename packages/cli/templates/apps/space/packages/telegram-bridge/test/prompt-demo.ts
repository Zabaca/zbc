// Driven by prompt.test.ts under a pseudo-terminal: one visible question, then the hidden one.
// With `--leave-open` it keeps a readline interface open beside the hidden prompt, which is the bug the
// real sign-in had; the test uses it to prove the check can see an echo.
import { createInterface } from 'node:readline/promises'
import { ask, askHidden } from '../src/prompt'

const name = await ask('Name: ')
if (process.argv.includes('--leave-open')) createInterface({ input: process.stdin, output: process.stdout })
const secret = await askHidden('Password: ')
console.log(`got name ${name.length} secret ${secret.length}`)
process.exit(0)
