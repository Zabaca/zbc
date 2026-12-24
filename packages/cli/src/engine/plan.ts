// `zbc plan`: what an apply would do, in apply's order, writing nothing
// (ADR-0029). The order and the refusals are apply's own functions; what each
// instance would do is its module's `plan`; everything the engine cannot tell
// it reports as `unknown`.

import { realpathSync } from 'node:fs'
import * as path from 'node:path'
import { format } from 'node:util'
import { createApplyContext } from '../../templates/infra/src/context'
import type {
  ApplyContext,
  ModuleInstance,
  OutputRef,
  PlanStep,
} from '../../templates/infra/src/types'
import { checkConfigs } from './check'
import { parseInstanceConfig } from './config'
import { discoverEach } from './discover'
import { keepSignIn, ROOT_HELD_BY_BROKER } from './key-broker'
import { collectingRefusals, holdReadOnly, WriteRefused } from './read-only'
import {
  assertEphemeralDestroyable,
  assertRotationSafe,
  isEphemeral,
  resolveOrder,
} from './resolve'
import { declaredSecrets } from './secret-outputs'
import { loadRunSecrets, runWording, type Say } from './secrets'

/** `every-apply`: nothing differs, and an apply still does what it always does. */
export type PlanStatus = 'change' | 'every-apply' | 'none' | 'unknown'

export interface InstancePlan {
  name: string
  module: string
  /** `unknown` when any part could not be told, whatever else is listed. */
  status: PlanStatus
  /** Why nothing could be told about this instance. */
  reason?: string
  /** An apply would refuse this instance's config, or stop at one of its steps. */
  applyFails?: true
  steps: PlanStep[]
}

/** A file of the environment that could not be loaded. Nothing in it is planned. */
export interface NotLoaded {
  file: string
  /** The line that failed, `path:line` from the project's root, when it is known. */
  at?: string
  reason: string
}

export interface EnvironmentPlan {
  result: PlanStatus
  /** Why the plan as a whole can't be trusted: something refused as files loaded. */
  reason?: string
  /** Set when a file could not be loaded; the result is then `unknown`. */
  notLoaded?: NotLoaded[]
  /** In the order an apply would run them. */
  instances: InstancePlan[]
}

export interface PlanInstancesOptions {
  secrets: Record<string, string>
  projectRoot: string
  target?: string | string[]
  envLabel?: string
  /** Leave the hold and the redaction on: the process does nothing after this. */
  keepHeld?: boolean
  /** Why no instance can be told, whatever its own plan answers. */
  reason?: string
  /** Puts what is printed in the CLI's words, after it is redacted. */
  say?: Say
}

const UNKNOWN_OUTPUT = Symbol.for('zbc.plan.unknownOutput')
const ACTIONS = new Set(['create', 'change', 'delete', 'redeploy', 'keep', 'unknown'])
/** The fields of a step that are yes or no; the rest are text. */
const FLAGS = new Set(['every', 'applyFails'])
/** Shorter than this, removing a value scrubs more text than it protects. */
const MIN_REDACTED = 4
/** An environment variable whose value is a credential, by its name. */
const CREDENTIAL_NAME = /TOKEN|SECRET|PASSWORD|PASSWD|API_?KEY|PRIVATE_KEY|ACCESS_KEY|SOPS_AGE_KEY/i
/** ...unless it only says where one is. */
const LOCATION_NAME = /_(FILE|PATH|URL|CMD|DIR)$/i

function stringLeaves(value: unknown, into: Set<string>): void {
  if (typeof value === 'string') into.add(value)
  else if (typeof value === 'number') into.add(String(value))
  else if (value !== null && typeof value === 'object') {
    for (const each of Object.values(value)) stringLeaves(each, into)
  }
}

/** Every secret this process holds, removed from a text. */
function redactor(
  secrets: Record<string, string>,
  env: Record<string, string | undefined>,
): (text: string) => string {
  const values = new Set<string>()
  stringLeaves(secrets, values)
  for (const [name, value] of Object.entries(env)) {
    if (value && CREDENTIAL_NAME.test(name) && !LOCATION_NAME.test(name)) values.add(value)
  }
  // Longest first: one that holds another must go before it does.
  const ordered = [...values]
    .filter((value) => value.length >= MIN_REDACTED)
    .toSorted((a, b) => b.length - a.length)
  return (text) => ordered.reduce((out, value) => out.split(value).join('[redacted]'), text)
}

/**
 * Send everything printed while planning to stderr, redacted: stdout is the
 * plan's alone, and a module's own logging can carry a secret.
 */
function captureOutput(redact: (text: string) => string): () => void {
  const write = process.stderr.write
  const toStderr = write.bind(process.stderr)
  const stdoutWrite = process.stdout.write
  // `_write` and `end` reach the stream without `write`. The plan's own way out,
  // bound before this, goes through neither.
  const inner = [process.stdout, process.stderr].map(
    (stream) => [stream, stream._write, stream.end] as const,
  )
  const methods = ['log', 'info', 'warn', 'error', 'debug', 'trace', 'dir', 'table'] as const
  const originals = methods.map((name) => [name, console[name]] as const)
  for (const name of methods) {
    console[name] = (...args: unknown[]) => void toStderr(`${redact(format(...args))}\n`)
  }
  const written = (chunk: unknown, ...rest: unknown[]) => {
    const done = rest.find((each) => typeof each === 'function') as (() => void) | undefined
    const text = typeof chunk === 'string' ? chunk : Buffer.from(chunk as Uint8Array).toString()
    toStderr(redact(text))
    done?.()
    return true
  }
  process.stdout.write = written as typeof process.stdout.write
  process.stderr.write = written as typeof process.stderr.write
  for (const [stream] of inner) {
    stream._write = written as typeof stream._write
    // Says its last words and leaves the stream open: the plan is still to print.
    stream.end = ((chunk?: unknown, ...rest: unknown[]) => {
      if (chunk !== undefined && chunk !== null && typeof chunk !== 'function') written(chunk)
      const done = [chunk, ...rest].find((each) => typeof each === 'function')
      ;(done as (() => void) | undefined)?.()
      return stream
    }) as typeof stream.end
  }
  return () => {
    for (const [stream, write_, end] of inner) Object.assign(stream, { _write: write_, end })
    for (const [name, original] of originals) console[name] = original
    process.stdout.write = stdoutWrite
    process.stderr.write = write
  }
}

function unknownOutput(field: string, ref: Required<OutputRef>): Error {
  return Object.assign(
    new Error(`${field} needs "${ref.output}" of "${ref.from}", which exists only after an apply`),
    { [UNKNOWN_OUTPUT]: true },
  )
}

/** Whether the module behind `instance` has an output of this name at all. */
function mayEmit(instance: ModuleInstance, key: string): boolean {
  const shape = (instance._outputsSchema as unknown as { shape?: object }).shape
  return shape === undefined || Object.hasOwn(shape, key)
}

/**
 * The context a `plan` gets: apply's own, over the outputs already known. Asking
 * for any other output of an import throws, marked, so a module can tell it
 * from a broken reference.
 */
function planContext(
  instance: ModuleInstance,
  secrets: Record<string, string>,
  projectRoot: string,
  known: Map<string, Record<string, unknown>>,
): ApplyContext {
  const declared = new Map(instance.imports.map((dep) => [dep.name, dep]))
  const imports = Object.fromEntries(
    instance.imports.map((dep) => [dep.name, { ...known.get(dep.name) }]),
  )
  const base = createApplyContext({ secrets, imports, projectRoot })
  const ask = (ref: OutputRef, field: string) => {
    const dep = ref.from === undefined ? undefined : declared.get(ref.from)
    if (!dep || !ref.output || !mayEmit(dep, ref.output)) return
    const value = imports[dep.name]![ref.output]
    if (value === undefined || value === null) {
      throw unknownOutput(field, { from: dep.name, output: ref.output })
    }
  }
  return {
    ...base,
    output(ref, field, opts) {
      ask(ref, field)
      return base.output(ref, field, opts)
    },
    outputValue(ref, field) {
      ask(ref, field)
      return base.outputValue(ref, field)
    },
  }
}

/** A plan's outputs as an importer may have them: no credential among them. */
function knownOutputs(instance: ModuleInstance, outputs: unknown): Record<string, unknown> {
  if (outputs === null || typeof outputs !== 'object') return {}
  const secret = new Set(declaredSecrets(instance).map(([key]) => key))
  return Object.fromEntries(
    Object.entries(outputs).filter(([key, value]) => !secret.has(key) && value !== undefined),
  )
}

/** The first of these that any instance or step is, is what the whole is. */
const WORST: PlanStatus[] = ['unknown', 'change', 'every-apply', 'none']

const worst = (statuses: PlanStatus[]): PlanStatus =>
  WORST.find((status) => statuses.includes(status)) ?? 'none'

/** A real difference. A delete is one even when every apply makes it. */
export const isDifference = (step: PlanStep): boolean =>
  step.action === 'delete' || (!step.every && step.action !== 'keep' && step.action !== 'unknown')

const stepStatus = (step: PlanStep): PlanStatus => {
  // Whatever it is said of: an apply that stops is not one that changes nothing.
  if (step.action === 'unknown' || step.applyFails) return 'unknown'
  if (step.action === 'keep') return 'none'
  return isDifference(step) ? 'change' : 'every-apply'
}

/** A module's steps, checked: it is a module's code that made them. */
function readSteps(answer: unknown): PlanStep[] {
  const steps = (answer as { steps?: unknown } | null | undefined)?.steps
  if (
    !Array.isArray(steps) ||
    !steps.every((step) => ACTIONS.has(step?.action) && typeof step?.what === 'string')
  ) {
    throw new Error('its plan did not answer with a list of steps')
  }
  return steps as PlanStep[]
}

async function planInstance(
  instance: ModuleInstance,
  opts: { secrets: Record<string, string>; projectRoot: string },
  known: Map<string, Record<string, unknown>>,
): Promise<{ steps: PlanStep[]; reason?: string; refusedConfig?: boolean }> {
  const ephemeral = isEphemeral(instance)
  const plan = instance._definition.plan
  if (!plan && !ephemeral) {
    return {
      steps: [],
      reason: `module "${instance.moduleName}" has no plan, so an apply would run it`,
    }
  }
  let refusedConfig = false
  const { refused, result, error } = await collectingRefusals(async () => {
    const [failure] = await checkConfigs([instance])
    if (failure) {
      refusedConfig = true
      throw new Error(`an apply refuses its config: ${failure.issues.join('; ')}`)
    }
    if (ephemeral || !plan) {
      // What it emits is made anew by the apply, so no importer can be told it.
      const steps: PlanStep[] = [
        { action: 'delete', what: instance.name, why: 'ephemeral: an apply destroys it first' },
        { action: 'create', what: instance.name, why: 'ephemeral: and makes it again' },
      ]
      return { steps: steps.map((step) => ({ ...step, every: true })), outputs: undefined }
    }
    const config = parseInstanceConfig(instance)
    const ctx = planContext(instance, opts.secrets, opts.projectRoot, known)
    const answer = await plan(config, ctx)
    return { steps: readSteps(answer), outputs: answer.outputs }
  })
  if (refused.length > 0) {
    return {
      steps: result?.steps ?? [],
      reason: `its plan tried to write (${refused.join(', ')}), which was refused`,
    }
  }
  if (error !== undefined || !result) {
    const reason = error instanceof Error ? error.message : String(error)
    return { steps: [], reason, refusedConfig }
  }
  known.set(instance.name, knownOutputs(instance, result.outputs))
  return { steps: result.steps }
}

/** Plan in-memory instances. Every write is refused while it runs. */
export async function planInstances(
  instances: ModuleInstance[],
  opts: PlanInstancesOptions,
): Promise<EnvironmentPlan> {
  // Apply's order and apply's refusals, from apply's own functions.
  const sorted = resolveOrder(instances, { target: opts.target, envLabel: opts.envLabel })
  assertEphemeralDestroyable(sorted)
  assertRotationSafe(sorted)

  const scrub = redactor(opts.secrets, process.env)
  const redact = (text: string) => (opts.say ? opts.say(scrub(text)) : scrub(text))
  const secrets = Object.freeze({ ...opts.secrets })
  const known = new Map<string, Record<string, unknown>>()
  const planned: InstancePlan[] = []

  const release = holdReadOnly()
  let restore: (() => void) | undefined
  let done = false
  try {
    restore = captureOutput(redact)
    for (const instance of sorted) {
      const { steps, reason, refusedConfig } = await planInstance(
        instance,
        { secrets, projectRoot: opts.projectRoot },
        known,
      )
      const cleaned = steps.map(
        (step) =>
          Object.fromEntries(
            Object.entries(step)
              .filter(([key, value]) => value !== undefined && (!FLAGS.has(key) || value === true))
              .map(([key, value]) => [key, FLAGS.has(key) ? true : redact(String(value))]),
          ) as unknown as PlanStep,
      )
      const why = opts.reason ?? reason
      planned.push({
        name: instance.name,
        module: instance.moduleName,
        status: why === undefined ? worst(cleaned.map(stepStatus)) : 'unknown',
        ...(why === undefined ? {} : { reason: redact(why) }),
        ...(refusedConfig || cleaned.some((step) => step.applyFails)
          ? { applyFails: true as const }
          : {}),
        steps: cleaned,
      })
    }
    done = true
  } finally {
    // Kept only past a plan that was made: a failure has to be able to say so.
    if (!done || !opts.keepHeld) {
      restore?.()
      release()
    }
  }

  return {
    result: opts.reason ? 'unknown' : worst(planned.map((each) => each.status)),
    ...(opts.reason ? { reason: redact(opts.reason) } : {}),
    instances: planned,
  }
}

/**
 * Run the project's own code as it loads: held to reading, what it prints sent
 * to stderr redacted, and what was refused handed back. A name a command makes
 * is otherwise the name the plan reads by and not the one an apply would use.
 */
export async function loadHeld<T>(
  secrets: Record<string, string>,
  body: () => Promise<T>,
): Promise<{ refused: string[]; result?: T; error?: unknown }> {
  const release = holdReadOnly()
  let restore: (() => void) | undefined
  try {
    restore = captureOutput(redactor(secrets, process.env))
    return await collectingRefusals(body)
  } finally {
    restore?.()
    release()
  }
}

const loadRefusal = (refused: string[]): string =>
  `loading the project's files tried to write (${refused.join(', ')}), which was refused, ` +
  'so a name or a value an apply would use may differ'

/** A frame of a stack trace: `at name (path:line:column)`, the parts it has. */
const FRAME = /^\s*at (?:.*? \()?(\/.*?):(\d+)(?::\d+)?\)?$/

/** What an error says about where it is in a file, as Bun's build errors do. */
interface Placed {
  message?: string
  position?: { file?: string; line?: number } | null
}

/** The errors of a file that did not parse; Bun names only their number above them. */
const parseErrors = (error: unknown): Placed[] => {
  const { errors } = (error ?? {}) as { errors?: unknown }
  // Others come with a list too (`Promise.any`), of anything at all.
  return Array.isArray(errors) ? (errors as Placed[]).filter((each) => each?.position) : []
}

/** An error in words, every one of a file that did not parse with its line. */
function sayError(error: unknown): string {
  const each = parseErrors(error).map(({ message, position }) =>
    position?.line ? `${message} (line ${position.line})` : String(message),
  )
  const said = error instanceof Error ? error.message : String(error)
  return (each.length > 0 ? each.join('; ') : said).trim()
}

/**
 * The line of the project's own code an error came from: a parse error says
 * where, and otherwise it is the innermost frame that is not a dependency, the
 * vendored engine or this CLI.
 */
function lineOf(error: unknown, projectRoot: string): string | undefined {
  const root = realpathSync(projectRoot)
  const cli = path.join(import.meta.dir, '..')
  const { stack } = (error ?? {}) as { stack?: string }
  const frames = [
    ...[error as Placed, ...parseErrors(error)].flatMap((each) =>
      each?.position?.file && each.position.line
        ? [[each.position.file, String(each.position.line)]]
        : [],
    ),
    ...String(stack ?? '')
      .split('\n')
      .flatMap((line) => {
        const found = FRAME.exec(line)
        return found ? [[found[1]!, found[2]!]] : []
      }),
  ]
  for (const [file, line] of frames) {
    const inside = path.relative(root, file!)
    if (inside.startsWith('..') || file!.startsWith(`${cli}${path.sep}`)) continue
    if (/(^|\/)(node_modules|vendor)\//.test(inside)) continue
    return `${inside}:${line}`
  }
  return undefined
}

/** Why a file did not load, and what that says about an apply. */
function whyNotLoaded(error: unknown, refusedAtAll: boolean): string {
  const message = sayError(error)
  if (error instanceof WriteRefused) return `${message}. An apply would not refuse it.`
  // Anything refused anywhere may be what this file tripped on.
  if (refusedAtAll) return message
  return `${message}. An apply loads every file first, so it would stop here.`
}

/**
 * The I/O half: decrypt the environment's secrets, then discover and plan with
 * writing already held off, so an instance file cannot write as it loads.
 */
export async function planEnvironment(
  projectRoot: string,
  envDir: string,
  opts: { target?: string | string[]; keepHeld?: boolean; refusedAtLoad?: string[] } = {},
): Promise<EnvironmentPlan> {
  // Before the hold: opening a file may sign in to the key broker.
  const secrets = await loadRunSecrets(envDir)
  const say = await runWording(envDir)
  // With the root held there, every read made with it signs in again.
  if (Object.values(secrets).includes(ROOT_HELD_BY_BROKER)) await keepSignIn(envDir)
  const loaded = await loadHeld(secrets, () => discoverEach(envDir))
  if (!loaded.result) throw loaded.error
  const { instances, failed } = loaded.result
  const refusedAtLoad = [...(opts.refusedAtLoad ?? []), ...loaded.refused]

  // One a file swallowed may have changed a name anywhere, so it counts against
  // the whole plan. A refusal that stopped a file is not counted, though what it
  // left behind can still reach another: a shared object half made, or a second
  // file that caught the first one's failure, which refuses nothing again. No
  // count tells those apart, so the plan says the rest may differ.
  const stopped = new Set(failed.map((each) => each.error).filter((e) => e instanceof WriteRefused))
  const swallowed = refusedAtLoad.length > stopped.size
  const reason = swallowed ? loadRefusal(refusedAtLoad) : undefined

  const scrub = redactor(secrets, process.env)
  const notLoaded = failed.map(({ file, error }) => {
    // One line each, after the redaction: a secret may hold a line break.
    const why = scrub(whyNotLoaded(error, refusedAtLoad.length > 0)).replace(/\s*\n\s*/g, ' ')
    const at = lineOf(error, projectRoot)
    return { file, ...(at ? { at } : {}), reason: say ? say(why) : why }
  })

  const nothing: EnvironmentPlan = {
    result: 'unknown',
    ...(reason ? { reason } : {}),
    notLoaded,
    instances: [],
  }
  const targets = [opts.target ?? []].flat()
  const targetLost = targets.some((name) => !instances.some((each) => each.name === name))
  if (failed.length > 0 && (instances.length === 0 || targetLost)) return nothing

  let plan: EnvironmentPlan
  try {
    plan = await planInstances(instances, {
      secrets,
      projectRoot,
      target: opts.target,
      envLabel: envDir,
      keepHeld: opts.keepHeld,
      reason,
      say,
    })
  } catch (error) {
    if (failed.length === 0) throw error
    // What is missing may be why, and the files are named either way.
    const why = scrub(`what did load could not be put in order: ${sayError(error)}`)
    return { ...nothing, reason: [reason, say ? say(why) : why].filter(Boolean).join('; ') }
  }
  return failed.length > 0 ? { ...plan, result: 'unknown', notLoaded } : plan
}
