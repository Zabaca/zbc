import * as path from 'node:path'
import { defineCommand } from 'citty'
import type { PlanStep } from '../../templates/infra/src/types'
import {
  type EnvironmentPlan,
  type InstancePlan,
  isDifference,
  loadHeld,
  planEnvironment,
} from '../engine/plan'
import { REDACTED } from '../engine/secret-outputs'
import { findProjectRoot } from '../utils/find-project-root'
import { instanceTarget } from '../utils/instance-target'
import { loadConfig } from '../utils/load-config'
import { isVendorMode } from '../utils/subtree'
import { engineIsLinked, readStamp, vendorVintage } from '../utils/vendor-stamp'
import pkg from '../../package.json' with { type: 'json' }

/**
 * What a script reads: nothing would change, something would (a difference, or
 * only what every apply does), could not tell.
 */
export const PLAN_EXIT = { none: 0, change: 2, 'every-apply': 2, unknown: 3 } as const

const MARKS: Record<PlanStep['action'], string> = {
  create: '+ create  ',
  change: '~ change  ',
  delete: '- delete  ',
  redeploy: '> redeploy',
  keep: '= keep    ',
  unknown: '? unknown ',
}

const HEADINGS = {
  change: 'would change',
  'every-apply': 'only what every apply does',
  none: 'nothing would change',
  unknown: "can't tell",
}

function describeStep(step: PlanStep): string[] {
  const why = step.why ? ` (${step.why})` : ''
  const every = step.every ? ' [every apply]' : ''
  const head = `  ${MARKS[step.action]}  ${step.what}${every}`
  if (step.from === undefined && step.to === undefined) return [`${head}${why}`]
  return [
    `${head}${why}`,
    ...(step.from === undefined ? [] : [`                from  ${step.from}`]),
    ...(step.to === undefined ? [] : [`                to    ${step.to}`]),
  ]
}

function describeInstance(instance: InstancePlan): string[] {
  return [
    '',
    `${instance.module}:${instance.name}: ${HEADINGS[instance.status]}`,
    ...(instance.reason ? [`  ${MARKS.unknown}  ${instance.reason}`] : []),
    // What differs first; what every apply does after it.
    ...instance.steps.toSorted((a, b) => Number(late(a)) - Number(late(b))).flatMap(describeStep),
  ]
}

const late = (step: PlanStep): boolean => !!step.every && !isDifference(step)

const differs = (instance: InstancePlan): boolean => instance.steps.some(isDifference)

const summaryLine = (label: string, names: string[]): string[] =>
  names.length ? [`${label} (${names.length}): ${names.join(', ')}`] : []

/** Which instances are which, so a real difference is read before the detail. */
export function summarizePlan(plan: EnvironmentPlan) {
  const named = (status: InstancePlan['status']) =>
    plan.instances
      .filter((each) => each.status === status)
      .map((each) => `${each.module}:${each.name}`)
  return {
    change: named('change'),
    everyApply: named('every-apply'),
    unknown: named('unknown'),
    /** Those of `unknown` that also list a difference. */
    unknownThatChange: plan.instances
      .filter((each) => each.status === 'unknown' && differs(each))
      .map((each) => `${each.module}:${each.name}`),
    none: named('none'),
    /** Whatever else is said of them: an apply would stop there. */
    applyWouldFail: plan.instances
      .filter((each) => each.applyFails)
      .map((each) => `${each.module}:${each.name}`),
    /** By file: nothing in one of these is an instance above. */
    notLoaded: (plan.notLoaded ?? []).map((each) => each.file),
  }
}

/** What is planned beside a file that did not load is not known to be untouched by it. */
const OTHERS_MAY_DIFFER =
  'The others are planned as they loaded, and may differ where they share code with a file above.'

/** Said last, so that no line above it ends the reading as an all-clear. */
function notTheWhole({ notLoaded }: EnvironmentPlan): string {
  if (!notLoaded) return ''
  const files = notLoaded.length === 1 ? '1 file' : `${notLoaded.length} files`
  return `\n\nThis is not the whole environment: ${files} could not be loaded.`
}

/** Said first, so that the rest is not read as the whole environment. */
function describeNotLoaded({ notLoaded, instances }: EnvironmentPlan): string[] {
  if (!notLoaded) return []
  return [
    '',
    `Could not load, so did not plan (${notLoaded.length}):`,
    ...notLoaded.flatMap(({ file, at, reason }) => [
      `  ${MARKS.unknown}  ${file}: ${reason}`,
      ...(at ? [`              at ${at}`] : []),
    ]),
    '',
    instances.length === 0 ? 'Nothing was planned for this environment.' : OTHERS_MAY_DIFFER,
  ]
}

/** The plan as a person reads it. */
export function describePlan(env: string, plan: EnvironmentPlan): string {
  const summary = summarizePlan(plan)
  const unknown = summary.unknown.map((name) =>
    summary.unknownThatChange.includes(name) ? `${name} (and would change)` : name,
  )
  const lines = [
    `Plan for ${env}: what an apply would do now. Nothing was applied.`,
    ...describeNotLoaded(plan),
    ...(plan.reason ? ['', `${MARKS.unknown}  ${plan.reason}`] : []),
    '',
    ...summaryLine('An apply would fail', summary.applyWouldFail),
    ...summaryLine('Would change', summary.change),
    ...summaryLine('Only what every apply does', summary.everyApply),
    ...summaryLine("Can't tell", unknown),
    ...summaryLine('Nothing would change', summary.none),
    ...plan.instances.flatMap(describeInstance),
  ]
  const text = lines.join('\n')
  const redacted = text.includes(REDACTED) ? `${text}\n\n${REDACTED_MEANS}` : text
  return `${redacted}${notTheWhole(plan)}`
}

/** Said under a plan that hid something: a hidden name otherwise reads as a fault. */
const REDACTED_MEANS =
  `${REDACTED} is text equal to a value in secrets.yaml or in a credential variable, hidden ` +
  'wherever it appears. Where it hides a plain name (a Worker, a bucket), that name is stored ' +
  'there too and stays hidden while it is.'

/** The plan as `--json` prints it, with the same word on what was hidden. */
export function jsonPlan(env: string, plan: EnvironmentPlan): string {
  const others = plan.notLoaded && plan.instances.length > 0
  const body = {
    env,
    ...plan,
    ...(others ? { notLoadedMeans: OTHERS_MAY_DIFFER } : {}),
    summary: summarizePlan(plan),
  }
  const text = JSON.stringify(body, null, 2)
  return text.includes(REDACTED)
    ? JSON.stringify({ ...body, redacted: REDACTED_MEANS }, null, 2)
    : text
}

/**
 * Start as a failure, and say so if the run drains with no plan made: a plan
 * that never answers would otherwise end it silently, with exit 0.
 */
function failUnlessPlanned(): () => void {
  let planned = false
  const say = process.stderr.write.bind(process.stderr)
  process.exitCode = 1
  process.once('beforeExit', () => {
    if (planned) return
    process.exitCode = 1
    say('zbc plan: stopped before the plan was made: a plan never answered. Nothing was applied.\n')
  })
  return () => {
    planned = true
  }
}

export const planCommand = defineCommand({
  meta: {
    name: 'plan',
    description:
      'Show what an apply would do, applying nothing. Exit 0: no change; 2: changes; 3: could not tell',
  },
  args: {
    env: {
      type: 'positional',
      description: 'Environment name (e.g., production, preview)',
      required: true,
    },
    instance: {
      type: 'positional',
      description: 'Specific instance to plan (+ its dependencies)',
      required: false,
    },
    only: {
      type: 'string',
      description: 'Comma-separated instances to plan (+ their dependencies)',
      required: false,
    },
    json: {
      type: 'boolean',
      description: 'Print the plan as JSON on stdout',
      default: false,
    },
  },
  async run({ args }) {
    const planned = failUnlessPlanned()
    const target = instanceTarget('plan', args)
    // The plan's own way out, kept from before anything else is redirected.
    const print = process.stdout.write.bind(process.stdout)
    const projectRoot = await findProjectRoot()
    const vintage = vendorVintage({
      vendorMode: await isVendorMode(projectRoot),
      cliVersion: pkg.version,
      stamp: await readStamp(projectRoot),
      engineIsLinked: await engineIsLinked(projectRoot),
    })
    for (const line of vintage.warnings) console.warn(line)

    // Project code too, so held like the instance files.
    const { refused, result: config, error } = await loadHeld({}, () => loadConfig(projectRoot))
    if (!config && refused.length === 0) throw error
    if (config && !config.environments.includes(args.env)) {
      console.error(
        `Unknown environment: "${args.env}". Available: ${config.environments.join(', ')}`,
      )
      process.exit(1)
    }

    const envDir = path.join(projectRoot, 'packages', 'infra', 'environments', args.env)
    const plan = await planEnvironment(projectRoot, envDir, {
      target,
      keepHeld: true,
      refusedAtLoad: refused,
    })

    print(`${args.json ? jsonPlan(args.env, plan) : describePlan(args.env, plan)}\n`)
    planned()
    // Not `process.exit`: a long plan piped to another program must drain.
    process.exitCode = PLAN_EXIT[plan.result]
  },
})
