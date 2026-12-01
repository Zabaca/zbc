import { describe, expect, test } from 'bun:test'
import { fileURLToPath } from 'node:url'

/**
 * The 2FA password must not echo. That is a property of a terminal, so it is tested under a real
 * pseudo-terminal (python's pty module drives the demo as a person at a keyboard would).
 */
const PTY_DRIVER = `
import os, pty, select, sys, time
argv = sys.argv[1:]
pid, fd = pty.fork()
if pid == 0:
    os.execvp(argv[0], argv)
out = b""
def read_until(marker, timeout=15):
    global out
    end = time.time() + timeout
    while marker.encode() not in out and time.time() < end:
        r, _, _ = select.select([fd], [], [], 0.2)
        if r:
            try:
                chunk = os.read(fd, 4096)
            except OSError:
                return
            if not chunk:
                return
            out += chunk
read_until("Name: ")
if b"Name: " not in out:
    sys.stdout.write("DEMO NEVER ASKED: " + out.decode(errors="replace"))
    sys.exit(3)
os.write(fd, b"visibleanswer\\r")
read_until("Password: ")
time.sleep(0.3)
os.write(fd, b"hunter2secret\\r")
read_until("got name")
time.sleep(0.2)
sys.stdout.write(out.decode(errors="replace"))
`

const available = Bun.spawnSync(['python3', '-c', 'import pty']).exitCode === 0

function drive(...extra: string[]): string {
  const demo = fileURLToPath(new URL('./prompt-demo.ts', import.meta.url))
  const run = Bun.spawnSync(['python3', '-I', '-c', PTY_DRIVER, 'bun', demo, ...extra], { env: { PATH: process.env.PATH ?? '', TERM: 'xterm' } })
  return run.stdout.toString() || `(no output; exit ${run.exitCode}; ${run.stderr.toString()})`
}

describe.skipIf(!available)('the sign-in prompts under a terminal', () => {
  test('the visible answer is shown and the password is not', () => {
    const screen = drive()
    expect(screen).toContain('visibleanswer')
    expect(screen).toContain('got name 13 secret 13')
    expect(screen).not.toContain('hunter2secret')
  })

  test('the check can see an echo: with a readline interface left open, the password shows (the bug this guards)', () => {
    const screen = drive('--leave-open')
    expect(screen).toContain('hunter2secret')
  })
})
