import { afterEach, describe, expect, test } from 'bun:test'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { cleanupProjects, makeProject, runCli } from './fixtures'

/**
 * `zbc list <env> --check` says so when secrets.yaml is encrypted to other keys
 * than its rule in .sops.yaml names. Writing a file under another folder's
 * .sops.yaml does that, and nothing fails until the key the rule promises is
 * asked to open it.
 *
 * The files here are only shaped like sops files: the comparison reads the
 * recipients written beside the values and opens nothing.
 */

const SECRETS = 'packages/infra/environments/production/secrets.yaml'
const PROJECT = 'age1project'
const PERSON = 'age1person'
const OTHER = 'age1other'

const encryptedTo = (...recipients: string[]) =>
  [
    'API_TOKEN: ENC[AES256_GCM,data:x,iv:x,tag:x,type:str]',
    'sops:',
    '  age:',
    ...recipients.map((recipient) => `    - recipient: ${recipient}\n      enc: x`),
    '  mac: ENC[AES256_GCM,data:x,iv:x,tag:x,type:str]',
    '',
  ].join('\n')

const rule = (...recipients: string[]) =>
  [
    'creation_rules:',
    '  - path_regex: environments/production/secrets\\.yaml$',
    `    age: ${recipients.join(',')}`,
    '',
  ].join('\n')

function project(secrets: string, sopsYaml?: string): string {
  const root = makeProject({ secrets })
  if (sopsYaml !== undefined) fs.writeFileSync(path.join(root, '.sops.yaml'), sopsYaml)
  return root
}

const check = (root: string) => runCli(root, ['list', 'production', '--check'])

afterEach(() => {
  cleanupProjects()
})

describe('zbc list --check: who can open secrets.yaml', () => {
  test('warns, naming the keys and the command, when the file and its rule differ', async () => {
    const root = project(encryptedTo(OTHER, PERSON), rule(PROJECT, PERSON))

    const result = await check(root)

    expect(result.exitCode).toBe(0)
    expect(result.stderr).toContain(`⚠ ${SECRETS}`)
    expect(result.stderr).toContain(`in the rule, not in the file: ${PROJECT}\n`)
    expect(result.stderr).toContain(`in the file, not in the rule: ${OTHER}\n`)
    expect(result.stderr).toContain(`sops --config .sops.yaml updatekeys ${SECRETS}`)
  })

  test('says nothing when they are the same keys, in any order', async () => {
    const root = project(encryptedTo(PERSON, PROJECT), rule(PROJECT, PERSON))

    const result = await check(root)

    expect(result.stderr).not.toContain('⚠')
  })

  test('takes the first rule whose path_regex matches, as sops does', async () => {
    const config = [
      'creation_rules:',
      '  - path_regex: environments/preview/',
      `    age: ${OTHER}`,
      '  - path_regex: environments/production/',
      '    age: >-',
      `      ${PROJECT},`,
      `      ${PERSON}`,
      `  - age: ${OTHER}`,
      '',
    ].join('\n')

    const result = await check(project(encryptedTo(PROJECT, PERSON), config))

    expect(result.stderr).not.toContain('⚠')
  })

  test('reads recipients written as a list and as key groups', async () => {
    const config = [
      'creation_rules:',
      '  - key_groups:',
      `      - age: [${PROJECT}]`,
      `        merge: [{ age: [${PERSON}] }]`,
      '',
    ].join('\n')

    const same = await check(project(encryptedTo(PROJECT, PERSON), config))
    const short = await check(project(encryptedTo(PROJECT), config))

    expect(same.stderr).not.toContain('⚠')
    expect(short.stderr).toContain(`in the rule, not in the file: ${PERSON}\n`)
  })

  test('reads a .sops.yaml above the project, and names it from the project', async () => {
    const above = project(encryptedTo(OTHER))
    const root = path.join(above, 'deploy')
    fs.mkdirSync(path.join(above, '.git'))
    fs.mkdirSync(root)
    for (const entry of ['zbc.config.ts', 'package.json', 'packages']) {
      fs.renameSync(path.join(above, entry), path.join(root, entry))
    }
    fs.writeFileSync(
      path.join(above, '.sops.yaml'),
      rule(PROJECT).replace('environments/', 'deploy/packages/infra/environments/'),
    )

    const result = await check(root)

    expect(result.stderr).toContain(`sops --config ../.sops.yaml updatekeys ${SECRETS}`)
  })

  test("leaves alone a .sops.yaml outside the project's repository", async () => {
    const above = project(encryptedTo(OTHER))
    const root = path.join(above, 'repo')
    fs.mkdirSync(path.join(root, '.git'), { recursive: true })
    for (const entry of ['zbc.config.ts', 'package.json', 'packages']) {
      fs.renameSync(path.join(above, entry), path.join(root, entry))
    }
    fs.writeFileSync(path.join(above, '.sops.yaml'), `creation_rules:\n  - age: ${PROJECT}\n`)

    const result = await check(root)

    expect(result.stderr).not.toContain('⚠')
  })

  test('says nothing where there is nothing to compare', async () => {
    const roots = [
      // no .sops.yaml
      project(encryptedTo(OTHER)),
      // not encrypted
      project('API_TOKEN: plain\n', rule(PROJECT)),
      // no rule for this file
      project(
        encryptedTo(OTHER),
        `creation_rules:\n  - path_regex: elsewhere\n    age: ${PROJECT}\n`,
      ),
      // a rule of keys this does not compare
      project(encryptedTo(OTHER), 'creation_rules:\n  - kms: arn:aws:kms:x\n'),
      // a pattern that cannot be read here: no later rule can be assumed to be the one
      project(
        encryptedTo(OTHER),
        `creation_rules:\n  - path_regex: '('\n    age: ${OTHER}\n  - age: ${PROJECT}\n`,
      ),
    ]

    for (const root of roots) {
      const result = await check(root)
      expect(result.exitCode).toBe(0)
      expect(result.stderr).not.toContain('⚠')
    }
  })

  test('is part of --check only, and --json stays a document', async () => {
    const root = project(encryptedTo(OTHER), rule(PROJECT))

    const plain = await runCli(root, ['list', 'production'])
    const json = await runCli(root, ['list', 'production', '--json', '--check'])

    expect(plain.stderr).not.toContain('⚠')
    expect(JSON.parse(json.stdout)).toEqual({ env: 'production', instances: [] })
    expect(json.stderr).toContain(`⚠ ${SECRETS}`)
  })
})
