import { describe, expect, test } from 'bun:test'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { ACCOUNT_ID, LIFETIME_MINUTES, mintPlanToken, PLAN_PERMISSIONS } from './plan-token'

/**
 * `.github/workflows/production.yml` read as data. It plans with production's
 * keys what nobody has said yes to, and applies only what somebody has.
 */

const ROOT = path.join(import.meta.dir, '..')
const read = (file: string) => fs.readFileSync(path.join(ROOT, file), 'utf8')
const TEXT = read('.github/workflows/production.yml')

interface Step {
  id?: string
  uses?: string
  run?: string
  if?: string
  with?: Record<string, unknown>
  env?: Record<string, string>
}
interface Job {
  name?: string
  if?: string
  permissions: Record<string, string>
  concurrency: Record<string, unknown>
  steps: Step[]
}
const workflow = Bun.YAML.parse(TEXT) as {
  on: {
    push: { branches: string[]; paths: string[] }
    repository_dispatch: { types: string[] }
    workflow_dispatch: unknown
  }
  concurrency?: unknown
  jobs: { plan: Job; apply: Job; deploy: Job }
}

const { plan, apply, deploy } = workflow.jobs
const runs = (job: Job) => job.steps.flatMap((step) => (step.run ? [step.run] : []))
const code = (job: Job) => runs(job).join('\n')
const at = (job: Job, text: string) => runs(job).findIndex((run) => run.includes(text))

describe('production.yml', () => {
  test('starts each job by its own event', () => {
    expect(Object.keys(workflow.jobs)).toEqual(['plan', 'apply', 'deploy'])
    expect(Object.keys(workflow.on)).toEqual(['push', 'repository_dispatch', 'workflow_dispatch'])
    expect(workflow.on.push.branches).toEqual(['main'])
    expect(workflow.on.repository_dispatch.types).toEqual(['apply'])
    expect(plan.if).toBe("github.event_name == 'push'")
    expect(apply.if).toBe("github.event_name == 'repository_dispatch'")
    expect(deploy.if).toBe("github.event_name == 'workflow_dispatch'")
  })

  test('starts on the paths toolroom.json calls infrastructure', () => {
    const { infra } = JSON.parse(read('toolroom.json')) as { infra: string[] }
    expect(workflow.on.push.paths).toEqual(
      infra.map((each) => (each.endsWith('/') ? `${each}**` : each)),
    )
    for (const each of infra) expect(code(plan)).toContain(each.replace(/\/$/, ''))
  })

  test('plans what was declared, on the newest main, and changes nothing', () => {
    // The two commits of the push, so that a change of words only is not planned.
    expect(code(plan)).toContain('affected-instances.ts --declared --between "$BEFORE" "$AFTER"')
    const planning = plan.steps.find((s) => s.run?.includes('affected-instances.ts'))!
    expect(planning.env).toEqual({
      BEFORE: '${{ github.event.before }}',
      AFTER: '${{ github.sha }}',
    })
    expect(code(plan)).toContain('plan production --only "$INSTANCES" --json')
    expect(code(plan)).toContain('> "$RUNNER_TEMP/plan.json"')
    expect(code(plan)).toContain('0 | 2 | 3) ;;')
    expect(code(plan)).not.toContain('src/index.ts apply')
    for (const job of [plan, apply]) {
      const checkout = job.steps.find((s) => s.uses?.startsWith('actions/checkout@'))
      expect(checkout?.with).toMatchObject({ ref: 'main', 'persist-credentials': false })
    }
  })

  test('applies only where the digest is the one sent', () => {
    expect(code(apply)).toContain('plan production --only "$INSTANCES" --json')
    const run = runs(apply).find((each) => each.includes('src/index.ts apply'))!
    expect(run).toContain('apply production --only "$INSTANCES"')
    const compared = run.indexOf('!= "$DIGEST"')
    expect(compared).toBeGreaterThan(-1)
    expect(run.indexOf('exit 1', compared)).toBeLessThan(run.indexOf('src/index.ts apply'))
  })

  test('holds the declarations to declaring before it loads any', () => {
    for (const job of [plan, apply]) {
      const checked = at(job, 'bun test ./scripts/declares-only.test.ts')
      expect(checked).toBeGreaterThan(-1)
      const loads = ['affected-instances.ts', 'plan-words.ts', 'plan-token.ts', 'src/index.ts']
      for (const load of loads) {
        const first = at(job, load)
        if (first !== -1) expect(first).toBeGreaterThan(checked)
      }
    }
    // These two jobs hold it, not toolroom.json's checks: no package is installed
    // where those run, and it needs a parser, so there it ends no change's checks.
    const { checks } = JSON.parse(read('toolroom.json')) as { checks: string[] }
    expect(checks).not.toContain('bun test ./scripts/declares-only.test.ts')
  })

  test('every job waits its turn in one group', () => {
    expect(workflow.concurrency).toBeUndefined()
    for (const job of [plan, apply, deploy]) {
      expect(job.concurrency).toEqual({
        group: 'production',
        'cancel-in-progress': false,
        queue: 'max',
      })
    }
  })

  test('each job has its rights, and the setup that deploy has', () => {
    expect(deploy.permissions).toEqual({ contents: 'read', 'id-token': 'write' })
    for (const job of [plan, apply]) {
      expect(job.permissions).toEqual({
        contents: 'read',
        'id-token': 'write',
        checks: 'write',
      })
      for (const setup of ['bun install', 'fly.io/install.sh']) {
        expect(code(deploy)).toContain(setup)
        expect(code(job)).toContain(setup)
      }
    }
  })

  test('pins the action that sets up bun, as deploy.yml has it', () => {
    const pinned = 'oven-sh/setup-bun@0c5077e51419868618aeaa5fe8019c62421857d6 # v2.2.0'
    expect(read('.github/workflows/deploy.yml')).toContain(pinned)
    const uses = TEXT.match(/oven-sh\/setup-bun@.*/g)
    expect(uses).toEqual([pinned, pinned, pinned])
  })

  test('names its jobs apart from the checks they post, which they post also after a failure', () => {
    expect(plan.name).toBe('plan production (run)')
    expect(apply.name).toBe('apply production (run)')
    for (const job of [plan, apply]) expect(job.steps.at(-1)!.if).toBe('always()')
    expect(plan.steps.at(-1)!.run).toContain("post 'plan production'")
    expect(apply.steps.at(-1)!.run).toContain("post 'apply production'")
    expect(apply.steps.at(-1)!.run).toContain('then planned; fi')
  })

  test('nothing of the payload stands in a run, and it is held to its shape first', () => {
    for (const job of [plan, apply, deploy]) {
      for (const run of runs(job)) expect(run).not.toContain('${{')
    }
    const asked = apply.steps[0]!
    expect(asked.id).toBe('asked')
    expect(asked.run).toContain('^[0-9a-f]{40}$')
    expect(asked.run).toContain('^[0-9a-f]{64}$')
    expect(asked.run).toContain('^[a-z0-9-]+(,[a-z0-9-]+)*$')
    expect(code(apply)).toContain('plan-words.ts known production "$INSTANCES"')
  })
})

const planStep = (job: Job) =>
  job.steps.find((step) => step.run?.includes('plan production --only'))!.run!

describe('the key a plan reads with', () => {
  test('is made in the step that plans, in both jobs that plan, and goes to the plan alone', () => {
    for (const job of [plan, apply]) {
      const run = planStep(job)
      const minted = run.indexOf('plan-token.ts mint')
      const masked = run.indexOf('::add-mask::$token')
      expect(minted).toBeGreaterThan(-1)
      expect(masked).toBeGreaterThan(minted)
      expect(run.indexOf('CLOUDFLARE_PLAN_TOKEN="$token" bun run')).toBeGreaterThan(masked)
      expect(run).not.toContain('GITHUB_ENV')
      expect(run).not.toContain('GITHUB_OUTPUT')
      expect(code(job).match(/\$token/g)).toHaveLength(2)
    }
    expect(code(deploy)).not.toContain('plan-token')
    expect(TEXT).not.toContain('secrets.CLOUDFLARE')
  })

  test('is deleted when the job ends, also when it failed', () => {
    for (const job of [plan, apply]) {
      const step = job.steps.at(-2)!
      expect(step.if).toBe('always()')
      expect(step.run).toContain('plan-token.ts delete "$RUNNER_TEMP/plan-token-id"')
    }
  })

  test('where none can be had, the plan still runs, and the check says so', () => {
    for (const job of [plan, apply]) {
      const run = planStep(job)
      expect(run).toContain('if token=$(bun scripts/plan-token.ts mint')
      expect(run).toContain("token=''")
      expect(run).toContain('No read-only key could be made')
      expect(job.steps.at(-1)!.run).toContain('summary+=$\'\\n\'$(cat "$RUNNER_TEMP/unread")')
    }
  })

  test('may only read', () => {
    for (const { name, modules } of PLAN_PERMISSIONS) {
      expect(name).toEndWith(' Read')
      expect(name).not.toMatch(/(Write|Edit)$/)
      expect(modules.length).toBeGreaterThan(0)
    }
  })

  test('covers every module production declares, in its one account', () => {
    const dir = path.join(ROOT, 'packages/infra/environments/production')
    const files = fs.readdirSync(dir).filter((file) => file.endsWith('.ts'))
    const covered = new Set(PLAN_PERMISSIONS.flatMap((each) => each.modules))
    for (const file of files) {
      const text = fs.readFileSync(path.join(dir, file), 'utf8')
      const module = /modules\/([a-z0-9-]+)'/.exec(text)![1]!
      if (module !== 'cloudflare-token') expect([...covered]).toContain(module)
      expect(/accountId: '([0-9a-f]+)'/.exec(text)![1]).toBe(ACCOUNT_ID)
    }
  })

  test('ends by itself within the hour, and holds what Cloudflare offers of the list', async () => {
    const offered = PLAN_PERMISSIONS.filter((each) => each.name !== 'Email Sending Read').map(
      (each, i) => ({
        id: `g${i}`,
        name: each.name,
        scopes: ['com.cloudflare.api.account'],
      }),
    )
    offered.push({ id: 'write', name: 'DNS Write', scopes: ['com.cloudflare.api.account'] })
    let sent: Record<string, any> = {}
    const before = globalThis.fetch
    globalThis.fetch = (async (_url: string, init: RequestInit) => {
      if (init.method === 'GET') return Response.json({ success: true, result: offered })
      sent = JSON.parse(String(init.body))
      return Response.json({ success: true, result: { id: 'made-id', value: 'made-value' } })
    }) as unknown as typeof fetch
    try {
      const ids: string[] = []
      const now = new Date('2026-01-01T00:00:00.500Z')
      const made = await mintPlanToken('root', 'zbc-plan-1', (id) => ids.push(id), now)
      expect(made).toEqual({ value: 'made-value', missing: ['Email Sending Read'] })
      expect(ids).toEqual(['made-id'])
      expect(LIFETIME_MINUTES).toBeLessThanOrEqual(60)
      expect(sent.expires_on).toBe('2026-01-01T00:55:00Z')
      const granted = sent.policies.flatMap((p: any) => p.permission_groups.map((g: any) => g.id))
      expect(granted.toSorted()).toEqual(
        offered
          .filter((group) => group.id !== 'write')
          .map((group) => group.id)
          .toSorted(),
      )
    } finally {
      globalThis.fetch = before
    }
  })
})
