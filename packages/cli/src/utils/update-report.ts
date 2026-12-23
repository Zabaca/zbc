import { CHANGELOG_URL, changelogPath, type Change } from './changes'

/** What one `zbc update` did and left, said once, at the end. */
export interface UpdateReport {
  from: string | null
  to: string
  mode: 'copy' | 'subtree'
  changed: string[]
  /** What the project wrote or edited, so the update left it as it was. */
  kept: string[]
  /** One step each; a line break continues the step. */
  byHand: string[]
  changes: Change[]
}

const count = (n: number) => `${n} ${n === 1 ? 'file' : 'files'}`

/**
 * The files an update changed, one line per place: an engine or a module
 * folder is named once with its count, everything else by its path.
 */
export function summarizeChanged(files: string[]): string[] {
  const engines = new Map<string, number>()
  const modules = new Map<string, { names: Set<string>; files: number }>()
  const rest: string[] = []
  for (const file of files.toSorted()) {
    const src = /^(vendor\/zbc\/src|packages\/infra\/src)\//.exec(file)
    const mod = /^(vendor\/zbc\/modules|packages\/infra\/modules)\/([^/]+)\//.exec(file)
    if (src) engines.set(src[1]!, (engines.get(src[1]!) ?? 0) + 1)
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
    ...rest,
  ]
}

export function renderReport(report: UpdateReport): string[] {
  const { from, to, mode } = report
  const moved = from === to ? `already on ${to}` : `${from ?? 'an unrecorded version'} → ${to}`
  const out = ['', `✓ zbc update: ${moved} (${mode} mode)`]
  const section = (title: string, lines: string[]) => {
    out.push('', title, ...lines.map((line) => `  ${line}`))
  }
  section('Changed:', report.changed.length > 0 ? report.changed : ['nothing'])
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
