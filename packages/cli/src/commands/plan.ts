import * as path from 'node:path'
import { defineCommand } from 'citty'
import type { PlanStep } from '../../templates/infra/src/types'
import { type EnvironmentPlan, type InstancePlan, planEnvironment } from '../engine/plan'
import { findProjectRoot } from '../utils/find-project-root'
import { instanceTarget } from '../utils/instance-target'
import { loadConfig } from '../utils/load-config'
import { isVendorMode } from '../utils/subtree'
import { engineIsLinked, readStamp, vendorVintage } from '../utils/vendor-stamp'
import pkg from '../../package.json' with { type: 'json' }

/** What a script reads: nothing would change, something would, could not tell. */
export const PLAN_EXIT = { none: 0, change: 2, unknown: 3 } as const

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
  none: 'nothing would change',
  unknown: "can't tell",
}

function describeStep(step: PlanStep): string[] {
  const why = step.why ? ` (${step.why})` : ''
  const head = `  ${MARKS[step.action]}  ${step.what}`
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
    ...instance.steps.flatMap(describeStep),
  ]
}

/** The plan as a person reads it. */
export function describePlan(env: string, plan: EnvironmentPlan): string {
  const count = (status: InstancePlan['status']) =>
    plan.instances.filter((each) => each.status === status).length
  return [
    `Plan for ${env}: what an apply would do now. Nothing was written.`,
    ...plan.instances.flatMap(describeInstance),
    '',
    `${count('change')} would change, ${count('none')} would not, ${count('unknown')} can't tell.`,
  ].join('\n')
}

export const planCommand = defineCommand({
  meta: {
    name: 'plan',
    description:
      'Show what an apply would do, writing nothing. Exit 0: no change; 2: changes; 3: could not tell',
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

    const config = await loadConfig(projectRoot)
    if (!config.environments.includes(args.env)) {
      console.error(
        `Unknown environment: "${args.env}". Available: ${config.environments.join(', ')}`,
      )
      process.exit(1)
    }

    const envDir = path.join(projectRoot, 'packages', 'infra', 'environments', args.env)
    const plan = await planEnvironment(projectRoot, envDir, { target, keepHeld: true })

    print(
      args.json
        ? `${JSON.stringify({ env: args.env, ...plan }, null, 2)}\n`
        : `${describePlan(args.env, plan)}\n`,
    )
    // Not `process.exit`: a long plan piped to another program must drain.
    process.exitCode = PLAN_EXIT[plan.result]
  },
})
