import * as fs from 'node:fs'
import * as path from 'node:path'
import { readTemplateStamps } from './vendor-stamp'

/**
 * App templates zbc used to ship. A project that added one keeps its copy: the
 * copy is the project's own (ADR-0025), so nothing here writes to it or removes
 * it. `add` and `update` only say the line.
 */
export interface RemovedApp {
  /** What `add` and `update` say, in one line. */
  line: string
  /** The name its copied `package.json` carries, which tells it from a package of the project's own. */
  packageName: string
}

export const REMOVED_APPS: Record<string, RemovedApp> = {
  warehouse: {
    line: 'The warehouse template is gone from zbc: croft (https://github.com/Zabaca/croft) does that job.',
    packageName: '@zbc/warehouse',
  },
}

/** The `name` in a folder's `package.json`, or undefined when there is none to read. */
function packageNameIn(dir: string): unknown {
  try {
    return JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')).name
  } catch {
    return undefined
  }
}

/**
 * The removed templates this project holds a copy of: one the stamp recorded
 * and whose folder is still there, or one added before there was a stamp, known
 * by its package name.
 */
export async function removedAppsHeld(projectRoot: string): Promise<RemovedApp[]> {
  const stamps = await readTemplateStamps(projectRoot)
  return Object.entries(REMOVED_APPS)
    .filter(([name, app]) => {
      const recorded = stamps[name]?.path
      if (recorded && fs.existsSync(path.join(projectRoot, recorded))) return true
      return packageNameIn(path.join(projectRoot, 'packages', name)) === app.packageName
    })
    .map(([, app]) => app)
}
