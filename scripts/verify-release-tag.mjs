#!/usr/bin/env node
/**
 * Last check before `npm publish`, which cannot be undone. CI tool, not shipped.
 *
 *   node scripts/verify-release-tag.mjs <tag> <main-ref>
 *
 * Fails unless the tag is `v<version of package.json>` and HEAD belongs to the main branch.
 * Run from the repository root, on a clone with history.
 */
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'

const [tag, main] = process.argv.slice(2)

function refuse(reason) {
  console.error(`Not publishing: ${reason}`)
  process.exit(1)
}

if (!tag || !main) refuse('usage: verify-release-tag.mjs <tag> <main-ref>')

const { version } = JSON.parse(readFileSync('package.json', 'utf8'))
if (tag !== `v${version}`) refuse(`tag ${tag} does not match version ${version} of package.json.`)

// Exit 1 means "not an ancestor"; anything else is git failing, which must stop the release too.
if (spawnSync('git', ['merge-base', '--is-ancestor', 'HEAD', main], { stdio: 'inherit' }).status !== 0) {
  refuse(`the tagged commit is not on ${main}.`)
}
console.log(`Release ${tag} matches package.json and belongs to ${main}.`)
