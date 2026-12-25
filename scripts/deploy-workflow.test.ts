import { describe, expect, test } from 'bun:test'
import * as fs from 'node:fs'
import * as path from 'node:path'

/**
 * `.github/workflows/deploy.yml` read as data. It puts zbc's website live with
 * a key that reaches further than the website, so what builds can ask for no
 * key, and what holds the key runs nothing that the website brings.
 */

const ROOT = path.join(import.meta.dir, '..')
const TEXT = fs.readFileSync(path.join(ROOT, '.github/workflows/deploy.yml'), 'utf8')

interface Step {
  uses?: string
  run?: string
  if?: string
  with?: Record<string, unknown>
  env?: Record<string, string>
}
interface Job {
  name: string
  if?: string
  needs?: string
  permissions: Record<string, string>
  concurrency: Record<string, unknown>
  steps: Step[]
}
const workflow = Bun.YAML.parse(TEXT) as {
  on: {
    push: { branches: string[]; paths: string[] }
    repository_dispatch: { types: string[] }
  }
  permissions: Record<string, string>
  concurrency?: unknown
  env?: unknown
  jobs: Record<string, Job>
}

const jobs = Object.values(workflow.jobs)
const { build, live } = workflow.jobs as { build: Job; live: Job }
const steps = jobs.flatMap((job) => job.steps)
const runs = (job: Job) => job.steps.flatMap((step) => (step.run ? [step.run] : []))
const checkouts = (job: Job) => job.steps.filter((s) => s.uses?.startsWith('actions/checkout@'))

describe('deploy.yml', () => {
  test('starts on a change to the website on main, and when asked to go back', () => {
    expect(Object.keys(workflow.on)).toEqual(['push', 'repository_dispatch'])
    expect(workflow.on.push.branches).toEqual(['main'])
    expect(workflow.on.push.paths).toEqual([
      'packages/landing/**',
      '!packages/landing/wrangler.jsonc',
      'packages/design-system/**',
      'package.json',
      'bun.lock',
      'turbo.json',
      '.github/workflows/deploy.yml',
    ])
    expect(workflow.on.repository_dispatch.types).toEqual(['back'])
    expect(build.if).toBe("github.event_name == 'push'")
    expect(live.needs).toBe('build')
  })

  test('both jobs wait their turn in the group of production.yml', () => {
    expect(Object.keys(workflow.jobs)).toEqual(['build', 'live'])
    expect(workflow.concurrency).toBeUndefined()
    for (const job of jobs) {
      expect(job.concurrency).toEqual({
        group: 'production',
        'cancel-in-progress': false,
        queue: 'max',
      })
    }
  })

  test('each job has its rights and no more', () => {
    expect(workflow.permissions).toEqual({ contents: 'read' })
    expect(build.permissions).toEqual({ contents: 'read' })
    expect(live.permissions).toEqual({ contents: 'read', 'id-token': 'write', checks: 'write' })
  })

  test('builds main as it is, and puts live the commit that was built', () => {
    expect(checkouts(build).map((s) => s.with?.ref)).toEqual(['main'])
    expect(checkouts(live).map((s) => s.with?.ref)).toEqual([
      "${{ needs.build.outputs.commit || 'main' }}",
    ])
    for (const job of jobs) {
      for (const step of checkouts(job)) expect(step.with?.['persist-credentials']).toBe(false)
    }
    const artifact = live.steps.find((s) => s.uses?.startsWith('actions/download-artifact@'))
    expect(artifact?.with?.path).toBe('packages/landing/out')
  })

  test('the job with the key runs no build, and installs no script', () => {
    const install = (job: Job) => runs(job).filter((run) => run.includes('bun install'))
    expect(install(build)).toEqual(['bun install --frozen-lockfile'])
    expect(install(live)).toEqual(['bun install --frozen-lockfile --ignore-scripts'])
    const code = runs(live).join('\n')
    expect(code).not.toMatch(/bun run(?! --cwd packages\/cli src\/index\.ts)|bunx|turbo|npm /)
    expect(code).toContain('deploy production landing --built')
    expect(code).toContain('back production landing --from "$COMMIT"')
    expect(code).toContain('::add-mask::$key')
    for (const step of [...steps, workflow]) {
      expect(Object.keys((step as Step).env ?? {})).not.toContain('CLOUDFLARE_API_TOKEN')
    }
  })

  test('names every action by its commit', () => {
    const used = steps.flatMap((step) => (step.uses ? [step.uses] : []))
    expect(used.length).toBeGreaterThan(0)
    for (const action of used) expect(action).toMatch(/@[0-9a-f]{40}$/)
    expect(TEXT).toContain('oven-sh/setup-bun@0c5077e51419868618aeaa5fe8019c62421857d6 # v2.2.0')
  })

  test('opens the one key and no other secret', () => {
    expect(TEXT).not.toContain('secrets.')
    expect(TEXT).not.toContain('secrets.yaml')
    expect(TEXT.match(/secret open/g)).toHaveLength(1)
  })

  test('names its jobs apart from the check it posts', () => {
    expect(build.name).toBe('build production (run)')
    expect(live.name).toContain("'back production (run)' || 'deploy production (run)'")
    const last = live.steps.at(-1)!
    expect(last.if).toBe('always()')
    expect(last.env?.NAME).toContain("'back production' || 'deploy production'")
  })

  test('nothing of the payload stands in a run', () => {
    for (const run of jobs.flatMap(runs)) expect(run).not.toContain('${{')
  })
})
