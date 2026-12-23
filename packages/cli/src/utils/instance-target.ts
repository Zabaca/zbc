import { offeredName, refuseExtraArguments } from './extra-arguments'
import { NOTHING_DONE } from './argument-faults'

/**
 * The instances a line named, for the commands that take `<env> [instance]` or
 * `--only a,b` (`apply` and `plan`), or undefined for the whole environment.
 * A line that named something else than it would act on exits here.
 */
export function instanceTarget(
  command: 'apply' | 'plan',
  args: { _?: readonly unknown[]; env: string; instance?: string; only?: string },
): string | string[] | undefined {
  refuseExtraArguments(args, 2, (ignored, extra) => {
    const named = [...(args.only?.split(',') ?? []), args.instance, ...extra]
    const given = named.map((name) => String(name ?? '').trim()).filter(Boolean)
    const list = [...new Set(given.map((name) => offeredName(name)))].join(',')
    return (
      `zbc ${command} takes one instance: ${ignored} would be ignored. ${NOTHING_DONE[command]}\n` +
      `To ${command} several, name them as one list: zbc ${command} ${offeredName(args.env, 'env')} --only ${list}`
    )
  })

  // `--only a,b` is the positional's plural. Empty entries are dropped so a
  // trailing comma, the shape a shell loop produces, does not become an
  // instance named "", which would fail as "not found" and read as a bug in
  // the environment rather than in the caller.
  const only = (args.only ?? '')
    .split(',')
    .map((name) => name.trim())
    .filter((name) => name.length > 0)

  if (args.instance && only.length > 0) {
    console.error('Pass either an instance positional or --only, not both.')
    process.exit(1)
  }

  // An `--only` that was given but resolved to nothing is a caller that meant
  // to scope and produced an empty list. Taking the whole environment there is
  // the opposite of what it asked for, so refuse rather than widen.
  // `argument-faults.ts` stops it earlier by reading the line as the parser
  // does; this holds if the two ever differ.
  if (args.only !== undefined && only.length === 0) {
    console.error('--only was given but named no instances.')
    process.exit(1)
  }

  return args.instance ?? (only.length > 0 ? only : undefined)
}
