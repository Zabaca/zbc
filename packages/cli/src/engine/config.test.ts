import { describe, expect, test } from 'bun:test'
import { z } from 'zod'
import { defineModule } from '../../templates/infra/src/define-module'
import { applyInstances } from './apply'
import { destroyInstances } from './destroy'
import { parseInstanceConfig } from './config'

const opts = { secrets: {} as Record<string, string>, projectRoot: '/project' }

/** A module shaped like the ones a consumer writes: nested objects, a union, a record, defaults. */
function web(config: Record<string, unknown>, ran: string[] = [], name = 'web') {
  return defineModule({
    name: 'site',
    configSchema: z.object({
      workdir: z.string(),
      workerSecrets: z
        .array(z.union([z.string(), z.object({ name: z.string(), from: z.string() })]))
        .default([]),
      build: z.object({ command: z.string(), cwd: z.string().default('.') }).optional(),
      headers: z.record(z.string()).default({}),
      emails: z
        .array(z.string())
        .default([])
        .transform((list) => Array.from(new Set(list))),
    }),
    outputs: z.object({}),
    apply: async () => {
      ran.push(`apply:${name}`)
      return {}
    },
    destroy: async () => {
      ran.push(`destroy:${name}`)
    },
  }).instance({ name, config: config as never })
}

describe('a setting the module does not declare', () => {
  test('is refused before the module runs, naming the key, the instance and the module', async () => {
    const ran: string[] = []
    const inst = web({ workdir: 'packages/web', workerSecret: ['TOKEN'] }, ran)
    const error = await applyInstances([inst], opts).catch((e: Error) => e)
    expect(error).toBeInstanceOf(Error)
    expect((error as Error).message).toBe(
      'Instance "web" (module "site") sets "workerSecret", which is not a setting of that module, ' +
        'so the apply would ignore it. Fix the spelling or remove it.',
    )
    expect(ran).toEqual([])
  })

  test('is found inside nested objects and array entries, every one named', () => {
    const inst = web({
      workdir: 'w',
      build: { command: 'bun run build', cwdd: '.' },
      workerSecrets: ['A', { name: 'B', from: 'db', ouput: 'url' }],
    })
    expect(() => parseInstanceConfig(inst)).toThrow(
      'sets "build.cwdd", "workerSecrets.1.ouput", which are not settings of that module',
    )
  })

  test('stops the instances after it, not only its own apply', async () => {
    const ran: string[] = []
    const first = web({ workdir: 'a' }, ran, 'first')
    const bad = web({ workdir: 'b', typo: true }, ran, 'bad')
    await expect(applyInstances([first, bad], opts)).rejects.toThrow('"typo"')
    expect(ran).toEqual(['apply:first'])
  })

  test('is refused by zbc destroy too, before anything is deleted', async () => {
    const ran: string[] = []
    const inst = web({ workdir: 'a', bucketNmae: 'x' }, ran)
    await expect(destroyInstances([inst], opts)).rejects.toThrow('"bucketNmae"')
    expect(ran).toEqual([])
  })
})

describe('what is not reported', () => {
  test('declared keys, defaults, records, union entries and a transform that dedupes a list', () => {
    const inst = web({
      workdir: 'w',
      build: { command: 'x' },
      workerSecrets: ['A', { name: 'B', from: 'db' }],
      headers: { 'x-anything': 'y' },
      emails: ['a@example.com', 'a@example.com'],
    })
    expect(() => parseInstanceConfig(inst)).not.toThrow()
  })

  test('a key set to undefined, which sets nothing', () => {
    expect(() => parseInstanceConfig(web({ workdir: 'w', later: undefined }))).not.toThrow()
  })

  test('a schema that passes unknown keys through keeps them, so they are read', () => {
    const inst = defineModule({
      name: 'open',
      configSchema: z.object({ a: z.string() }).passthrough(),
      outputs: z.object({}),
      apply: async () => ({}),
    }).instance({ name: 'open', config: { a: 'x', b: 'y' } as never })
    expect(parseInstanceConfig(inst)).toEqual({ a: 'x', b: 'y' })
  })

  test('config.ephemeral on the four modules whose old spelling the engine still honours', () => {
    const turso = defineModule({
      name: 'turso',
      configSchema: z.object({ dbName: z.string() }),
      outputs: z.object({}),
      apply: async () => ({}),
      destroy: async () => {},
    }).instance({ name: 'preview-db', config: { dbName: 'x', ephemeral: true } as never })
    expect(() => parseInstanceConfig(turso)).not.toThrow()
  })
})

test('config.ephemeral on any other module is refused, and says where ephemeral goes', () => {
  expect(() => parseInstanceConfig(web({ workdir: 'w', ephemeral: true }))).toThrow(
    '"ephemeral" is set on the instance, beside "config", not inside it.',
  )
})
