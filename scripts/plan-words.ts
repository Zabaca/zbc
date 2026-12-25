#!/usr/bin/env bun
/**
 * What a plan means, for the person who is asked to say yes to it: a kind, a
 * few lines of words, and a digest that names exactly this change. It reads
 * what `zbc plan --json` printed and the declarations, and reaches no network.
 * production.yml posts the result as the check `plan production`.
 */
import { createHash } from 'node:crypto'
import * as fs from 'node:fs'
import * as path from 'node:path'
import {
  type EnvironmentPlan,
  type InstancePlan,
  isDifference,
} from '../packages/cli/src/engine/plan'
import type { PlanStep } from '../packages/cli/templates/infra/src/types'
import { type InstancePaths, readEnvironment } from './affected-instances'

export type Kind = 'nothing' | 'adds' | 'changes'

/** A declaration's file, or the wrangler config of its `workdir`. */
export interface Declaration {
  path: string
  content: string
}

export type Judgement =
  | { failed: false; kind: Kind; digest: string; words: string }
  /** An apply would stop, or a file did not load: nobody is asked for a yes to that. */
  | { failed: true; words: string }

export const MAX_WORDS = 3000
/** The most that either closing line may take of them. */
const MAX_LINE = 600

interface Item {
  instance: InstancePlan
  step: PlanStep
}

const oneLine = (text: string): string => text.replace(/\s+/g, ' ').trim()

const cut = (text: string, max: number): string =>
  text.length <= max ? text : `${text.slice(0, max - 1)}…`

const things = (count: number): string => `${count} ${count === 1 ? 'thing' : 'things'}`

const named = (instance: InstancePlan): string => `${instance.module} \`${instance.name}\``

/**
 * A plain addition: the plan says nothing more about it. A lifecycle rule that
 * is new on a bucket that is there is not one, since it deletes.
 */
function plain({ instance, step }: Item): boolean {
  if (step.action !== 'create' || step.why) return false
  if (!step.what.startsWith('lifecycle rule ')) return true
  return instance.steps.some((s) => s.action === 'create' && s.what.startsWith('bucket '))
}

/** What is said line by line: what differs, what is deployed again, what cannot be told. */
const listed = (step: PlanStep): boolean =>
  isDifference(step) || step.action === 'redeploy' || step.action === 'unknown'

const VERBS: Record<PlanStep['action'], string> = {
  create: 'Adds',
  change: 'Changes',
  delete: 'Removes',
  redeploy: 'Deploys again',
  unknown: 'Cannot tell about',
  keep: 'Keeps',
}

function lineFor({ instance, step }: Item): string {
  const from = step.from === undefined ? '' : `, from ${step.from}`
  const to = step.to === undefined ? '' : `, to ${step.to}`
  const why = step.why ? ` (${step.why})` : ''
  return oneLine(`- ${VERBS[step.action]} ${step.what} in ${named(instance)}${from}${to}${why}`)
}

function sentence(items: Item[], others: number, kind: Kind): string {
  const count = (action: PlanStep['action']) => items.filter((i) => i.step.action === action).length
  const [adds, changes, removes, again] = (['create', 'change', 'delete', 'redeploy'] as const).map(
    count,
  ) as [number, number, number, number]
  const unknown = count('unknown') + others
  if (kind === 'nothing') return 'This changes nothing.'
  if (kind === 'adds') return `This only adds ${things(adds)}.`
  const parts = [
    ...(adds ? [`adds ${things(adds)}`] : []),
    ...(changes ? [`changes ${things(changes)} that ${changes === 1 ? 'is' : 'are'} live`] : []),
    ...(removes ? [`removes ${adds || changes ? removes : things(removes)}`] : []),
    ...(again ? [`deploys ${again} ${again === 1 ? 'app' : 'apps'} again`] : []),
    ...(unknown ? [`cannot tell what ${things(unknown)} would do`] : []),
  ]
  const last = parts.pop()!
  return `This ${parts.length ? `${parts.join(', ')} and ${last}` : last}.`
}

/** The sha256 of the steps that are not `keep`, and of the declarations. */
export function digestOf(plan: EnvironmentPlan, declarations: Declaration[]): string {
  const instances = plan.instances
    .map((instance) => [
      instance.name,
      instance.reason !== undefined,
      instance.steps
        .filter((step) => step.action !== 'keep')
        .map((s) => JSON.stringify([s.action, s.what, s.from, s.to, s.why, s.every === true]))
        // An API may list the same things in another order next time.
        .toSorted(),
    ])
    .toSorted((a, b) => String(a[0]).localeCompare(String(b[0])))
  const files = declarations
    .map((d) => [d.path, d.content])
    .toSorted((a, b) => a[0]!.localeCompare(b[0]!))
  return createHash('sha256').update(JSON.stringify({ instances, files })).digest('hex')
}

/** Why nobody can be asked, or nothing where they can. */
function stops(plan: EnvironmentPlan): string[] {
  const notLoaded = (plan.notLoaded ?? []).map(
    (each) => `- ${each.file} could not be loaded: ${each.reason}`,
  )
  const failing = plan.instances.flatMap((instance) => {
    const steps = instance.steps.filter((step) => step.applyFails)
    if (!instance.applyFails && steps.length === 0) return []
    const why = [instance.reason, ...steps.map((s) => s.why ?? s.what)].filter(Boolean)
    return [`- ${named(instance)} would stop an apply: ${why.join('; ')}`]
  })
  return [...notLoaded, ...failing].map(oneLine)
}

/**
 * `importers` are the instances that import what was planned for and are not
 * applied with it.
 */
export function judge(
  plan: EnvironmentPlan,
  declarations: Declaration[],
  importers: string[] = [],
): Judgement {
  const stopped = stops(plan)
  if (stopped.length > 0) {
    const words = ['This cannot be applied as it is.', ...stopped].join('\n')
    return { failed: true, words: cut(words, MAX_WORDS) }
  }

  const all = plan.instances.flatMap((instance) =>
    instance.steps.map((step) => ({ instance, step })),
  )
  const items = all.filter(({ step }) => listed(step))
  /** Said of an instance, or of the whole plan, and by no step of it. */
  const untold = [
    ...(plan.reason ? [`- Cannot tell: ${plan.reason}`] : []),
    ...plan.instances
      .filter((instance) => instance.reason !== undefined)
      .map((instance) => `- Cannot tell about ${named(instance)}: ${instance.reason}`),
  ].map(oneLine)

  let kind: Kind = 'changes'
  if (untold.length === 0) {
    if (items.length === 0) kind = 'nothing'
    else if (items.every(plain)) kind = 'adds'
  }

  const every = all.filter(({ step }) => step.every && !listed(step) && step.action !== 'keep')
  const closing = [
    ...(every.length
      ? [
          cut(
            oneLine(
              `Every apply also does this: ${every
                .map(({ instance, step }) => `${step.action}s ${step.what} in ${named(instance)}`)
                .join(', ')}.`,
            ),
            MAX_LINE,
          ),
        ]
      : []),
    ...(importers.length
      ? [cut(`Not applied, though they import these: ${importers.join(', ')}.`, MAX_LINE)]
      : []),
  ]

  const lines = [...untold, ...items.map(lineFor)]
  const assemble = (shown: number): string => {
    const left = lines.length - shown
    return [
      sentence(items, untold.length, kind),
      ...lines.slice(0, shown),
      ...closing,
      ...(left ? [`${left} more ${left === 1 ? 'line is' : 'lines are'} left out.`] : []),
    ].join('\n')
  }
  let shown = lines.length
  if (assemble(shown).length > MAX_WORDS) {
    // Nobody can say yes to "only adds" without seeing what.
    kind = 'changes'
    while (shown > 0 && assemble(shown).length > MAX_WORDS) shown--
  }

  return { failed: false, kind, digest: digestOf(plan, declarations), words: assemble(shown) }
}

/** The instances that import one of these, directly or not, and are not in `applied`. */
export function importersOf(
  names: string[],
  applied: string[],
  instances: InstancePaths[],
): string[] {
  const found = new Set(names)
  for (let before = 0; before !== found.size; ) {
    before = found.size
    for (const each of instances) {
      if (each.imports.some((dep) => found.has(dep))) found.add(each.name)
    }
  }
  return Array.from(found)
    .filter((name) => !applied.includes(name))
    .toSorted()
}

/** What an apply did, read from the engine's `→ module:name` and `✓ … applied` lines. */
export function appliedWords(log: string, succeeded: boolean): string {
  const started = Array.from(log.matchAll(/^→ (\S+:\S+)$/gm), (m) => m[1]!)
  const done = Array.from(log.matchAll(/^✓ (\S+:\S+) applied$/gm), (m) => m[1]!)
  const applied = done.length ? `Applied: ${done.join(', ')}.` : 'Nothing was applied to the end.'
  if (succeeded) return applied
  const at = started.filter((name) => !done.includes(name))
  const where = at.length ? ` It stopped in ${at.join(', ')}.` : ''
  return cut(`The apply failed. ${applied}${where}`, MAX_WORDS)
}

/** The check as production.yml posts it. */
export interface Check {
  conclusion: 'success' | 'failure'
  summary: string
  text: string
  digest: string
}

export function checkOf(judgement: Judgement, instances: string[]): Check {
  if (judgement.failed) {
    return { conclusion: 'failure', summary: judgement.words, text: '', digest: '' }
  }
  const { kind, digest, words } = judgement
  return {
    conclusion: 'success',
    summary: words,
    text: JSON.stringify({ kind, instances, digest }),
    digest,
  }
}

const NO_PLAN: EnvironmentPlan = { result: 'none', instances: [] }

const USAGE = `usage:
  plan-words.ts known <env> <instances>
  plan-words.ts check <env> <instances> <plan.json>
  plan-words.ts applied <log> <exit code>`

if (import.meta.main) {
  const [verb, first, second, third] = process.argv.slice(2)
  const root = path.resolve(import.meta.dir, '..')
  const environment = () =>
    readEnvironment(root, path.join(root, 'packages', 'infra', 'environments', first!))
  const names = (second ?? '').split(',').filter(Boolean)

  if (verb === 'applied' && first && second) {
    const log = fs.existsSync(first) ? fs.readFileSync(first, 'utf8') : ''
    console.log(appliedWords(log, second === '0'))
  } else if (verb === 'known' && first && names.length) {
    const known = new Set((await environment()).map((each) => each.name))
    const strangers = names.filter((name) => !known.has(name))
    if (strangers.length) {
      console.error(`no such instance in ${first}: ${strangers.join(', ')}`)
      process.exit(1)
    }
  } else if (verb === 'check' && first && second !== undefined) {
    // No instance changed its declaration: there is nothing to plan.
    let judgement: Judgement = judge(NO_PLAN, [])
    if (names.length) {
      const plan: EnvironmentPlan = JSON.parse(fs.readFileSync(third!, 'utf8'))
      const instances = await environment()
      const planned = plan.instances.map((each) => each.name)
      const declarations = instances
        .filter((each) => planned.includes(each.name))
        .flatMap((each) => each.declaration ?? [])
        .filter((file) => fs.existsSync(path.join(root, file)))
        .map((file) => ({ path: file, content: fs.readFileSync(path.join(root, file), 'utf8') }))
      judgement = judge(plan, declarations, importersOf(names, planned, instances))
    }
    console.log(JSON.stringify(checkOf(judgement, names)))
  } else {
    console.error(USAGE)
    process.exit(2)
  }
}
