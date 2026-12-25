import * as fs from 'node:fs'
import * as path from 'node:path'
import { defineCommand } from 'citty'
import { findProjectRoot } from '../utils/find-project-root'
import { refuseExtraArguments } from '../utils/extra-arguments'
import { readChanges } from '../utils/changes'
import { refreshCopiedTemplates, type RefreshResult } from '../utils/copy-refresh'
import {
  auditPrefix,
  mergeInProgress,
  OlderRef,
  pullEngine,
  SubtreeConflict,
} from '../utils/engine-pull'
import { movePins } from '../utils/pins'
import { removedAppsHeld } from '../utils/removed-apps'
import { checkEnvironments } from '../utils/update-check'
import {
  hiddenEdits,
  markFinished,
  markStarted,
  operationInProgress,
  stillOnItsBranch,
  unfinishedRun,
  wayBack,
} from '../utils/update-guard'
import { renderReport, summarizeChanged, type UpdateReport } from '../utils/update-report'
import {
  assertStampReadable,
  compareVersions,
  engineIsLinked,
  readAppStamps,
  readStamp,
  STAMP_FILE,
  stampPath,
  type VendorStamp,
  writeStamp,
} from '../utils/vendor-stamp'
import {
  coreRefForVersion,
  DEFAULT_CORE_URL,
  ensureCleanGitTree,
  git,
  gitPrefix,
  gitTopLevel,
  isVendorMode,
  VENDOR_PREFIX,
} from '../utils/subtree'
import { describeAppAudit, updateVendoredApp, VENDORED_APPS } from '../utils/vendored-app'
import pkg from '../../package.json' with { type: 'json' }

/** Say why, that the tree is as it was, and the command to run next. */
function fail(cause: string, next?: string): never {
  console.error(`✗ ${cause}`)
  if (next) console.error(`    ${next}`)
  console.error('Nothing was changed.')
  process.exit(1)
}

/** `-C <top> ` for a project in a subfolder, where git subtree refuses to run; else nothing. */
function gitFromTop(projectRoot: string, prefix: string): string {
  const top = gitTopLevel(projectRoot)
  return top === null || prefix === VENDOR_PREFIX
    ? ''
    : `-C ${JSON.stringify(path.relative(process.cwd(), top) || '.')} `
}

/** Put the tree back as `start` had it, clean: what a half-done update wrote goes. */
function restore(projectRoot: string, start: string): void {
  if (mergeInProgress(projectRoot)) git(projectRoot, ['merge', '--abort'])
  git(projectRoot, ['reset', '--quiet', '--hard', start])
  git(projectRoot, ['clean', '--quiet', '-fd', '--', '.'])
}

/** Project-relative files that differ from `start`, committed, staged or new. */
function changedSince(projectRoot: string, start: string): string[] {
  const list = (args: string[]) => git(projectRoot, args).split('\0').filter(Boolean)
  return [
    ...new Set([
      ...list(['diff', '--name-only', '--no-renames', '--relative', '-z', start]),
      ...list(['ls-files', '--others', '--exclude-standard', '-z']),
    ]),
  ]
}

const dependencyFilesChanged = (changed: string[]) =>
  changed.some((line) => /(^|\/)package\.json($|:)/.test(line))

async function hasCopiedEngine(projectRoot: string): Promise<boolean> {
  return (
    !(await engineIsLinked(projectRoot)) &&
    fs.existsSync(path.join(projectRoot, 'packages/infra/src/define-module.ts'))
  )
}

/**
 * Of these files, the ones a commit changed (`M`) or deleted (`D`) since the
 * engine was last vendored. A comment the project rewrote, or a file it put
 * back to an older release, reads to the refresh like a stale copy of ours.
 */
function sinceVendored(
  projectRoot: string,
  start: string,
  filter: 'M' | 'D',
  files: string[],
): string[] {
  if (files.length === 0) return []
  // The engine's own date in the stamp, not a vendored app's beside it.
  const vendored = git(projectRoot, [
    'log',
    '-1',
    '--format=%H',
    '-G^  "vendoredAt":',
    start,
    '--',
    STAMP_FILE,
  ]).trim()
  const out = git(projectRoot, [
    'log',
    vendored ? `${vendored}..${start}` : start,
    `--diff-filter=${filter}`,
    '--no-renames',
    // A conflict resolved, or an edit made while merging.
    '--diff-merges=cc',
    '--format=',
    '--name-only',
    '--relative',
    '--',
    ...files,
  ])
  return [...new Set(out.split('\n').filter(Boolean))]
}

/** Of the files this run wrote, those the project had deleted since it vendored them. */
function deletedByProject(projectRoot: string, start: string, files: string[]): string[] {
  const back = files.filter((file) => fs.existsSync(path.join(projectRoot, file)))
  return sinceVendored(projectRoot, start, 'D', back)
}

/**
 * Refuse to start where a failure could not be undone without cost, or where a
 * run that was killed has left its work. Returns the commit to go back to.
 */
async function startingPoint(projectRoot: string): Promise<string> {
  const head = git(projectRoot, ['rev-parse', 'HEAD']).trim()
  const operation = operationInProgress(projectRoot)
  // Asked first: the way back below would erase these edits.
  const hidden = hiddenEdits(projectRoot)
  if (hidden.length > 0) {
    fail(
      [
        'git was told to ignore changes to these files, and they have changes a failed update could not keep:',
        ...hidden.map((file) => `    ${file}`),
        "  Keep a copy of each, give git's own version back, then update and put your copy in place again:",
      ].join('\n'),
      'git update-index --no-assume-unchanged <file>   (or --no-skip-worktree), then git stash',
    )
  }
  const unfinished = unfinishedRun(projectRoot)
  // A run leaves at most a merge; any other operation was started since.
  if (unfinished && (!operation || operation === 'a merge')) {
    const dirty = git(projectRoot, ['status', '--porcelain', '--untracked-files=normal']).trim()
    if (dirty || operation) {
      const began = unfinished.start.slice(0, 7)
      if (!stillOnItsBranch(projectRoot, unfinished)) {
        const branch = unfinished.branch.replace('refs/heads/', '') || 'a detached HEAD'
        fail(
          [
            `An earlier zbc update was stopped part way, on ${branch} (it began at ${began}), and this is not there.`,
            '  What is uncommitted here may be yours, so zbc prints no command that would move it.',
            `  Go back to ${branch} and run this again, or commit or stash what is here first.`,
          ].join('\n'),
        )
      }
      const since =
        unfinished.start === head
          ? ''
          : `\n  Commits made since, by that run or by you, leave the branch with it: git log ${unfinished.start.slice(0, 12)}..HEAD`
      fail(
        `An earlier zbc update was stopped part way (it began at ${began}). To set aside what it left and go back to there:${since}`,
        wayBack(projectRoot, unfinished.start),
      )
    }
    markFinished(projectRoot)
  }
  if (operation) fail(`${operation} is in progress here. Finish it or abort it, then update.`)
  ensureCleanGitTree(projectRoot)
  if (fs.lstatSync(stampPath(projectRoot), { throwIfNoEntry: false })?.isSymbolicLink()) {
    fail(`${STAMP_FILE} is a symbolic link, and zbc does not write through one.`)
  }
  await assertStampReadable(projectRoot)
  return head
}

/** The stamp keeps its date when nothing it says has changed, so a repeat run changes nothing. */
const dateOf = (stamp: VendorStamp | null, mode: string, ref?: string) =>
  stamp?.mode === mode && stamp.cliVersion === pkg.version && stamp.coreRef === ref
    ? stamp.vendoredAt || undefined
    : undefined

/** The copy refresh's findings, as the report says them. */
function addCopyResult(report: UpdateReport, copy: RefreshResult, again: string): void {
  for (const { path: file, comments } of copy.superseded) {
    const said =
      `${file}: the keys added to it by hand are in this version's type` +
      (comments.length > 0
        ? `. Gone with them, the comments this version does not have: ${comments.map((c) => `"${c}"`).join(' ')}`
        : '')
    console.log(`  replaced ${said}`)
    report.replaced.push(said)
  }
  report.replaced.push(
    ...copy.overwritten.map((file) => `${file}: your edit, replaced because you asked`),
  )
  report.kept.push(
    ...copy.linked.map((file) => `${file}: a symbolic link, which zbc does not write through`),
  )
  report.changed.push(...copy.added.map((dir) => `${dir}/ is new: a refreshed module imports it`))
  for (const kept of copy.kept) {
    const verb = kept.files.length === 1 ? 'matches' : 'match'
    report.kept.push(
      `keep ${kept.path} (${kept.files.join(', ')} ${verb} no version zbc shipped), at its old version`,
    )
  }
  for (const file of copy.own) report.kept.push(`yours, left in place: ${file}`)
  if (copy.kept.length > 0) {
    report.kept.push(
      `To take zbc's: \`${again} --overwrite-module <name>[,<name>]\`, or \`--overwrite-edits\` for all`,
    )
  }
  const missing = Object.entries(copy.missingDependencies)
  if (missing.length > 0) {
    report.byHand.push(
      `Install what the refreshed modules need:\ncd packages/infra && bun add ${missing
        .map(([name, version]) => `'${name}@${version}'`)
        .join(' ')}`,
    )
  }
}

export const updateCommand = defineCommand({
  meta: {
    name: 'update',
    description: `Bring the vendored zbc engine, built-in modules and CLI pin up to this CLI's version`,
  },
  args: {
    app: {
      type: 'positional',
      description: `A vendored app to update instead of the engine (${Object.keys(VENDORED_APPS).join(', ')})`,
      required: false,
    },
    ref: {
      type: 'string',
      description:
        'Vendored apps (space, walgit): the ref to pull (default: the newest version tag; a branch pulls the newest commit)',
    },
    'app-url': {
      type: 'string',
      description: 'Vendored apps (space, walgit): pull from this repository instead (a fork)',
    },
    'core-url': {
      type: 'string',
      description: `zbc-core repository (default: ${DEFAULT_CORE_URL})`,
    },
    'core-ref': {
      type: 'string',
      description: 'zbc-core ref to pull (default: the tag matching this CLI version)',
    },
    'overwrite-engine-edits': {
      type: 'boolean',
      description: "Copy mode: replace engine files the project edited with this CLI's",
      default: false,
    },
    'overwrite-edits': {
      type: 'boolean',
      description:
        "Copy mode: replace edited engine files and edited or own built-in-named modules with this CLI's",
      default: false,
    },
    'overwrite-module': {
      type: 'string',
      description:
        "Copy mode: replace these edited or own built-in-named modules with this CLI's (comma-separated), leaving the others kept",
    },
    strict: {
      type: 'boolean',
      description: `Exit non-zero if ${VENDOR_PREFIX}/ holds files zbc-core does not ship`,
      default: false,
    },
  },
  async run({ args }) {
    refuseExtraArguments(
      args,
      1,
      (ignored) =>
        `zbc update takes at most one app: ${ignored} would be ignored. Nothing was updated.\n` +
        'Update one per command: zbc update <app>, and zbc update with no app for the engine.',
    )

    const projectRoot = await findProjectRoot()

    // A vendored app is updated by name, and only it: the engine's vintage is a
    // separate pull of a separate repository, on its own versions.
    if (args.app !== undefined) {
      const app = VENDORED_APPS[args.app]
      if (!app) {
        console.error(
          `✗ "${args.app}" is not a vendored app. Available: ${Object.keys(VENDORED_APPS).join(', ')}. Run \`zbc update\` alone for the engine and modules.`,
        )
        process.exit(1)
      }
      console.log(`zbc update: ${app.name} → ${app.prefix}`)
      let result: Awaited<ReturnType<typeof updateVendoredApp>>
      try {
        result = await updateVendoredApp(projectRoot, app, { ref: args.ref, url: args['app-url'] })
      } catch (err) {
        console.error(`✗ ${(err as Error).message}`)
        process.exit(1)
      }
      const version = `${result.ref} (${result.commit.slice(0, 12)})`
      if (result.state === 'current') {
        console.log(`✓ ${app.prefix} already has the newest: ${version}. Nothing was written.`)
        return
      }
      console.log(`✓ ${app.prefix} is on ${version}`)
      for (const pattern of result.workspacesAdded) console.log(`  workspace added: ${pattern}`)
      for (const line of describeAppAudit(app, result.audit)) console.log(line)
      console.log(
        result.state === 'pulled'
          ? '  Review the squash merge commit, commit .zbc-vendor.json, and run `bun install`.'
          : '  git already had that commit, so none was made. Commit .zbc-vendor.json, and run `bun install`.',
      )
      return
    }

    // Copy mode used to be a dead end here: the only way to receive an engine
    // fix was a hand diff, which is how consumers ended up reimplementing what
    // we ship. The CLI carries the templates, so it can re-lay them in place.
    const stamp = await readStamp(projectRoot)
    // The subtree prefix as git sees it: `vendor/zbc` at the top level,
    // `deploy/zbc/vendor/zbc` for a project in a subfolder. Always derived; the
    // stamp's copy is information, and a stale one is said and then ignored.
    const prefix = gitPrefix(projectRoot)
    const recordedPrefix = stamp?.mode === 'subtree' ? (stamp.prefix ?? VENDOR_PREFIX) : prefix
    if (recordedPrefix !== prefix) {
      console.warn(
        `⚠ ${STAMP_FILE} records the subtree at ${recordedPrefix}/, but this project's is ${prefix}/ (the folder moved?). Using ${prefix}/.`,
      )
      console.warn(
        `  git's subtree history names ${recordedPrefix}/, so a pull at ${prefix}/ may be refused as never added; re-vendor at ${prefix}/ if it is.`,
      )
    }

    const vendored = await isVendorMode(projectRoot)
    if (!vendored) {
      // A stamp saying `subtree` with no engine under the prefix is the varnick
      // failure itself: the vendoring did not land. Refreshing copied templates
      // would repair nothing (subtree init copies no engine) and would erase the
      // record that this is a subtree project, so say what is wrong instead.
      if (stamp?.mode === 'subtree') {
        console.error(
          `✗ ${STAMP_FILE} says this project vendors zbc as a subtree, but ${prefix}/src is missing: the subtree never landed, or was removed.`,
        )
        console.error(
          `  Re-vendor it: git ${gitFromTop(projectRoot, prefix)}subtree add --prefix=${prefix} ${DEFAULT_CORE_URL} ${stamp.coreRef ?? coreRefForVersion(pkg.version)} --squash`,
        )
        process.exit(1)
      }

      // The zbc repo itself consumes its own templates through symlinks: there
      // is nothing vendored to refresh, and nothing to stamp.
      if (await engineIsLinked(projectRoot)) {
        console.log(
          'zbc update: packages/infra/src is a symlink into the templates: this project develops zbc itself, nothing to refresh.',
        )
        return
      }
    }

    // An older CLI would take the engine backwards, and the pins with it. A ref
    // named outright is the way to ask for that.
    if (stamp && !args['core-ref'] && compareVersions(stamp.cliVersion, pkg.version) > 0) {
      fail(
        `This zbc is v${pkg.version}, older than the engine here (v${stamp.cliVersion}): updating would move it backwards.`,
        'bunx @zabaca/zbc@latest update',
      )
    }

    const named = String(args['overwrite-module'] ?? '')
      .split(',')
      .map((name) => name.trim())
      .filter(Boolean)
    for (const name of named) {
      if (!vendored && !fs.existsSync(path.join(projectRoot, 'packages/infra/modules', name))) {
        console.error(
          `✗ --overwrite-module ${name}: packages/infra/modules/${name} does not exist.`,
        )
        process.exit(1)
      }
    }
    const refresh = {
      overwriteEngine: args['overwrite-engine-edits'] || args['overwrite-edits'],
      overwriteModules: args['overwrite-edits'] || (named.length > 0 ? named : false),
      // Only a copy's own stamp says which release its `config.ts` came from.
      vendored: stamp?.mode === 'copy' ? stamp.cliVersion : undefined,
    }

    // A command printed for later names this version: the bare `zbc update`
    // runs whatever the project pins, which may be older than what it has by then.
    const again = [
      `bunx @zabaca/zbc@${pkg.version} update`,
      ...(args['core-url'] ? [`--core-url ${args['core-url']}`] : []),
      ...(args['core-ref'] ? [`--core-ref ${args['core-ref']}`] : []),
    ].join(' ')

    // Everything below writes, and some of it commits; this is what lets a
    // failure put all of it back.
    let start: string
    try {
      start = await startingPoint(projectRoot)
    } catch (err) {
      fail((err as Error).message)
    }

    const report: UpdateReport = {
      from: stamp?.cliVersion ?? null,
      to: pkg.version,
      mode: vendored ? 'subtree' : 'copy',
      changed: [],
      replaced: [],
      kept: [],
      byHand: [],
      changes: [],
    }
    let ownInPrefix = 0

    try {
      markStarted(projectRoot, start)
      if (vendored) {
        const url = args['core-url'] ?? DEFAULT_CORE_URL
        const ref = args['core-ref'] ?? coreRefForVersion(pkg.version)
        console.log(`zbc update: ${url} @ ${ref} → ${prefix}`)
        const pull = pullEngine(projectRoot, {
          url,
          ref,
          stampRef: stamp?.coreRef,
          older: Boolean(args['core-ref']),
        })
        if (pull.reconnected) {
          console.log(
            `  ${prefix}/'s squash commit was lost (a squash-merged pull request does that); linked to ${pull.reconnected.slice(0, 7)} again`,
          )
        }
        const held = stamp?.coreRef ?? 'the version pulled before'
        if (pull.back) report.engine = `The engine went BACK: ${held} → ${ref}`
        else if (stamp?.cliVersion === pkg.version && stamp.coreRef && stamp.coreRef !== ref) {
          report.engine = `The engine went ${stamp.coreRef} → ${ref}`
        }
        for (const file of pull.replaced) {
          console.log(`  replaced ${file}: it read exactly like a version zbc published`)
        }
        report.pulled = { since: start, files: pull.replaced }
        const audit = auditPrefix(projectRoot, pull.target)
        ownInPrefix = audit.own.length
        report.kept.push(
          ...audit.edited.map((f) => `${prefix}/${f}: your edit, merged with the new version`),
          ...audit.older.map(
            (f) =>
              `${prefix}/${f}: reads as an older release, not as an edit of yours; left as it is`,
          ),
          ...audit.removed.map((f) => `${prefix}/${f}: removed here, left removed`),
          ...audit.own.map((f) => `${prefix}/${f}: yours`),
        )
        if (audit.older.length > 0) {
          report.byHand.push(
            `Some files under ${prefix}/ are older than ${ref} (listed under Kept), so the engine is mixed. To take this version's, from the repository's top:\ngit show ${pull.target.slice(0, 12)}:<file> > ${prefix}/<file>`,
          )
        }
        if (audit.own.length > 0) {
          report.byHand.push(
            `Move your own files out of ${prefix}/: it is upstream's, and \`git subtree push\` would carry them there.`,
          )
        }
        // A project may hold a second, copied engine beside the subtree; a pull
        // never reaches it.
        if (await hasCopiedEngine(projectRoot)) {
          const copy = await refreshCopiedTemplates(projectRoot, refresh)
          if (copy.editedEngine.length > 0) {
            report.kept.push(
              `packages/infra (a copied engine beside ${prefix}/): not refreshed, its engine has your edits in ${copy.editedEngine.join(', ')}`,
            )
            report.byHand.push(
              `To refresh the copied engine and its modules too: ${again} --overwrite-engine-edits`,
            )
          } else addCopyResult(report, copy, again)
        }
        await writeStamp(projectRoot, {
          mode: 'subtree',
          cliVersion: pkg.version,
          coreRef: ref,
          prefix,
          vendoredAt: dateOf(stamp, 'subtree', ref),
        })
      } else {
        console.log(`zbc update: copy mode, refreshing bundled templates from zbc v${pkg.version}`)
        const copy = await refreshCopiedTemplates(projectRoot, refresh)
        if (copy.editedEngine.length > 0) {
          console.error("✗ The engine in packages/infra/src has edits of this project's own:")
          for (const file of copy.editedEngine) {
            console.error(`    ${file}`)
            if (file.endsWith('/config.ts') && copy.configStop) {
              console.error(`      ${copy.configStop}`)
            }
          }
          console.error(
            '  No version of zbc shipped these files as they read here, and the engine cannot be\n' +
              '  refreshed in part. Nothing was changed. Move the edits out of packages/infra/src,\n' +
              `  or run \`${again} --overwrite-engine-edits\` to replace them with this CLI's files.`,
          )
          markFinished(projectRoot)
          process.exit(1)
        }
        for (const skip of copy.skipped) console.log(`  skip ${skip.path} (${skip.reason})`)
        for (const gone of copy.removed) console.log(`  remove ${gone} (no longer shipped)`)
        addCopyResult(report, copy, again)
        if (copy.refreshed.length === 0) {
          console.log('  nothing to refresh (no copied engine or built-in modules found)')
        }
        await writeStamp(projectRoot, {
          mode: 'copy',
          cliVersion: pkg.version,
          vendoredAt: dateOf(stamp, 'copy'),
        })
      }

      const pins = await movePins(projectRoot, pkg.version)
      const added = report.changed.splice(0)
      // A file the pins rewrote is said once, by what was done to it.
      const pinned = new Set(pins.moved.map((line) => line.split(':')[0]))
      const files = changedSince(projectRoot, start).filter((file) => !pinned.has(file))
      report.changed.push(...summarizeChanged(files), ...added)
      report.changed.push(...pins.moved)
      const said = new Set(report.replaced.map((line) => line.split(':')[0]))
      const copied = files.filter((file) => file.startsWith('packages/infra/'))
      report.replaced.push(
        ...sinceVendored(projectRoot, start, 'M', copied)
          .filter((file) => !said.has(file))
          .map((file) => `${file}: changed here since it was vendored`),
        ...deletedByProject(projectRoot, start, copied)
          .filter((file) => !said.has(file))
          .map((file) => `${file}: deleted here since it was vendored, and back`),
      )
      if (pins.quoted.length > 0) {
        report.byHand.push(
          [
            'A test quotes a workflow call that now names another version. Expect it to fail until it says the new one:',
            ...pins.quoted,
          ].join('\n'),
        )
      }
      if (pins.left.length > 0) {
        report.byHand.push(
          [
            `The CLI is named here and was not moved to ${pkg.version}. Change these yourself where you mean to:`,
            ...pins.left,
          ].join('\n'),
        )
      }
      markFinished(projectRoot)
    } catch (err) {
      try {
        restore(projectRoot, start)
        markFinished(projectRoot)
      } catch (stuck) {
        console.error(`✗ ${(err as Error).message}`)
        console.error(`The tree could not be put back: ${(stuck as Error).message}`)
        console.error(`Once git can write here again: ${wayBack(projectRoot, start)}`)
        process.exit(1)
      }
      if (err instanceof OlderRef) fail(err.message, 'bunx @zabaca/zbc@latest update')
      if (err instanceof SubtreeConflict) {
        const url = args['core-url'] ?? DEFAULT_CORE_URL
        const ref = args['core-ref'] ?? coreRefForVersion(pkg.version)
        // git subtree runs only at the top level; say how to get there from here.
        const at = gitFromTop(projectRoot, prefix)
        const link = err.link ? `git ${at}merge --ff-only ${err.link} && ` : ''
        fail(
          [
            `${prefix}/ has edits of this project's own that conflict with ${ref}:`,
            ...err.files.map((file) => `    ${file}`),
            `  Merge them yourself (resolve, \`git commit\`, then run \`${again}\`):`,
          ].join('\n'),
          `${link}git ${at}subtree pull --prefix=${prefix} ${url} ${ref} --squash`,
        )
      }
      fail((err as Error).message)
    }

    if (dependencyFilesChanged(report.changed)) {
      report.byHand.push('bun install, and commit the lockfile with the rest.')
    }
    report.byHand.push(...(await checkEnvironments(projectRoot)))
    for (const app of Object.keys(await readAppStamps(projectRoot))) {
      report.byHand.push(
        `The vendored app ${app} is updated on its own: bunx @zabaca/zbc@${pkg.version} update ${app}`,
      )
    }
    if (report.changed.length > 0) {
      const typed = fs.existsSync(path.join(projectRoot, 'packages/infra/tsconfig.json'))
      report.byHand.push(
        [
          `Before the next apply, ${typed ? 'typecheck, then ' : ''}see what it would do (\`plan\` applies nothing):`,
          ...(typed ? ['cd packages/infra && bunx tsc --noEmit'] : []),
          `bunx @zabaca/zbc@${pkg.version} plan <env>`,
        ].join('\n'),
      )
    }
    if (git(projectRoot, ['status', '--porcelain']).trim() !== '') {
      report.byHand.push(
        `Review \`git diff\`, then: git add -A && git commit -m "zbc update ${pkg.version}"` +
          (vendored ? ` (${prefix}/ itself is already committed)` : ''),
      )
    }
    report.changes = readChanges(report.from)
    for (const line of renderReport(report)) console.log(line)
    for (const app of await removedAppsHeld(projectRoot)) console.log(app.line)
    if (args.strict && ownInPrefix > 0) process.exit(1)
  },
})
