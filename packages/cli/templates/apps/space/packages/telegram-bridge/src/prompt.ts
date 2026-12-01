/**
 * The two ways the sign-in asks the owner something at their terminal.
 *
 * They are separate on purpose and each owns its terminal for the length of one
 * question. A readline interface left open keeps the terminal in line mode with
 * echo on, so a password typed through `askHidden` while one is open shows on
 * the screen. `ask` therefore opens a readline
 * interface for one question and closes it before returning, and `askHidden`
 * never runs beside one.
 */
import { createInterface } from 'node:readline/promises'

/** One visible answer (a phone number, a code). */
export async function ask(question: string): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stdout })
  try {
    return (await rl.question(question)).trim()
  } finally {
    rl.close()
  }
}

/** One answer with the terminal's echo off, for the password. Refuses to run without a terminal. */
export async function askHidden(question: string): Promise<string> {
  const stdin = process.stdin
  if (!stdin.isTTY) throw new Error('the password must be typed in a terminal')
  process.stdout.write(question)
  stdin.setRawMode(true)
  stdin.resume()
  let line = ''
  return new Promise((resolve) => {
    const onData = (buf: Buffer) => {
      for (const ch of buf.toString('utf8')) {
        if (ch === '\r' || ch === '\n') {
          stdin.setRawMode(false)
          stdin.pause()
          stdin.off('data', onData)
          process.stdout.write('\n')
          return resolve(line)
        }
        if (ch === '\u0003') {
          stdin.setRawMode(false)
          process.exit(130) // Ctrl-C
        }
        if (ch === '\u007f') line = line.slice(0, -1)
        else line += ch
      }
    }
    stdin.on('data', onData)
  })
}
