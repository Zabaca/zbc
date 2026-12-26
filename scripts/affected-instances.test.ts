import { afterAll, describe, expect, test } from 'bun:test'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import {
  type InstancePaths,
  affectedInstances,
  declaredInstances,
  onlyWordsChanged,
  onlyWordsDiffer,
  readEnvironment,
} from './affected-instances'

const web: InstancePaths = {
  name: 'web',
  imports: ['bucket'],
  paths: [
    'packages/infra/environments/production/web.ts',
    'packages/cli/templates/infra/modules/cloudflare/',
    'packages/web/',
  ],
}
const bucket: InstancePaths = {
  name: 'bucket',
  imports: [],
  paths: [
    'packages/infra/environments/production/bucket.ts',
    'packages/cli/templates/infra/modules/r2/',
  ],
}
const unrelated: InstancePaths = {
  name: 'unrelated',
  imports: [],
  paths: [
    'packages/infra/environments/production/unrelated.ts',
    'packages/cli/templates/infra/modules/dns/',
  ],
}
const graph = [web, bucket, unrelated]

describe('affectedInstances', () => {
  test('a change inside one workdir scopes to that instance', () => {
    expect(affectedInstances(['packages/web/src/index.ts'], graph)).toEqual({
      kind: 'scoped',
      instances: ['web'],
    })
  })

  test('a changed dependency carries its dependents, which read its outputs', () => {
    // The reason this direction exists: `web` wires the bucket's NAME into the
    // deployed worker. Redeploying only the bucket would leave the worker
    // pointing at whatever the last apply gave it.
    expect(affectedInstances(['packages/cli/templates/infra/modules/r2/index.ts'], graph)).toEqual({
      kind: 'scoped',
      instances: ['bucket', 'web'],
    })
  })

  test('two targets sharing a dependency name it once', () => {
    const result = affectedInstances(
      ['packages/web/src/index.ts', 'packages/infra/environments/production/bucket.ts'],
      graph,
    )
    expect(result).toEqual({ kind: 'scoped', instances: ['bucket', 'web'] })
  })

  test('prose and board state deploy nothing', () => {
    expect(
      affectedInstances(['README.md', 'docs/adr/0008.md', '.claude/settings.json'], graph),
    ).toEqual({ kind: 'none' })
  })

  // The four ways this widens instead of narrowing. Each is a missed deploy if
  // it ever stops holding, which is the failure this file exists to prevent.
  test('a shared input widens to the whole environment', () => {
    const result = affectedInstances(['packages/cli/src/engine/apply.ts'], graph)
    expect(result.kind).toBe('all')
  })

  test('an unattributable file widens rather than being dropped', () => {
    // A package no instance names — a new one, or one that moved. The map
    // cannot see it, and silently deploying nothing is the expensive answer.
    const result = affectedInstances(['packages/brand-new/src/index.ts'], graph)
    expect(result).toEqual({
      kind: 'all',
      reason: 'packages/brand-new/src/index.ts maps to no instance',
    })
  })

  test('an empty file list is a broken diff, not a quiet push', () => {
    expect(affectedInstances([], graph).kind).toBe('all')
  })

  test('an inert prefix does not swallow the workflow that runs the deploy', () => {
    // `.github/` is inert, but production.yml decides HOW the apply runs, so it
    // is listed as a shared input ahead of that prefix. Order-dependent, hence
    // pinned here.
    const result = affectedInstances(['.github/workflows/production.yml'], graph)
    expect(result.kind).toBe('all')
    expect(affectedInstances(['.github/workflows/core-tests.yml'], graph)).toEqual({ kind: 'none' })
  })
})

describe('declaredInstances', () => {
  const own = (instance: InstancePaths, ...more: string[]): InstancePaths => ({
    ...instance,
    declaration: [instance.paths[0]!, ...more],
  })
  const declared = [own(web, 'packages/web/wrangler.jsonc'), own(bucket), own(unrelated)]
  const file = 'packages/infra/environments/production/bucket.ts'

  test('an instance by its own file, and not the one that imports it', () => {
    expect(declaredInstances([file], declared)).toEqual({
      kind: 'declared',
      instances: ['bucket'],
    })
  })

  test('an instance by its wrangler config', () => {
    expect(declaredInstances(['packages/web/wrangler.jsonc'], declared)).toEqual({
      kind: 'declared',
      instances: ['web'],
    })
  })

  test('not by its module or its code: those are no declaration', () => {
    const files = ['packages/cli/templates/infra/modules/r2/index.ts', 'packages/web/src/index.ts']
    expect(declaredInstances(files, declared)).toEqual({ kind: 'by-hand', files })
  })

  test('a file that belongs to no instance is applied by hand', () => {
    const secrets = 'packages/infra/environments/production/secrets.yaml'
    expect(declaredInstances([file, secrets], declared)).toEqual({
      kind: 'by-hand',
      files: [secrets],
    })
  })

  test('prose declares nothing', () => {
    expect(declaredInstances(['packages/infra/environments/production/a.md'], declared)).toEqual({
      kind: 'declared',
      instances: [],
    })
  })

  test("this repo's website is declared by its file and its wrangler config", async () => {
    const root = path.resolve(import.meta.dir, '..')
    const instances = await readEnvironment(
      root,
      path.join(root, 'packages', 'infra', 'environments', 'production'),
    )
    expect(declaredInstances(['packages/landing/wrangler.jsonc'], instances)).toEqual({
      kind: 'declared',
      instances: ['landing'],
    })
  })
})

describe('a change of words only', () => {
  const declaration = `import zone from './zone'

// The site.
export default cloudflare.instance({
  name: 'web',
  imports: [zone],
  config: { routes: ['a.example.com/*'] },
})
`
  const differs = (after: string) => !onlyWordsDiffer('web.ts', declaration, after)

  test('a changed comment', () => {
    expect(differs(declaration.replace('// The site.', '/* Our site,\n   in two lines. */'))).toBe(
      false,
    )
    expect(differs(declaration.replace("name: 'web',", "name: 'web', // as ever"))).toBe(false)
  })

  test('changed spacing', () => {
    const spread = declaration
      .replace(
        "{ routes: ['a.example.com/*'] }",
        "{\n    routes: [\n      'a.example.com/*',\n    ],\n  }",
      )
      .replace('\n\n', '\n\n\n')
    expect(differs(spread)).toBe(false)
  })

  test('a changed value, also inside a string', () => {
    expect(differs(declaration.replace('a.example.com', 'b.example.com'))).toBe(true)
    expect(differs(declaration.replace('a.example.com/*', 'a.example.com/ *'))).toBe(true)
    expect(differs(declaration.replace('imports: [zone]', 'imports: []'))).toBe(true)
  })

  test('a comment and a value together', () => {
    const both = declaration.replace('The site', 'Our site').replace('a.example', 'b.example')
    expect(differs(both)).toBe(true)
  })

  test('a file that does not compile cannot be told', () => {
    const broken = declaration.replace('})', '')
    expect(differs(broken)).toBe(true)
    expect(onlyWordsDiffer('web.ts', broken, broken)).toBe(false)
  })

  test('nor can one with a macro, which compiling would run', () => {
    const macro = "import a from './a' with { type: 'macro' }\nexport default a()\n"
    expect(onlyWordsDiffer('web.ts', macro, `// c\n${macro}`)).toBe(false)
  })

  const wrangler = `{
  // The site's Worker.
  "name": "web",
  "vars": { "URL": "https://a.example.com" }
}
`
  const same = (after: string) => onlyWordsDiffer('wrangler.jsonc', wrangler, after)

  test('a comment in wrangler.jsonc, and not a value', () => {
    expect(same(wrangler.replace("The site's Worker.", 'Another word.'))).toBe(true)
    expect(same(wrangler.replace('a.example', 'b.example'))).toBe(false)
    expect(same(wrangler.replace('//', '// new\n  //').replace('a.example', 'b.example'))).toBe(
      false,
    )
  })

  test('a wrangler.jsonc that does not parse cannot be told', () => {
    expect(same(`${wrangler}x`)).toBe(false)
    expect(same(wrangler.replace('"name"', 'name'))).toBe(false)
  })

  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'words-'))
  afterAll(() => fs.rmSync(repo, { recursive: true, force: true }))

  const git = (...args: string[]): string => {
    const who = ['-c', 'user.name=t', '-c', 'user.email=t@example.com']
    const done = Bun.spawnSync(['git', ...who, '-c', 'commit.gpgsign=false', ...args], {
      cwd: repo,
    })
    expect(done.success).toBe(true)
    return done.stdout.toString().trim()
  }
  const commit = (files: Record<string, string>): string => {
    for (const [file, content] of Object.entries(files)) {
      fs.writeFileSync(path.join(repo, file), content)
    }
    git('add', '-A')
    git('commit', '-m', 'c')
    return git('rev-parse', 'HEAD')
  }

  test('between two commits, where a new file and a gone one are not', () => {
    git('init')
    const before = commit({ 'web.ts': declaration, 'gone.ts': declaration })
    fs.rmSync(path.join(repo, 'gone.ts'))
    const after = commit({ 'web.ts': `// More.\n${declaration}`, 'new.ts': declaration })

    expect(onlyWordsChanged(repo, before, after, 'web.ts')).toBe(true)
    expect(onlyWordsChanged(repo, before, after, 'new.ts')).toBe(false)
    expect(onlyWordsChanged(repo, before, after, 'gone.ts')).toBe(false)
    expect(onlyWordsChanged(repo, '0'.repeat(40), after, 'web.ts')).toBe(false)
  })

  test('its instance is not planned for, and a stranger is still by hand', () => {
    const own = [{ ...web, declaration: ['web.ts', 'wrangler.jsonc'] }]
    const onlyWords = (file: string) => file !== 'wrangler.jsonc'

    expect(declaredInstances(['web.ts'], own, onlyWords)).toEqual({
      kind: 'declared',
      instances: [],
    })
    expect(declaredInstances(['web.ts', 'wrangler.jsonc'], own, onlyWords)).toEqual({
      kind: 'declared',
      instances: ['web'],
    })
    expect(declaredInstances(['helper.ts'], own, onlyWords)).toEqual({
      kind: 'by-hand',
      files: ['helper.ts'],
    })
  })
})

describe('readEnvironment', () => {
  const projectRoot = path.resolve(import.meta.dir, '..')

  test("this repo's production environment maps every instance to real paths", async () => {
    const instances = await readEnvironment(
      projectRoot,
      path.join(projectRoot, 'packages', 'infra', 'environments', 'production'),
    )

    expect(instances.length).toBeGreaterThan(0)
    for (const instance of instances) {
      expect(instance.paths.length).toBeGreaterThanOrEqual(2)
    }
  })

  test('a symlinked workdir is mapped to where git reports it', async () => {
    // `packages/secret-relay` is a symlink into `packages/cli/templates/apps/secret-relay`.
    // A push never contains the symlink path, so a map built on it would match
    // nothing and this script would answer ALL forever without failing.
    const instances = await readEnvironment(
      projectRoot,
      path.join(projectRoot, 'packages', 'infra', 'environments', 'production'),
    )
    const relay = instances.find((i) => i.name === 'secret-relay')

    expect(relay?.paths).toContain('packages/cli/templates/apps/secret-relay/')
  })
})
