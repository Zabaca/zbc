import { expect, test } from 'bun:test'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { missingEngineNames } from './engine-carries'

const INFRA = path.resolve(import.meta.dir, '../../templates/infra')

// A false name here would refuse a sound `zbc add` in every up-to-date project.
test('the engine this CLI ships carries everything its own modules import', () => {
  const modules = Object.fromEntries(
    fs
      .readdirSync(path.join(INFRA, 'modules'), { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => [entry.name, path.join(INFRA, 'modules', entry.name)]),
  )
  const src = path.join(INFRA, 'src')
  expect(missingEngineNames({ projectSrc: src, templateSrc: src, modules })).toEqual([])
})
