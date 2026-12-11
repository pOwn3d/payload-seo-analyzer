/** What guards a publication, and what the README promises about the requirements. */
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

const root = fileURLToPath(new URL('../..', import.meta.url))
const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
const readme = readFileSync(join(root, 'README.md'), 'utf8')
const guard = join(root, 'scripts', 'verify-release-tag.mjs')

describe('release tag guard', () => {
  let repo

  // The throwaway commits must not depend on the developer's signing setup.
  const identity = ['user.name=t', 'user.email=t@example.test', 'commit.gpgsign=false'].flatMap((c) => ['-c', c])
  const git = (...args) => execFileSync('git', [...identity, ...args], { cwd: repo, stdio: 'pipe' })

  const check = (tag) =>
    spawnSync(process.execPath, [guard, tag, 'main'], { cwd: repo, encoding: 'utf8' })

  beforeAll(() => {
    repo = mkdtempSync(join(tmpdir(), 'seo-release-'))
    git('init', '-q', '-b', 'main')
    writeFileSync(join(repo, 'package.json'), JSON.stringify({ version: '1.2.3' }))
    git('add', '.')
    git('commit', '-q', '-m', 'release')
  })

  afterAll(() => rmSync(repo, { recursive: true, force: true }))

  it('accepts the tag of the version in package.json, on a commit of main', () => {
    expect(check('v1.2.3').status).toBe(0)
  })

  it('refuses a tag that names another version', () => {
    const result = check('v1.2.4')
    expect(result.status).toBe(1)
    expect(result.stderr).toMatch(/v1\.2\.4.*1\.2\.3/)
  })

  it('refuses a commit that is not on main', () => {
    git('checkout', '-q', '-b', 'side')
    git('commit', '-q', '--allow-empty', '-m', 'unreviewed')

    const result = check('v1.2.3')
    git('checkout', '-q', 'main')

    expect(result.status).toBe(1)
    expect(result.stderr).toMatch(/not on main/)
  })
})

describe('publication chain', () => {
  // The admin view tests import the package by its own name, which resolves to dist/.
  const buildsFirst = (commands) => {
    expect(commands).toContain('build')
    expect(commands.indexOf('build')).toBeLessThan(commands.indexOf('test'))
  }

  it('builds before testing in the publish job', () => {
    const ci = readFileSync(join(root, '.github', 'workflows', 'ci.yml'), 'utf8')
    const publish = ci.split(/^  publish:$/m)[1]
    buildsFirst([...publish.matchAll(/^      - run: pnpm (\S+)$/gm)].map(([, command]) => command))
  })

  it('builds before testing in prepublishOnly', () => {
    buildsFirst([...manifest.scripts.prepublishOnly.matchAll(/npm run (\S+)/g)].map(([, command]) => command))
  })
})

describe('requirements in the README', () => {
  const rows = Object.fromEntries(
    [...readme.split('## Requirements')[1].split('\n## ')[0].matchAll(/^\| (?:`([^`]+)`|(Node\.js)) \| `(.+?)` \|/gm)].map(
      ([, name, node, range]) => [name ?? node, range.replaceAll('\\|', '|')],
    ),
  )

  it('states the peer ranges and the engines of package.json', () => {
    expect(rows).toEqual({ ...manifest.peerDependencies, 'Node.js': manifest.engines.node })
  })

  it('names the Node versions CI runs', () => {
    const ci = readFileSync(join(root, '.github', 'workflows', 'ci.yml'), 'utf8')
    const matrix = /node-version: \[(.+?)\]/.exec(ci)[1].split(',').map((v) => v.trim())
    expect(readme).toContain(`CI runs the suite on Node ${matrix.join(' and ')}`)
  })
})
