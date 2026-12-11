#!/usr/bin/env node

// Uninstall helper for this package.
//
// It never edits your source files: it lists every line that still refers to the
// package, for you to remove. A dry run is the default; `--write` removes the
// package and regenerates the import map, once the code no longer imports it.
//
// Usage: npx seo-analyzer-uninstall [--write]

import fs from 'node:fs'
import path from 'node:path'
import { execSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const SELF_PATH = fileURLToPath(import.meta.url)

/**
 * The package name is read from our own package.json rather than hardcoded.
 * It used to be hardcoded as `@consilioweb/seo-analyzer` while the package is
 * actually published as `@consilioweb/payload-seo-analyzer`: no import matched,
 * the removal command removed nothing, and the script still printed
 * "Uninstall complete". A hardcoded name cannot drift here.
 */
function readPackageName() {
  const pkgPath = path.join(path.dirname(SELF_PATH), '..', 'package.json')
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf-8'))
  if (!pkg.name) throw new Error(`No "name" field in ${pkgPath}`)
  return pkg.name
}

export const PACKAGE_NAME = readPackageName()

/** Escape a string so it can be embedded literally in a RegExp. */
function escapeRe(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

const PKG_RE_SOURCE = escapeRe(PACKAGE_NAME)

/** The package, or one of its subpaths, written as a string: an import, a require, a component path. */
const SPECIFIER_RE = new RegExp(`['"\`]${PKG_RE_SOURCE}(?:[/#][^'"\`]*)?['"\`]`)

/**
 * Extract imported names from a file that come from this package.
 * Returns the list of identifiers (after "as" renaming if any).
 * e.g. `import { seoPlugin as myPlugin, seoFields } from '...'` → ['myPlugin', 'seoFields']
 */
export function extractImportedNames(content) {
  const names = []
  const re = new RegExp(
    `^[ \\t]*import\\s+(?:type\\s+)?([\\w$\\s,{}*]+?)\\s+from\\s+['"]${PKG_RE_SOURCE}(?:\\/[^'"]*)?['"]`,
    'gm',
  )
  let match
  while ((match = re.exec(content)) !== null) {
    for (const spec of match[1].replace(/[{}]/g, ',').split(',')) {
      const trimmed = spec.trim().replace(/^type\s+/, '')
      if (!trimmed) continue
      // Handle `foo as bar` and `* as bar` → use bar (local name)
      const asParts = trimmed.split(/\s+as\s+/)
      names.push(asParts.length > 1 ? asParts[1].trim() : trimmed)
    }
  }
  return names
}

/**
 * The lines of a file that depend on this package: those naming it, and those
 * using something imported from it. `imports` marks the former — removing the
 * package while one remains would break the build.
 */
export function findReferences(content) {
  const names = extractImportedNames(content)
  const usage = names.length
    ? new RegExp(`(?<![\\w$])(?:${names.map(escapeRe).join('|')})(?![\\w$])`)
    : null

  return content.split('\n').flatMap((text, index) => {
    const imports = SPECIFIER_RE.test(text)
    if (!imports && !usage?.test(text)) return []
    return [{ line: index + 1, text: text.trim(), imports }]
  })
}

/** Build output and static assets, skipped at the project root only. */
const ROOT_SKIPPED = new Set(['build', 'coverage', 'dist', 'out', 'public'])

/**
 * Recursively find the JavaScript and TypeScript sources of a project. The
 * generated `importMap.js` is left out: the last step rewrites it.
 */
function findSourceFiles(dir, isRoot = true) {
  const results = []
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      // Skip node_modules and hidden directories
      if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue
      if (isRoot && ROOT_SKIPPED.has(entry.name)) continue
      results.push(...findSourceFiles(fullPath, false))
    } else if (entry.isFile() && /\.[cm]?[jt]sx?$/.test(entry.name) && entry.name !== 'importMap.js') {
      results.push(fullPath)
    }
  }
  return results
}

// ── Helpers ───────────────────────────────────────────────

/**
 * Detect which package manager is being used in the project
 */
function detectPackageManager(projectDir) {
  if (fs.existsSync(path.join(projectDir, 'pnpm-lock.yaml'))) return 'pnpm'
  if (fs.existsSync(path.join(projectDir, 'yarn.lock'))) return 'yarn'
  if (fs.existsSync(path.join(projectDir, 'bun.lockb')) || fs.existsSync(path.join(projectDir, 'bun.lock'))) return 'bun'
  return 'npm'
}

/**
 * Run a shell command and print its output. Returns false on failure instead of
 * throwing, so the caller can report it — the failure must never be silent:
 * announcing "Uninstall complete" over a package that is still installed is
 * worse than no script at all.
 */
function run(cmd, cwd) {
  console.log(`  \x1b[90m$ ${cmd}\x1b[0m`)
  try {
    execSync(cmd, { cwd, stdio: 'inherit' })
    return true
  } catch (err) {
    console.log(`  \x1b[31m✗\x1b[0m  Command failed: ${err?.message ?? err}`)
    return false
  }
}

// ── Main ──────────────────────────────────────────────────

/**
 * What an uninstall LEAVES BEHIND, as plain printable lines.
 *
 * Exported and pure on purpose: this text is the only place a user is told that a
 * live Google OAuth refresh token survives the uninstall, and that the `meta` group
 * may be editorial content owned by another plugin. Both are easy to get wrong in a
 * hurry, so the wording is under test (scripts/__tests__/uninstall.test.mjs).
 *
 * The script itself never touches the database — everything below is manual.
 */
export function leftoverNotice() {
  return [
    'Left behind \u2014 this script never touches your database.',
    '',
    '1. Plugin tables you may drop (nothing outside the plugin reads them):',
    '     - seo-gsc-auth      \u2190 DROP THIS ONE FIRST. It stores an ENCRYPTED GOOGLE OAUTH',
    '                           REFRESH TOKEN plus the connected account email. Removing the',
    '                           package does not revoke it. Revoke the grant as well at',
    '                           https://myaccount.google.com/permissions',
    '     - seo-settings',
    '     - seo-redirects     \u2190 your 301/302 rules stop being served once it is gone',
    '     - seo-score-history',
    '     - seo-performance',
    '     - seo-logs          \u2190 holds visitor referrer and user-agent strings (no IP addresses)',
    '     - seo-rank-history',
    '',
    '2. Fields the plugin injected into YOUR collections \u2014 do NOT drop them blindly.',
    '   They are columns in your own tables:',
    '     - isCornerstone, focusKeyword, focusKeywords (its own array table): plugin data,',
    '       safe to drop once you no longer want it.',
    '     - the meta group (meta.title, meta.description, meta.image): EDITORIAL CONTENT.',
    '       Dropping it deletes the meta titles and descriptions your editors wrote, and it',
    '       may not even be ours \u2014 when @payloadcms/plugin-seo (or your own meta group) is',
    '       present the plugin detects it and never creates one. Keep it unless you are sure.',
    '',
    '   Removing any of those fields is a schema change: run `payload migrate:create`,',
    '   then `payload migrate` in production. Never `push`.',
  ]
}

function printLeftovers() {
  for (const line of leftoverNotice()) {
    console.log(line === '' ? '' : `  ${line}`)
  }
  console.log('')
}

function main(args) {
  // Determine project root
  const projectDir = process.env.INIT_CWD || process.cwd()
  const pm = detectPackageManager(projectDir)
  const write = args.includes('--write') && !args.includes('--dry-run')

  const removeCmd = `${pm === 'npm' ? 'npm uninstall' : `${pm} remove`} ${PACKAGE_NAME}`
  const importmapCmd = `${pm} run generate:importmap`

  console.log('')
  console.log(`  \x1b[36m${PACKAGE_NAME}\x1b[0m — Uninstall${write ? '' : ' (dry run)'}`)
  console.log('  ─────────────────────────────────────────────')
  console.log(`  Project: \x1b[33m${projectDir}\x1b[0m`)
  console.log(`  Package manager: \x1b[33m${pm}\x1b[0m`)
  console.log('')

  let blocked = false
  const references = findSourceFiles(projectDir).flatMap((filePath) => {
    const found = findReferences(fs.readFileSync(filePath, 'utf-8'))
    blocked ||= found.some((reference) => reference.imports)
    const file = path.relative(projectDir, filePath)
    return found.map((reference) => `${file}:${reference.line}  ${reference.text}`)
  })

  if (references.length === 0) {
    console.log('  \x1b[32m✓\x1b[0m  No references found in your code.')
  } else {
    console.log('  References to remove by hand (this script does not edit your code):')
    for (const reference of references) console.log(`    ${reference}`)
  }
  console.log('')

  if (!write) {
    console.log('  With --write, once your code no longer imports the package, this runs:')
    console.log(`    ${removeCmd}`)
    console.log(`    ${importmapCmd}`)
    console.log('')
    console.log('  \x1b[33mDry run. Nothing was changed.\x1b[0m')
    console.log('')
    printLeftovers()
    return 0
  }

  if (blocked) {
    console.log('  \x1b[31m✗ Package kept: your code still imports it. Nothing was changed.\x1b[0m')
    console.log('')
    return 1
  }

  const failures = [removeCmd, importmapCmd].filter((cmd) => !run(cmd, projectDir))
  console.log('')

  if (failures.length > 0) {
    console.log('  \x1b[31m✗ Uninstall incomplete.\x1b[0m')
    console.log('  The following command(s) failed — finish them by hand:')
    for (const cmd of failures) console.log(`  \x1b[90m  - ${cmd}\x1b[0m`)
    console.log('')
    return 1
  }

  console.log('  \x1b[32m✓ Uninstall complete!\x1b[0m')
  console.log('')
  printLeftovers()
  return 0
}

/**
 * Only run when invoked as the CLI, so the pure helpers above stay importable
 * from tests. `realpathSync` is required because package managers expose the
 * bin through a symlink in node_modules/.bin.
 */
function isDirectRun() {
  if (!process.argv[1]) return false
  try {
    return fs.realpathSync(process.argv[1]) === SELF_PATH
  } catch {
    return false
  }
}

if (isDirectRun()) {
  process.exitCode = main(process.argv.slice(2))
}
