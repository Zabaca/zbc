// Meet as Claude's script reaches it (the space's ADR 0027): the space hands the inbox's part meet's face for Claude's door over the Workspace object, and hands it to nothing else. The rules (the owner's instruction and switch for a send) are the
// inbox's (packages/inbox/test/claude-meet.test.ts); the reads, the drafts and the send are proven over the real core in packages/meet/test/chat-claude.test.ts. What is shown here is the wiring.
import { describe, expect, test } from 'bun:test'
import { createInstall, MEET_FOR_CLAUDE_METHODS } from '@space/workspace'
import declaration from '../../workspace/northfield/workspace.json'
import { inboxEnvOf, type PartsEnv } from '../src/parts'

const install = createInstall(declaration)

describe('the face of meet the inbox is handed for Claude\'s script', () => {
  test('is there where the Worker binds meet\'s stores, with exactly the contract\'s methods, and absent where it does not', () => {
    const bound = { INBOX: {} as never, WORKSPACE: {} as never, ROOMS: {} as never } as unknown as PartsEnv
    expect(Object.keys(inboxEnvOf(bound, install).meet ?? {}).sort()).toEqual([...MEET_FOR_CLAUDE_METHODS].sort())
    expect(inboxEnvOf({ INBOX: {} as never } as unknown as PartsEnv, install).meet).toBeUndefined()
    expect(inboxEnvOf({ INBOX: {} as never, WORKSPACE: {} as never } as unknown as PartsEnv, install).meet).toBeUndefined()
  })
})
