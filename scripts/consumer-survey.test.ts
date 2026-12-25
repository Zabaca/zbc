import { describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { VENDORED_APPS } from '../packages/cli/src/utils/vendored-app'
import {
  appSources,
  allConsumers,
  appCases,
  appPackageOf,
  buildAncestorIndex,
  engineSource,
  isUncopied,
  sourcesOf,
  surveyApps,
  buildAppIndex,
  classifyAppFile,
  gitBlobHash,
  surveyApp,
  classify,
  findEscapeHatches,
  hatchDirs,
  isTestOrFixture,
  lastGoodSurvey,
  normalize,
  parseModuleLog,
  revision as rev,
  schemaKeys,
  shippedModules,
  similarity,
} from './consumer-survey'

const v1 = `export const m = defineModule({ name: 'd1', apply() { return 1 } })`
const v2 = `export const m = defineModule({ name: 'd1', apply() { return 2 } })`

describe('classify', () => {
  test('a verbatim copy of any past revision is stale, not a consumer idea', () => {
    const history = [rev('newest', v2), rev('older', v1)]
    expect(classify(v1, history)).toEqual({ verdict: 'stale', matchedRev: 'older' })
  })

  test('a copy of the newest revision is current, not upgrade debt', () => {
    expect(classify(v2, [rev('newest', v2), rev('older', v1)])).toEqual({
      verdict: 'current',
      matchedRev: 'newest',
    })
  })

  test('a module with no upstream of that name is novel', () => {
    expect(classify(v1, [])).toEqual({ verdict: 'novel' })
  })

  test('names the file a revision lived at, so a divergent copy can be diffed against it', () => {
    const history = [
      rev('newest', 'x\ny\nz', '2026-09-01', 'packages/cli/templates/infra/modules/d1/index.ts'),
      rev('42de911', v1, '2026-04-24', 'packages/infra/modules/d1/index.ts'),
    ]
    const result = classify(`${v1}\n// edited`, history)
    expect(result).toMatchObject({ verdict: 'divergent', nearestRev: '42de911' })
    expect(result.nearestPath).toBe('packages/infra/modules/d1/index.ts')
  })

  test('a copy of a module we no longer ship is stale, even at its last revision', () => {
    expect(classify(v2, [rev('newest', v2), rev('older', v1)], false)).toEqual({
      verdict: 'stale',
      matchedRev: 'newest',
    })
  })

  test('a reformatted copy is not an edit — quote style is not a consumer idea', () => {
    const prettier = `export const m = defineModule({ name: "d1", apply() { return 1 } });`
    expect(classify(prettier, [rev('newest', v2), rev('older', v1)])).toEqual({
      verdict: 'stale',
      matchedRev: 'older',
      formattingOnly: true,
    })
  })

  test('an edited copy is divergent and names the revision to diff against', () => {
    const edited = `${v1}\n// plus a thing we needed`
    const result = classify(edited, [rev('newest', v2), rev('older', v1)])
    expect(result.verdict).toBe('divergent')
    expect(result.nearestRev).toBe('older')
    expect(result.similarity).toBeGreaterThan(0)
  })

  test('nearest is by content, not by recency — the point is a readable diff', () => {
    const drifted = `${v1}\n// one extra line`
    // 'newest' is first in history but 'ancestor' is what they actually forked.
    const result = classify(drifted, [rev('newest', 'a\nb\nc\nd\ne\nf'), rev('ancestor', v1)])
    expect(result.nearestRev).toBe('ancestor')
  })
})

describe('similarity', () => {
  test('identical content scores 1', () => {
    expect(similarity(v1, v1)).toBe(1)
  })

  test('nothing shared scores 0', () => {
    expect(similarity('a\nb', 'c\nd')).toBe(0)
  })

  test('blank lines and indentation do not count as difference', () => {
    expect(similarity('a\n\n  b', 'a\nb')).toBe(1)
  })
})

describe('schemaKeys', () => {
  const source = `
export const d1Module = defineModule({
  name: 'd1',
  configSchema: z.object({
    accountId: z.string(),
    dbName: z.string(),
    migrations: z.object({ dir: z.string(), apply: z.boolean() }).optional(),
  }),
  outputs: z.object({
    databaseId: z.string(),
  }),
})`

  test('reads the top-level config keys that make up the interface', () => {
    expect(schemaKeys(source, 'configSchema')).toEqual(['accountId', 'dbName', 'migrations'])
  })

  test('nested keys are not top-level keys', () => {
    expect(schemaKeys(source, 'configSchema')).not.toContain('dir')
  })

  test('outputs read the same way', () => {
    expect(schemaKeys(source, 'outputs')).toEqual(['databaseId'])
  })

  test('a schema built some other way reports nothing rather than guessing', () => {
    expect(schemaKeys('const s = buildSchema()', 'configSchema')).toEqual([])
  })
})

describe('findEscapeHatches', () => {
  test('a provider CLI outside a module is the gap worth finding', () => {
    const hatches = findEscapeHatches([
      { path: 'scripts/deploy.sh', content: 'set -e\nwrangler deploy --env production' },
    ])
    expect(hatches).toEqual([
      {
        file: 'scripts/deploy.sh',
        line: 2,
        tool: 'wrangler',
        snippet: 'wrangler deploy --env production',
      },
    ])
  })

  test('the same call inside a module is the module doing its job', () => {
    expect(
      findEscapeHatches([
        { path: 'packages/infra/modules/cloudflare/index.ts', content: 'exec("wrangler deploy")' },
      ]),
    ).toEqual([])
  })

  test('a sops call counts — it is what `zbc secret get` replaces', () => {
    const calls = [
      `TOKEN=$(sops -d --extract '["X"]' secrets.yaml)`,
      `sops exec-env secrets.yaml 'bun run seed'`,
      `const r = spawnSync('sops', ['-d', file])`,
      `Bun.spawnSync(['sops', '--decrypt', file])`,
      `execFileSync("sops", ["decrypt", file])`,
      // an option before the action
      'sops --output-type dotenv -d secrets.yaml > .env',
      'sops -i -e secrets.yaml',
      `sops --set '["K"] "v"' secrets.yaml`,
      'sops rotate -i secrets.yaml',
    ]
    const hatches = findEscapeHatches(
      calls.map((content, i) => ({ path: `scripts/${i}.ts`, content })),
    )
    expect(hatches.map((h) => h.tool)).toEqual(calls.map(() => 'sops'))
  })

  test('a sops call split over a backslash continuation counts once, on its first line', () => {
    const content = ['TOKEN=$(sops \\', '  --decrypt secrets.yaml)', 'echo done'].join('\n')
    expect(findEscapeHatches([{ path: 'scripts/read.sh', content }]).map((h) => h.line)).toEqual([
      1,
    ])
  })

  test('the word sops in an error, a guard or a comment is not a call', () => {
    const files = [
      {
        path: 'scripts/a.ts',
        content: `throw new Error('set X (see the header for the sops command)')`,
      },
      { path: 'scripts/b.sh', content: 'command -v sops >/dev/null || exit 1' },
      { path: 'scripts/c.sh', content: '# decrypt with sops -d secrets.yaml' },
      { path: '.github/workflows/d.yml', content: '  # sops -d runs in the next step' },
      { path: 'scripts/e.ts', content: 'throw new FleetError("sops", "decrypt failed")' },
      { path: 'scripts/f.sh', content: 'brew install sops age' },
      { path: 'scripts/g.sh', content: 'sops --version' },
    ]
    expect(findEscapeHatches(files)).toEqual([])
  })

  test("a gh api call counts, unless the line is one of zbc's own workflows", () => {
    const line = 'EXISTING=$(gh api "repos/$REPO/issues/$PR/comments" --jq ".[0].id")'
    const ours = new Set([line])
    const copied = [{ path: '.github/workflows/preview.yml', content: `          ${line}` }]
    expect(findEscapeHatches(copied, ours)).toEqual([])
    const own = [{ path: 'scripts/comment.sh', content: line }]
    expect(findEscapeHatches(own, ours).map((h) => h.tool)).toEqual(['gh api'])
  })

  test('comments mentioning a CLI are not calls to it', () => {
    expect(
      findEscapeHatches([{ path: 'scripts/a.ts', content: '// run wrangler deploy by hand' }]),
    ).toEqual([])
  })
})

describe('parseModuleLog', () => {
  const log = [
    '@feee322 2026-07-10',
    '',
    'packages/cli/templates/infra/modules/vercel/index.ts',
    '@d82840f 2026-04-29',
    '',
    'packages/cli/templates/infra/modules/turso/index.ts',
    'packages/cli/modules/vercel/index.ts',
    '@42de911 2026-04-24',
    '',
    'packages/infra/modules/turso/index.ts',
  ].join('\n')

  test('every home a module has lived in, under the name it had there', () => {
    expect(parseModuleLog(log).map((e) => `${e.rev} ${e.name} ${e.file}`)).toEqual([
      'feee322 vercel packages/cli/templates/infra/modules/vercel/index.ts',
      'd82840f turso packages/cli/templates/infra/modules/turso/index.ts',
      'd82840f vercel packages/cli/modules/vercel/index.ts',
      '42de911 turso packages/infra/modules/turso/index.ts',
    ])
  })

  test('carries the commit date onto each entry', () => {
    expect(parseModuleLog(log)[3].date).toBe('2026-04-24')
  })

  test('a file below a module directory is not a module', () => {
    const nested =
      '@abc 2026-01-01\npackages/cli/templates/infra/modules/vm/node_modules/x/index.ts'
    expect(parseModuleLog(nested)).toEqual([])
  })
})

const registered = (id: string) => ({
  id,
  repo: null,
  access: 'local:~/x',
  mode: 'copy',
  tier: 'consumer',
})

describe('the registry in two files', () => {
  test('the private file adds to the committed one', () => {
    const all = allConsumers([registered('open')], [registered('closed')])
    expect(all.map((c) => c.id)).toEqual(['open', 'closed'])
  })

  test('an id in both is refused, since both write one survey file', () => {
    expect(() => allConsumers([registered('a')], [registered('a')])).toThrow('registered twice')
  })

  test('nothing the survey writes, the private registry among it, can be committed', () => {
    for (const file of ['registry.local.json', 'index.json', 'acme.json', 'cases/d1.md']) {
      const res = spawnSync('git', ['check-ignore', '-q', `.consumer-survey/${file}`], {
        cwd: path.resolve(import.meta.dir, '..'),
      })
      expect(res.status, file).toBe(0)
    }
  })
})

describe('hatchDirs', () => {
  test('a consumer at the repo root is scanned where it always was', () => {
    expect(hatchDirs()).toEqual(['scripts', 'packages/infra', '.github'])
  })

  test('a consumer under a root keeps the repo-level scripts and workflows', () => {
    expect(hatchDirs('deploy')).toEqual([
      'scripts',
      'deploy/scripts',
      'deploy/packages/infra',
      '.github',
    ])
  })
})

/** A throwaway git repo, so the history-reading half can be tested against real git. */
function scratchRepo(): {
  dir: string
  git: (...args: string[]) => void
  write: (rel: string, content: string) => void
} {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'consumer-survey-'))
  const git = (...args: string[]) => {
    const r = spawnSync(
      'git',
      [
        '-c',
        'user.name=t',
        '-c',
        'user.email=t@t',
        '-c',
        'commit.gpgsign=false',
        '-c',
        'core.hooksPath=/dev/null',
        ...args,
      ],
      { cwd: dir, encoding: 'utf8' },
    )
    if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`)
  }
  const write = (rel: string, content: string) => {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true })
    fs.writeFileSync(path.join(dir, rel), content)
  }
  git('init', '-q', '-b', 'main')
  return { dir, git, write }
}

const templateModule = (name: string) => `packages/cli/templates/infra/modules/${name}/index.ts`

describe('shippedModules', () => {
  test('a deleted module is not shipped, even while an ignored file keeps its directory', () => {
    const { dir, git, write } = scratchRepo()
    try {
      write('.gitignore', '.DS_Store\n')
      write(templateModule('turso'), v1)
      write(templateModule('vercel'), v2)
      git('add', '-A')
      git('commit', '-qm', 'two modules')
      write('packages/cli/templates/infra/modules/vercel/.DS_Store', 'x')
      git('rm', '-q', templateModule('vercel'))
      git('commit', '-qm', 'delete vercel')
      expect(fs.existsSync(path.join(dir, 'packages/cli/templates/infra/modules/vercel'))).toBe(
        true,
      )
      expect([...shippedModules(dir)]).toEqual(['turso'])
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('buildAncestorIndex', () => {
  test('a revision that only a merge produced is indexed, so a copy of it is current', () => {
    const { dir, git, write } = scratchRepo()
    try {
      const lines = Array.from({ length: 10 }, (_, i) => `line ${i}`)
      write(templateModule('d1'), lines.join('\n'))
      git('add', '-A')
      git('commit', '-qm', 'base')
      git('switch', '-qc', 'side')
      write(templateModule('d1'), ['side', ...lines.slice(1)].join('\n'))
      git('commit', '-qam', 'edit the top')
      git('switch', '-q', 'main')
      write(templateModule('d1'), [...lines.slice(0, 9), 'main'].join('\n'))
      git('commit', '-qam', 'edit the bottom')
      git('merge', '-q', '--no-edit', 'side')
      const merged = fs.readFileSync(path.join(dir, templateModule('d1')), 'utf8')
      expect(merged).toBe(['side', ...lines.slice(1, 9), 'main'].join('\n'))
      expect(classify(merged, buildAncestorIndex(dir).d1)).toMatchObject({ verdict: 'current' })
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  test("a merge that only carries a branch's blob over adds no revision of its own", () => {
    const { dir, git, write } = scratchRepo()
    try {
      write(templateModule('d1'), v1)
      git('add', '-A')
      git('commit', '-qm', 'base')
      git('switch', '-qc', 'pr')
      write(templateModule('d1'), v2)
      git('commit', '-qam', 'the edit')
      git('switch', '-q', 'main')
      write('README.md', 'unrelated')
      git('add', '-A')
      git('commit', '-qm', 'main moves on')
      git('merge', '-q', '--no-ff', '--no-edit', 'pr')
      const history = buildAncestorIndex(dir).d1
      expect(history).toHaveLength(2)
      expect(classify(`${v2}\n// edited`, history).nearestRev).toBe(history[0].rev)
      expect(history[0].rev).not.toBe(
        spawnSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).stdout.trim(),
      )
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  test("a module that moved keeps its old home's history, under the path it had", () => {
    const { dir, git, write } = scratchRepo()
    try {
      write('packages/cli/modules/turso/index.ts', v1)
      git('add', '-A')
      git('commit', '-qm', 'turso in its first home')
      git('mv', 'packages/cli/modules', 'packages/cli/templates-tmp')
      fs.mkdirSync(path.join(dir, 'packages/cli/templates/infra'), { recursive: true })
      git('mv', 'packages/cli/templates-tmp', 'packages/cli/templates/infra/modules')
      write(templateModule('turso'), v2)
      git('commit', '-qam', 'move it under templates and edit it')
      const history = buildAncestorIndex(dir).turso
      expect(history.map((r) => r.file)).toEqual([
        templateModule('turso'),
        'packages/cli/modules/turso/index.ts',
      ])
      expect(classify(`${v1}\n// edited`, history).nearestPath).toBe(
        'packages/cli/modules/turso/index.ts',
      )
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('revision', () => {
  test('carries the date, so a reviewer can see which side is older', () => {
    expect(rev('abc', v1, '2026-08-19').date).toBe('2026-08-19')
  })
})

describe('normalize', () => {
  test('quote style, trailing punctuation, indent and blank lines all collapse', () => {
    expect(normalize('  const a = "x";\n\n  const b = [1,];\n')).toBe(
      "const a = 'x'\nconst b = [1,]",
    )
  })

  test('comments survive — a consumer comment is often the finding', () => {
    expect(normalize('// the bucket was public for 20 minutes\ncode()')).toContain(
      '// the bucket was public for 20 minutes',
    )
  })
})

const appFile = (rel: string) => `packages/cli/templates/apps/demo/${rel}`

/** A repository that shipped an app's folder at two revisions: `a.ts` changed, `b.ts` did not, `c.ts` came second. */
function appUpstream() {
  const repo = scratchRepo()
  repo.write(appFile('packages/one/a.ts'), 'export const a = 1\n')
  repo.write(appFile('packages/one/b.ts'), 'export const b = 1\n')
  repo.write(appFile('zbc-app.json'), '{ "name": "demo" }\n')
  repo.git('add', '-A')
  repo.git('commit', '-qm', 'the app')
  repo.write(appFile('packages/one/a.ts'), 'export const a = 2\n')
  repo.write(appFile('kit/c.ts'), 'export const c = 1\n')
  repo.git('add', '-A')
  repo.git('commit', '-qm', 'a newer app')
  return repo
}

/** A consumer's copy of the app's folder, as plain files. */
function appCopy(files: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'consumer-app-'))
  for (const [rel, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true })
    fs.writeFileSync(path.join(dir, rel), content)
  }
  return dir
}

const NEWEST = {
  'packages/one/a.ts': 'export const a = 2\n',
  'packages/one/b.ts': 'export const b = 1\n',
  'kit/c.ts': 'export const c = 1\n',
  'zbc-app.json': '{ "name": "demo" }\n',
}

describe('gitBlobHash', () => {
  test('is the id git gives the same bytes', () => {
    const { dir, write } = scratchRepo()
    try {
      write('x.txt', 'some bytes\n')
      const said = spawnSync('git', ['hash-object', 'x.txt'], { cwd: dir, encoding: 'utf8' })
      expect(gitBlobHash(fs.readFileSync(path.join(dir, 'x.txt')))).toBe(said.stdout.trim())
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('a vendored app, file by file', () => {
  test('a copy of the newest revision is current, every file of it', () => {
    const up = appUpstream()
    const copy = appCopy(NEWEST)
    try {
      expect(surveyApp(copy, buildAppIndex('demo', up.dir))).toEqual({
        verdict: 'current',
        files: 4,
        current: 4,
        stale: [],
        edited: [],
        own: [],
        removed: [],
      })
    } finally {
      fs.rmSync(up.dir, { recursive: true, force: true })
      fs.rmSync(copy, { recursive: true, force: true })
    }
  })

  test('a copy of an older revision is stale: the file that moved on, and the file it never received', () => {
    const up = appUpstream()
    const copy = appCopy({
      'packages/one/a.ts': 'export const a = 1\n',
      'packages/one/b.ts': 'export const b = 1\n',
      'zbc-app.json': '{ "name": "demo" }\n',
    })
    try {
      expect(surveyApp(copy, buildAppIndex('demo', up.dir))).toMatchObject({
        verdict: 'stale',
        current: 2,
        stale: ['packages/one/a.ts'],
        edited: [],
        own: [],
        removed: ['kit/c.ts'],
      })
    } finally {
      fs.rmSync(up.dir, { recursive: true, force: true })
      fs.rmSync(copy, { recursive: true, force: true })
    }
  })

  test('a file no revision shipped at that path is an edit, and a file never shipped is the consumer’s own', () => {
    const up = appUpstream()
    const copy = appCopy({
      ...NEWEST,
      'packages/one/b.ts': 'export const b = 1 // ours\n',
      'NOTES.md': 'ours\n',
      'node_modules/dep/index.js': 'not read\n',
    })
    try {
      expect(surveyApp(copy, buildAppIndex('demo', up.dir))).toMatchObject({
        verdict: 'edited',
        files: 5,
        current: 3,
        stale: [],
        edited: ['packages/one/b.ts'],
        own: ['NOTES.md'],
        removed: [],
      })
    } finally {
      fs.rmSync(up.dir, { recursive: true, force: true })
      fs.rmSync(copy, { recursive: true, force: true })
    }
  })

  test('a reformat is an edit here: the folder is pulled, not retyped', () => {
    const up = appUpstream()
    try {
      const index = buildAppIndex('demo', up.dir)
      const reformatted = gitBlobHash(new TextEncoder().encode('export const a = 2;\n'))
      expect(classifyAppFile('packages/one/a.ts', reformatted, index)).toBe('edited')
      // The old content at a path it never had is an edit of that path, not a stale copy of another.
      const old = gitBlobHash(new TextEncoder().encode('export const a = 1\n'))
      expect(classifyAppFile('packages/one/a.ts', old, index)).toBe('stale')
      expect(classifyAppFile('packages/one/b.ts', old, index)).toBe('edited')
    } finally {
      fs.rmSync(up.dir, { recursive: true, force: true })
    }
  })

  test('an app this repository never shipped has an empty index', () => {
    const up = appUpstream()
    try {
      expect(buildAppIndex('nothing', up.dir).newest.size).toBe(0)
    } finally {
      fs.rmSync(up.dir, { recursive: true, force: true })
    }
  })
})

/** A consumer project on disk: its files, and the stamp a `zbc add` and `zbc update` leave at its root. */
function project(files: Record<string, string>, stamp?: unknown): string {
  const dir = appCopy(files)
  if (stamp !== undefined)
    fs.writeFileSync(path.join(dir, '.zbc-vendor.json'), JSON.stringify(stamp))
  return dir
}

describe('an app template copied once', () => {
  /** The app's folder as the CLI ships it, with the manifest `zbc add` never copies. */
  function templateUpstream() {
    const up = appUpstream()
    up.write(appFile('registry.json'), '{ "name": "demo", "kind": "app" }\n')
    up.git('add', '-A')
    up.git('commit', '-qm', 'the manifest')
    return up
  }

  test('is read where its stamp says it landed, file by file, like a pulled app', () => {
    const up = templateUpstream()
    const dir = project(
      {
        'package.json': '{}',
        ...Object.fromEntries(Object.entries(NEWEST).map(([f, c]) => [`packages/demo/${f}`, c])),
        'packages/demo/packages/one/b.ts': 'export const b = 1 // fitted\n',
      },
      {
        templates: {
          demo: { cliVersion: '0.33.0', commit: 'a'.repeat(40), path: 'packages/demo' },
        },
      },
    )
    try {
      const [found, ...rest] = surveyApps(dir, up.dir)
      expect(rest).toEqual([])
      expect(found).toMatchObject({
        app: 'demo',
        copied: 'template',
        path: 'packages/demo',
        commit: 'a'.repeat(40),
        cliVersion: '0.33.0',
        verdict: 'edited',
        edited: ['packages/one/b.ts'],
        stale: [],
        // registry.json is the one file of the folder `zbc add` never copies: not a missing file.
        removed: [],
      })
    } finally {
      fs.rmSync(up.dir, { recursive: true, force: true })
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  test('a copy of an older revision of the template is stale, not the consumer’s idea', () => {
    const up = templateUpstream()
    const dir = project(
      {
        'packages/demo/packages/one/a.ts': 'export const a = 1\n',
        'packages/demo/packages/one/b.ts': 'export const b = 1\n',
        'packages/demo/zbc-app.json': '{ "name": "demo" }\n',
      },
      { templates: { demo: { cliVersion: '0.20.0', path: 'packages/demo' } } },
    )
    try {
      expect(surveyApps(dir, up.dir)[0]).toMatchObject({
        verdict: 'stale',
        stale: ['packages/one/a.ts'],
        removed: ['kit/c.ts'],
      })
    } finally {
      fs.rmSync(up.dir, { recursive: true, force: true })
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  test('a stamp for a folder that is gone, outside the project, or no template of ours reads nothing', () => {
    const up = templateUpstream()
    const dir = project(
      { 'packages/other/x.ts': 'x\n' },
      {
        templates: {
          demo: { cliVersion: '1', path: 'packages/demo' },
          escape: { cliVersion: '1', path: '../elsewhere' },
          whole: { cliVersion: '1', path: '' },
          dot: { cliVersion: '1', path: '.' },
          other: { cliVersion: '1', path: 'packages/other' },
        },
      },
    )
    try {
      expect(surveyApps(dir, up.dir)).toEqual([])
    } finally {
      fs.rmSync(up.dir, { recursive: true, force: true })
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  test('a stamp whose path is the whole project is skipped, not read as the template', () => {
    const up = templateUpstream()
    const dir = project(
      { ...NEWEST, 'own.ts': 'x\n' },
      { templates: { demo: { cliVersion: '1', path: '.' } } },
    )
    const empty = project(NEWEST, { templates: { demo: { cliVersion: '1', path: '' } } })
    try {
      expect(surveyApps(dir, up.dir)).toEqual([])
      expect(surveyApps(empty, up.dir)).toEqual([])
    } finally {
      for (const d of [up.dir, dir, empty]) fs.rmSync(d, { recursive: true, force: true })
    }
  })

  test('a template copied once is one package of edits in a case, whatever folders it has', () => {
    expect(
      appCases([
        {
          id: 'one',
          apps: [
            finding({ app: 'key-broker', copied: 'template', edited: ['src/a.ts', 'test/b.ts'] }),
          ],
        },
      ]),
    ).toEqual([
      {
        app: 'key-broker',
        package: '(root)',
        consumers: 1,
        implementations: [{ consumer: 'one', edited: ['src/a.ts', 'test/b.ts'], own: [] }],
      },
    ])
  })

  test('the files a copy is never given are not its missing files', () => {
    expect(isUncopied('registry.json')).toBe(true)
    expect(isUncopied('src/worker.test.ts')).toBe(true)
    expect(isUncopied('node_modules/dep/index.js')).toBe(true)
    expect(isUncopied('.wrangler/state/x')).toBe(true)
    expect(isUncopied('src/worker.ts')).toBe(false)
    expect(isUncopied('docs/registry.json')).toBe(false)
  })
})

describe('what a copy records of where it came from', () => {
  test('a copied template records its source only when its stamp has the commit', () => {
    const up = appUpstream()
    const dir = project(
      {
        'packages/a/zbc-app.json': '{ "name": "demo" }\n',
        'packages/b/zbc-app.json': '{ "name": "demo" }\n',
      },
      {
        templates: {
          demo: { cliVersion: '0.33.0', path: 'packages/a' },
        },
      },
    )
    const withCommit = project(
      { 'packages/a/zbc-app.json': '{ "name": "demo" }\n' },
      { templates: { demo: { cliVersion: '0.34.0', commit: 'c'.repeat(40), path: 'packages/a' } } },
    )
    try {
      expect(sourcesOf(dir, surveyApps(dir, up.dir))).toEqual([
        { copy: 'template:demo', recorded: false, cliVersion: '0.33.0' },
      ])
      expect(sourcesOf(withCommit, surveyApps(withCommit, up.dir))).toEqual([
        { copy: 'template:demo', recorded: true, commit: 'c'.repeat(40), cliVersion: '0.34.0' },
      ])
    } finally {
      for (const d of [up.dir, dir, withCommit]) fs.rmSync(d, { recursive: true, force: true })
    }
  })

  test('a pulled app records its source when its stamp has the ref and the commit', () => {
    const up = appUpstream()
    const files = { 'vendor/demo/zbc-app.json': '{ "name": "demo" }\n' }
    const pulled = project(files, {
      apps: {
        demo: { url: 'https://example.com/demo.git', ref: 'v1.0.0', commit: 'd'.repeat(40) },
      },
    })
    const unstamped = project(files)
    try {
      expect(sourcesOf(pulled, surveyApps(pulled, up.dir))).toEqual([
        {
          copy: 'app:demo',
          recorded: true,
          repository: 'https://example.com/demo.git',
          ref: 'v1.0.0',
          commit: 'd'.repeat(40),
        },
      ])
      expect(sourcesOf(unstamped, surveyApps(unstamped, up.dir))).toEqual([
        { copy: 'app:demo', recorded: false },
      ])
    } finally {
      for (const d of [up.dir, pulled, unstamped]) fs.rmSync(d, { recursive: true, force: true })
    }
  })

  test('an engine copy records its source as a subtree of zbc-core at a tag, and as a copy only by CLI version', () => {
    expect(
      engineSource(
        { mode: 'subtree', cliVersion: '0.33.0', coreRef: 'zbc-core-v0.33.0' },
        { subtree: true, copied: false },
      ),
    ).toEqual({
      copy: 'engine',
      recorded: true,
      repository: 'zbc-core',
      ref: 'zbc-core-v0.33.0',
      cliVersion: '0.33.0',
    })
    expect(
      engineSource({ mode: 'copy', cliVersion: '0.33.0' }, { subtree: false, copied: true }),
    ).toEqual({ copy: 'engine', recorded: false, cliVersion: '0.33.0' })
    // No stamp at all: a copy that says nothing.
    expect(engineSource({}, { subtree: true, copied: false })).toEqual({
      copy: 'engine',
      recorded: false,
    })
    // No engine copy, nothing to record: a project that only has its own modules.
    expect(engineSource({}, { subtree: false, copied: false })).toBeUndefined()
  })
})

/** One consumer's finding for an app, with what a case reads filled in. */
const finding = (over: object) => ({
  app: 'space',
  verdict: 'edited' as const,
  files: 0,
  current: 0,
  stale: [],
  edited: [],
  own: [],
  removed: [],
  ...over,
})

describe('app cases', () => {
  test('a path belongs to its package, the kit, another top folder, or the root', () => {
    expect(appPackageOf('packages/inbox/src/app.ts')).toBe('inbox')
    expect(appPackageOf('kit/instances.ts')).toBe('kit')
    expect(appPackageOf('docs/install.md')).toBe('docs')
    expect(appPackageOf('README.md')).toBe('(root)')
  })

  test('edits and own files are grouped per app and package, most consumers first; a current or stale copy is no case', () => {
    expect(
      appCases([
        { id: 'one', apps: [finding({ edited: ['packages/inbox/src/a.ts'], own: ['NOTES.md'] })] },
        { id: 'two', apps: [finding({ edited: ['packages/inbox/src/b.ts', 'kit/x.ts'] })] },
        { id: 'three', apps: [finding({ verdict: 'stale', stale: ['packages/meet/m.ts'] })] },
        { id: 'four' },
      ]),
    ).toEqual([
      {
        app: 'space',
        package: 'inbox',
        consumers: 2,
        implementations: [
          { consumer: 'one', edited: ['packages/inbox/src/a.ts'], own: [] },
          { consumer: 'two', edited: ['packages/inbox/src/b.ts'], own: [] },
        ],
      },
      {
        app: 'space',
        package: '(root)',
        consumers: 1,
        implementations: [{ consumer: 'one', edited: [], own: ['NOTES.md'] }],
      },
      {
        app: 'space',
        package: 'kit',
        consumers: 1,
        implementations: [{ consumer: 'two', edited: ['kit/x.ts'], own: [] }],
      },
    ])
  })
})

describe('lastGoodSurvey', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'survey-last-'))
  const write = (id: string, body: unknown) =>
    fs.writeFileSync(path.join(dir, `${id}.json`), JSON.stringify(body))

  test('a survey that read the repo is kept, without the failure it was last marked with', () => {
    write('gone', { id: 'gone', ref: 'abc', modules: [{ name: 'd1' }], fetchError: 'old failure' })
    expect(lastGoodSurvey('gone', dir)).toEqual({
      id: 'gone',
      ref: 'abc',
      modules: [{ name: 'd1' }],
    })
  })

  test('a file that only records a failure is not a survey to keep', () => {
    write('never', { id: 'never', error: 'no such repo' })
    expect(lastGoodSurvey('never', dir)).toBeUndefined()
  })

  test('no file, or one that is not JSON, is nothing to keep', () => {
    fs.writeFileSync(path.join(dir, 'broken.json'), '{')
    expect(lastGoodSurvey('broken', dir)).toBeUndefined()
    expect(lastGoodSurvey('absent', dir)).toBeUndefined()
  })
})

describe('isTestOrFixture', () => {
  test('tests and fixtures are left out of the hatch scan', () => {
    for (const file of [
      'packages/infra/test/jmap-door.test.ts',
      'packages/infra/test/fixtures/words.golden.json',
      'scripts/deploy.test.ts',
      'scripts/__tests__/deploy.ts',
      'packages/infra/tests/helpers.ts',
      'scripts/release.spec.mjs',
    ])
      expect(isTestOrFixture(file)).toBe(true)
  })

  test('a script that only has test in its name is still scanned', () => {
    for (const file of [
      'scripts/test-deploy.sh',
      'scripts/latest.ts',
      'packages/infra/contest/a.ts',
    ])
      expect(isTestOrFixture(file)).toBe(false)
  })
})

describe('a vendored app is compared with its own repository', () => {
  /** An app's own repository, the app at its top, at two revisions. */
  function appRepository() {
    const repo = scratchRepo()
    repo.write('zbc-app.json', '{ "name": "demo" }\n')
    repo.write('src/a.ts', 'export const a = 1\n')
    repo.git('add', '-A')
    repo.git('commit', '-qm', 'the app')
    repo.write('src/a.ts', 'export const a = 2\n')
    repo.git('add', '-A')
    repo.git('commit', '-qm', 'a newer app')
    return repo
  }

  const copies = {
    current: 'export const a = 2\n',
    stale: 'export const a = 1\n',
    edited: 'export const a = 3 // ours\n',
  } as const

  const copyAt = (prefix: string, a: string) => ({
    [`${prefix}/zbc-app.json`]: '{ "name": "demo" }\n',
    [`${prefix}/src/a.ts`]: a,
  })

  /** Both real apps, so their folders are the real ones, pointed at local repositories. */
  function sources(url: string, work: string) {
    return appSources(
      '/nowhere',
      {
        space: { ...VENDORED_APPS.space!, url },
        walgit: { ...VENDORED_APPS.walgit!, url },
      },
      work,
    )
  }

  const scratch = () => fs.mkdtempSync(path.join(os.tmpdir(), 'survey-work-'))

  for (const name of ['space', 'walgit']) {
    const { prefix } = VENDORED_APPS[name]!
    for (const [verdict, content] of Object.entries(copies)) {
      test(`a ${verdict} pulled copy at ${prefix} reads as ${verdict}`, () => {
        const up = appRepository()
        const work = scratch()
        const dir = project(copyAt(prefix, content))
        try {
          expect(surveyApps(dir, '/nowhere', sources(up.dir, work))).toMatchObject([
            { app: name, copied: 'pulled', path: prefix, verdict },
          ])
        } finally {
          for (const d of [up.dir, work, dir]) fs.rmSync(d, { recursive: true, force: true })
        }
      })
    }
  }

  test('the clone is fetched on each run', () => {
    const up = appRepository()
    const work = scratch()
    const dir = project(copyAt('vendor/space', 'export const a = 4\n'))
    try {
      expect(surveyApps(dir, '/nowhere', sources(up.dir, work))[0]?.verdict).toBe('edited')
      up.write('src/a.ts', 'export const a = 4\n')
      up.git('commit', '-qam', 'newer still')
      expect(surveyApps(dir, '/nowhere', sources(up.dir, work))[0]?.verdict).toBe('current')
      // A repository that cannot be fetched is a failure, not a reading of the old clone.
      const gone = path.join(work, 'gone')
      expect(() => surveyApps(dir, '/nowhere', sources(gone, work))).toThrow('git fetch')
    } finally {
      for (const d of [up.dir, work, dir]) fs.rmSync(d, { recursive: true, force: true })
    }
  })

  test('a copied walgit is read once, against the repository, without its registry.json and tests', () => {
    const up = appRepository()
    up.write('registry.json', '{}\n')
    up.write('src/a.test.ts', 'test\n')
    up.git('add', '-A')
    up.git('commit', '-qm', 'the manifest and a test')
    const work = scratch()
    const dir = project(copyAt('packages/walgit', copies.current), {
      templates: { walgit: { cliVersion: '0.33.0', path: 'packages/walgit' } },
    })
    try {
      expect(surveyApps(dir, '/nowhere', sources(up.dir, work))).toMatchObject([
        { app: 'walgit', copied: 'template', verdict: 'current', removed: [] },
      ])
    } finally {
      for (const d of [up.dir, work, dir]) fs.rmSync(d, { recursive: true, force: true })
    }
  })

  test('a walgit pulled after it was copied is read once, as pulled', () => {
    const up = appRepository()
    const work = scratch()
    const dir = project(copyAt('packages/walgit', copies.current), {
      templates: { walgit: { cliVersion: '0.33.0', path: 'packages/walgit' } },
      apps: { walgit: { url: up.dir, ref: 'v1.0.0', commit: 'd'.repeat(40) } },
    })
    try {
      expect(surveyApps(dir, '/nowhere', sources(up.dir, work))).toMatchObject([
        { app: 'walgit', copied: 'pulled', verdict: 'current' },
      ])
    } finally {
      for (const d of [up.dir, work, dir]) fs.rmSync(d, { recursive: true, force: true })
    }
  })
})
