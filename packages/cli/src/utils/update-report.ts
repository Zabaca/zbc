import { CHANGELOG_URL, changelogPath, type Change } from './changes'

/** What one `zbc update` did and left, said once, at the end. */
export interface UpdateReport {
  from: string | null
  to: string
  /** The engine's own move, when the two versions above do not say it. */
  engine?: string
  mode: 'copy' | 'subtree'
  changed: string[]
  /** Files of the project's own making or changing that were replaced, by name. */
  replaced: string[]
  /**
   * Files a subtree pull replaced, each the text of a version zbc published.
   * The pull committed them, so only `since`, the commit the update began at,
   * shows the change.
   */
  pulled?: { since: string; files: string[] }
  /** What the project wrote or edited, so the update left it as it was. */
  kept: string[]
  /** One step each; a line break continues the step. */
  byHand: string[]
  changes: Change[]
}

const count = (n: number) => `${n} ${n === 1 ? 'file' : 'files'}`

/**
 * The files an update changed, one line per place. The subtree's engine and
 * modules are merged, so a count says enough; copied ones are overwritten, so
 * each file is named.
 */
export function summarizeChanged(files: string[]): string[] {
  const engines = new Map<string, number>()
  const modules = new Map<string, { names: Set<string>; files: number }>()
  const copied = new Map<string, string[]>()
  const rest: string[] = []
  for (const file of files.toSorted()) {
    const copy = /^(packages\/infra\/(?:src|modules\/[^/]+))\/(.+)$/.exec(file)
    const src = /^(vendor\/zbc\/src)\//.exec(file)
    const mod = /^(vendor\/zbc\/modules)\/([^/]+)\//.exec(file)
    if (copy) copied.set(copy[1]!, [...(copied.get(copy[1]!) ?? []), copy[2]!])
    else if (src) engines.set(src[1]!, (engines.get(src[1]!) ?? 0) + 1)
    else if (mod) {
      const at = modules.get(mod[1]!) ?? { names: new Set<string>(), files: 0 }
      at.names.add(mod[2]!)
      at.files++
      modules.set(mod[1]!, at)
    } else rest.push(file)
  }
  return [
    ...[...engines].map(([dir, n]) => `${dir}/ (${count(n)})`),
    ...[...modules].map(([dir, at]) => `${dir}/: ${[...at.names].join(', ')} (${count(at.files)})`),
    ...[...copied].map(([dir, names]) => `${dir}/: ${names.join(', ')}`),
    ...rest,
  ]
}

export function renderReport(report: UpdateReport): string[] {
  const { from, to, mode } = report
  const moved = from === to ? `already on ${to}` : `${from ?? 'an unrecorded version'} → ${to}`
  const out = ['', `✓ zbc update: ${moved} (${mode} mode)`]
  if (report.engine) out.push(report.engine)
  const section = (title: string, lines: string[]) => {
    out.push('', title, ...lines.map((line) => `  ${line}`))
  }
  section('Changed:', report.changed.length > 0 ? report.changed : ['nothing'])
  if (report.replaced.length > 0) {
    section('Replaced, though this project had changed it (`git diff` shows what went):', [
      ...report.replaced,
    ])
  }
  if (report.pulled && report.pulled.files.length > 0) {
    const { since, files } = report.pulled
    section('Replaced by the pull, and already committed:', [
      ...files,
      'Each read exactly like a version zbc published. To see what changed, from the',
      `repository's top: \`git diff ${since.slice(0, 12)} HEAD -- <file>\``,
    ])
  }
  if (report.kept.length > 0) {
    section('Kept, because this project wrote or edited it:', report.kept)
  }
  if (report.byHand.length > 0) {
    section(
      'To do by hand:',
      report.byHand.map((step, i) => `${i + 1}. ${step.replace(/\n/g, '\n     ')}`),
    )
  }
  if (report.changes.length > 0) {
    section(
      `Read before the next apply (behaviour changes since ${from ?? 'the start, as the old version is not recorded'}):`,
      [
        ...report.changes.flatMap((change) => [
          change.version,
          ...change.headlines.map((headline) => `  - ${headline}`),
        ]),
        `In full: ${changelogPath()}`,
        `     or: ${CHANGELOG_URL}`,
      ],
    )
  }
  return out
}
