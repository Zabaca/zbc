import { describe, expect, test } from 'bun:test'
import type { EnvironmentPlan, InstancePlan } from '../packages/cli/src/engine/plan'
import type { PlanStep } from '../packages/cli/templates/infra/src/types'
import { MAX_WORDS, appliedWords, checkOf, importersOf, judge } from './plan-words'

const instance = (steps: PlanStep[], more: Partial<InstancePlan> = {}): InstancePlan => ({
  name: 'web',
  module: 'cloudflare',
  status: 'change',
  steps,
  ...more,
})
const plan = (...steps: PlanStep[]): EnvironmentPlan => ({
  result: 'change',
  instances: [instance(steps)],
})
const files = [{ path: 'web.ts', content: 'one' }]

function judged(of: EnvironmentPlan) {
  const judgement = judge(of, files)
  if (judgement.failed) throw new Error(judgement.words)
  return judgement
}

const renewed: PlanStep = { action: 'change', what: 'token value', every: true }
const added: PlanStep = { action: 'create', what: 'bucket logs' }

describe('judge', () => {
  test('nothing differs', () => {
    const result = judged(plan({ action: 'keep', what: 'bucket logs' }))
    expect(result.kind).toBe('nothing')
    expect(result.words).toBe('This changes nothing.')
  })

  test('only what every apply does is still nothing', () => {
    const result = judged(plan(renewed))
    expect(result.kind).toBe('nothing')
    expect(result.words).toContain('Every apply also does this: changes token value')
  })

  test('a plain addition beside a renewed token', () => {
    const result = judged(plan(added, renewed))
    expect(result.kind).toBe('adds')
    expect(result.words.split('\n')).toEqual([
      'This only adds 1 thing.',
      '- Adds bucket logs in cloudflare `web`',
      'Every apply also does this: changes token value in cloudflare `web`.',
    ])
  })

  test('a lifecycle rule on a new bucket is part of adding it', () => {
    expect(judged(plan(added, { action: 'create', what: 'lifecycle rule old' })).kind).toBe('adds')
  })

  const changes: Record<string, PlanStep> = {
    'a change': { action: 'change', what: 'AAAA a.test', from: '100::', to: '101::' },
    'a removal': { action: 'delete', what: 'AAAA a.test', from: '100::' },
    'a removal every apply makes': { action: 'delete', what: 'web', every: true },
    'a migration': { action: 'create', what: 'migration 2.sql', why: 'not in the ledger' },
    'a lifecycle rule on a bucket that is there': { action: 'create', what: 'lifecycle rule old' },
    'an app deployed again': { action: 'redeploy', what: 'Worker web', every: true },
    'an unknown': { action: 'unknown', what: 'routes' },
  }
  for (const [name, step] of Object.entries(changes)) {
    test(`${name} is a change`, () => {
      expect(judged(plan({ action: 'create', what: 'queue q' }, step)).kind).toBe('changes')
      expect(judged(plan(step)).words).toContain(step.what)
    })
  }

  test('an instance nothing could be told about is a change', () => {
    const result = judged({
      result: 'unknown',
      instances: [instance([], { reason: 'module "x" has no plan' })],
    })
    expect(result.kind).toBe('changes')
    expect(result.words).toContain('cannot tell what 1 thing would do')
  })

  test('counts what is live apart from what is removed, and says from what to what', () => {
    const change = (what: string): PlanStep => ({ action: 'change', what, from: 'a', to: 'b' })
    const result = judged(plan(change('one'), change('two'), { action: 'delete', what: 'three' }))
    expect(result.words).toStartWith('This changes 2 things that are live and removes 1.')
    expect(result.words).toContain('- Changes one in cloudflare `web`, from a, to b')
  })

  test('names the importers that are not applied', () => {
    const result = judge(plan(added), files, ['walgit'])
    expect(result.words).toContain('Not applied, though they import these: walgit.')
  })

  test('an apply that would stop fails, and says why', () => {
    const stop: PlanStep = { action: 'unknown', what: 'x', why: 'not merged', applyFails: true }
    const result = judge(
      { result: 'unknown', instances: [instance([stop], { applyFails: true })] },
      files,
    )
    expect(result.failed).toBe(true)
    expect(result.words).toContain('not merged')
    expect(checkOf(result, ['web'])).toMatchObject({ conclusion: 'failure', text: '' })
  })

  test('a file that did not load fails, and says why', () => {
    const result = judge(
      { result: 'unknown', instances: [], notLoaded: [{ file: 'web.ts', reason: 'no parse' }] },
      files,
    )
    expect(result.failed).toBe(true)
    expect(result.words).toContain('web.ts could not be loaded: no parse')
  })

  test('words that do not fit say how many are left out, and are a change', () => {
    const many = Array.from(
      { length: 200 },
      (_, i): PlanStep => ({
        action: 'create',
        what: `bucket number-${i}`,
      }),
    )
    const result = judged(plan(...many))
    expect(result.words.length).toBeLessThanOrEqual(MAX_WORDS)
    expect(result.kind).toBe('changes')
    const shown = result.words.split('\n').filter((line) => line.startsWith('- ')).length
    expect(result.words).toEndWith(`${200 - shown} more lines are left out.`)
  })

  test('the digest is the same for the same plan, whatever is kept or listed first', () => {
    const other: PlanStep = { action: 'create', what: 'queue q' }
    expect(judged(plan(added, other)).digest).toBe(
      judged(plan(other, added, { action: 'keep', what: 'zone' })).digest,
    )
    expect(judged(plan(added)).digest).toMatch(/^[0-9a-f]{64}$/)
  })

  test('the digest differs where only the text of a declaration does', () => {
    const before = judge(plan(added), files)
    const after = judge(plan(added), [{ path: 'web.ts', content: 'two' }])
    expect(before.failed || after.failed).toBe(false)
    expect((before as { digest: string }).digest).not.toBe((after as { digest: string }).digest)
  })

  test('the check carries the kind, the instances and the digest', () => {
    const check = checkOf(judge(plan(added), files), ['web'])
    expect(JSON.parse(check.text)).toEqual({
      kind: 'adds',
      instances: ['web'],
      digest: check.digest,
    })
  })
})

describe('what stands around an apply', () => {
  test('importers are followed, and those applied are not named', () => {
    const at = (name: string, ...imports: string[]) => ({ name, imports, paths: [] })
    const all = [at('token'), at('zone', 'token'), at('site', 'zone'), at('other')]
    expect(importersOf(['zone'], ['token', 'zone'], all)).toEqual(['site'])
  })

  test('says what was applied, and how far a failed apply got', () => {
    const log = '→ a:one\n✓ a:one applied\n→ b:two\n'
    expect(appliedWords(log, false)).toBe('The apply failed. Applied: a:one. It stopped in b:two.')
    expect(appliedWords(`${log}✓ b:two applied\n`, true)).toBe('Applied: a:one, b:two.')
  })
})
