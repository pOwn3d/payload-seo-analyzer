import { describe, it, expect } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { PACKAGE_NAME, extractImportedNames, leftoverNotice } from '../uninstall.mjs'

const SCRIPT = fileURLToPath(new URL('../uninstall.mjs', import.meta.url))

// Regression guard: PACKAGE_NAME used to be hardcoded to `@consilioweb/seo-analyzer`
// while the package ships as `@consilioweb/payload-seo-analyzer`. Nothing matched,
// nothing was removed, and the script still announced "Uninstall complete".
describe('uninstall script — package identity', () => {
  it('reads its own published name from package.json', () => {
    const pkg = JSON.parse(
      fs.readFileSync(new URL('../../package.json', import.meta.url), 'utf-8'),
    )
    expect(PACKAGE_NAME).toBe(pkg.name)
    expect(PACKAGE_NAME).toBe('@consilioweb/payload-seo-analyzer')
  })
})

describe('uninstall script — import detection', () => {
  it('extracts names from a real import of this package', () => {
    const source = `import { seoAnalyzerPlugin, seoFields } from '${PACKAGE_NAME}'\n`
    expect(extractImportedNames(source)).toEqual(['seoAnalyzerPlugin', 'seoFields'])
  })

  it('extracts names from a subpath import', () => {
    const source = `import { SeoView } from '${PACKAGE_NAME}/views'\n`
    expect(extractImportedNames(source)).toEqual(['SeoView'])
  })

  it('honours `as` renaming', () => {
    const source = `import { seoAnalyzerPlugin as seo } from '${PACKAGE_NAME}'\n`
    expect(extractImportedNames(source)).toEqual(['seo'])
  })

  it('ignores imports from another package', () => {
    const source = `import { somethingElse } from '@consilioweb/payload-support'\n`
    expect(extractImportedNames(source)).toEqual([])
  })
})

// The script used to rewrite source files by text search. On the two shapes below
// it left a config that no longer parsed, and deleted a `return`.
const CONFIG = [
  `import { buildConfig } from 'payload'`,
  `import { seoAnalyzerPlugin } from '${PACKAGE_NAME}'`,
  `import { other } from './other'`,
  ``,
  `export default buildConfig({`,
  `  plugins: [seoAnalyzerPlugin({ collections: ['pages'] }), other()],`,
  `})`,
  ``,
].join('\n')

const METADATA = [
  `import {`,
  `  buildSeoMetadata,`,
  `} from '${PACKAGE_NAME}'`,
  ``,
  `export function generateMetadata(doc) {`,
  `  return buildSeoMetadata({ doc })`,
  `}`,
  ``,
].join('\n')

const IMPORT_MAP = `import { SeoNavLink } from '${PACKAGE_NAME}/client'\n`

/** A throwaway project with fake package managers that only record what they were asked. */
function makeProject(files, { failing = false } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'seo-uninstall-'))
  const project = path.join(root, 'project')
  const bin = path.join(root, 'bin')
  const log = path.join(root, 'commands.log')
  for (const [name, content] of Object.entries({ 'package.json': '{}', ...files })) {
    fs.mkdirSync(path.dirname(path.join(project, name)), { recursive: true })
    fs.writeFileSync(path.join(project, name), content)
  }
  fs.mkdirSync(bin)
  for (const tool of ['npm', 'npx', 'pnpm', 'yarn', 'bun']) {
    fs.writeFileSync(
      path.join(bin, tool),
      `#!/bin/sh\necho "${tool} $*" >> "${log}"\nexit ${failing ? 1 : 0}\n`,
      { mode: 0o755 },
    )
  }
  const snapshot = () =>
    Object.fromEntries(
      fs
        .readdirSync(project, { recursive: true })
        .filter((name) => fs.statSync(path.join(project, name)).isFile())
        .map((name) => [name, fs.readFileSync(path.join(project, name), 'utf-8')]),
    )
  const run = (...args) => {
    // INIT_CWD is set by the package manager running the tests: it MUST point at the copy.
    const result = spawnSync(process.execPath, [SCRIPT, ...args], {
      cwd: project,
      env: { PATH: `${bin}:/bin`, INIT_CWD: project },
      encoding: 'utf-8',
    })
    return { status: result.status, output: `${result.stdout}${result.stderr}` }
  }
  const commands = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf-8').trim().split('\n') : [])
  return { run, commands, snapshot, destroy: () => fs.rmSync(root, { recursive: true, force: true }) }
}

describe('uninstall script — dry run by default', () => {
  const files = {
    'src/payload.config.ts': CONFIG,
    'src/app/metadata.ts': METADATA,
    'next.config.mjs': `export default { transpilePackages: ['${PACKAGE_NAME}'] }\n`,
  }

  it.each([[[]], [['--dry-run']], [['--write', '--dry-run']]])(
    'changes nothing and runs nothing with %j',
    (args) => {
      const project = makeProject(files)
      const before = project.snapshot()

      const { status, output } = project.run(...args)

      expect(status).toBe(0)
      expect(project.snapshot()).toEqual(before)
      expect(project.commands()).toEqual([])
      expect(output).toContain('Nothing was changed')
      expect(output).not.toContain('Uninstall complete')
      project.destroy()
    },
  )

  it('reports every reference with its file and line, outside src/ too', () => {
    const project = makeProject(files)

    const { output } = project.run()

    expect(output).toContain('src/payload.config.ts:2')
    expect(output).toContain('src/payload.config.ts:6')
    expect(output).toContain('src/app/metadata.ts:3')
    expect(output).toContain('src/app/metadata.ts:6')
    expect(output).toContain('return buildSeoMetadata({ doc })')
    expect(output).toContain('next.config.mjs:1')
    project.destroy()
  })
})

describe('uninstall script — what counts as a reference', () => {
  it('skips dependencies and build output, but not a source folder named like them', () => {
    const project = makeProject({
      'node_modules/x/index.js': `require('${PACKAGE_NAME}')\n`,
      '.next/server/chunk.js': `require('${PACKAGE_NAME}')\n`,
      'dist/config.js': `require('${PACKAGE_NAME}')\n`,
      'src/blocks/build/fields.ts': [
        `import * as seo from '${PACKAGE_NAME}'`,
        `import { metaFields } from '${PACKAGE_NAME}'`,
        `export const fields = [...metaFields(), ...seo.seoFields()]`,
      ].join('\n'),
    })

    const { output } = project.run()

    expect(output).toContain('src/blocks/build/fields.ts:3')
    expect(output).not.toContain('node_modules/')
    expect(output).not.toContain('.next/')
    expect(output).not.toContain('dist/config.js')
    project.destroy()
  })

  it.each([
    [`const plugin = require('${PACKAGE_NAME}')`],
    [`const views = await import(\`${PACKAGE_NAME}/views\`)`],
    [`export { SeoNavLink } from "${PACKAGE_NAME}/client"`],
    [`const Component = '${PACKAGE_NAME}/client#SeoNavLink'`],
  ])('keeps the package for: %s', (source) => {
    const project = makeProject({ 'src/a.ts': `${source}\n` })

    expect(project.run('--write').status).toBe(1)

    expect(project.commands()).toEqual([])
    project.destroy()
  })
})

describe('uninstall script — --write', () => {
  it('keeps the package, and the code, while the code still imports it', () => {
    const project = makeProject({ 'src/payload.config.ts': CONFIG, 'src/app/metadata.ts': METADATA })
    const before = project.snapshot()

    const { status, output } = project.run('--write')

    expect(status).toBe(1)
    expect(project.snapshot()).toEqual(before)
    expect(project.commands()).toEqual([])
    expect(output).toContain('src/payload.config.ts:2')
    expect(output).not.toContain('Uninstall complete')
    project.destroy()
  })

  it.each([
    ['npm', {}, [`npm uninstall ${PACKAGE_NAME}`, 'npm run generate:importmap']],
    ['pnpm', { 'pnpm-lock.yaml': '' }, [`pnpm remove ${PACKAGE_NAME}`, 'pnpm run generate:importmap']],
  ])('removes the package and regenerates the import map (%s)', (_pm, lock, expected) => {
    // Only the generated import map and a comment still name the package.
    const project = makeProject({
      ...lock,
      'src/app/(payload)/admin/importMap.js': IMPORT_MAP,
      'src/payload.config.ts': `// ${PACKAGE_NAME} was removed\nexport default {}\n`,
    })

    const { status, output } = project.run('--write')

    expect(status).toBe(0)
    expect(project.commands()).toEqual(expected)
    expect(output).toContain('Uninstall complete')
    expect(output).toContain('seo-gsc-auth')
    project.destroy()
  })

  it('does not claim success when a command fails', () => {
    const project = makeProject({}, { failing: true })

    const { status, output } = project.run('--write')

    expect(status).toBe(1)
    expect(output).toContain('Uninstall incomplete')
    expect(output).not.toContain('Uninstall complete')
    project.destroy()
  })
})

// The uninstall script removes the package but never touches the database. What
// it PRINTS is therefore the only warning a user gets about what survives —
// including a live Google OAuth refresh token.
describe('uninstall script — what it leaves behind', () => {
  it('names the seven plugin collections', () => {
    const text = leftoverNotice().join('\n')
    for (const slug of [
      'seo-gsc-auth',
      'seo-settings',
      'seo-redirects',
      'seo-score-history',
      'seo-performance',
      'seo-logs',
      'seo-rank-history',
    ]) {
      expect(text).toContain(slug)
    }
  })

  it('puts seo-gsc-auth FIRST and calls its content a credential', () => {
    const lines = leftoverNotice()
    const slugLine = (slug) => lines.findIndex((l) => l.includes(slug))
    // It holds an encrypted refresh token: it must not be the last one dropped.
    expect(slugLine('seo-gsc-auth')).toBeLessThan(slugLine('seo-settings'))
    expect(slugLine('seo-gsc-auth')).toBeLessThan(slugLine('seo-logs'))

    const text = lines.join('\n')
    expect(text).toMatch(/OAUTH/i)
    expect(text).toMatch(/REFRESH TOKEN/i)
    // Dropping the table does not revoke the grant — say where to do that.
    expect(text).toContain('myaccount.google.com/permissions')
  })

  it('warns about the fields injected into the HOST collections, meta included', () => {
    const text = leftoverNotice().join('\n')
    expect(text).toContain('isCornerstone')
    expect(text).toContain('focusKeyword')
    expect(text).toContain('focusKeywords')
    expect(text).toContain('meta.title')
    expect(text).toContain('meta.description')
    // meta may belong to @payloadcms/plugin-seo, and it is editorial content
    // either way: dropping it deletes what editors wrote.
    expect(text).toContain('@payloadcms/plugin-seo')
    expect(text).toMatch(/EDITORIAL CONTENT/i)
  })

  it('says removing those fields is a schema change, and how to apply it', () => {
    const text = leftoverNotice().join('\n')
    expect(text).toContain('payload migrate:create')
    expect(text).toContain('payload migrate')
    expect(text).toMatch(/Never `push`/)
  })

  it('mentions that seo-logs holds visitor referrer / user-agent, and no IP', () => {
    const text = leftoverNotice().join('\n')
    expect(text).toMatch(/referrer/i)
    expect(text).toMatch(/user-agent/i)
    expect(text).toMatch(/no IP/i)
  })

  it('returns plain lines with no ANSI escapes, so the wording stays greppable', () => {
    for (const line of leftoverNotice()) {
      expect(typeof line).toBe('string')
      // eslint-disable-next-line no-control-regex
      expect(line).not.toMatch(/\x1b\[/)
    }
  })
})
