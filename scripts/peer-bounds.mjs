#!/usr/bin/env node
/**
 * Prove the peer ranges of package.json at their bounds. Maintainer and CI tool, not shipped.
 *
 *   node scripts/peer-bounds.mjs          resolve a consumer project at the lowest version of every
 *                                         `||` alternative and at the newest versions; npm exits
 *                                         non-zero on a peer conflict
 *   node scripts/peer-bounds.mjs --floor  point the devDependencies of THIS checkout at the lowest
 *                                         versions, so that CI can build and test against them
 *
 * Every version comes from package.json or the registry: nothing to keep in step by hand.
 */
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const manifestPath = fileURLToPath(new URL('../package.json', import.meta.url))
const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
const peers = manifest.peerDependencies

/** Lowest version of each `||` alternative of a range such as `^19.0.1 || >=19.2.1 <20`. */
export function lowestVersions(range) {
  return range.split('||').map((alternative) => {
    const version = /\d+\.\d+\.\d+/.exec(alternative)?.[0]
    if (!version) throw new Error(`No lowest version in "${alternative.trim()}"`)
    return version
  })
}

/** Packages released in lockstep with Payload, and the one React renders with. */
const follows = (name) => (name.startsWith('@payloadcms/') ? 'payload' : name === 'react-dom' ? 'react' : name)

function floorOf(name, alternative = 0) {
  const lows = lowestVersions(peers[follows(name)])
  return lows[Math.min(alternative, lows.length - 1)]
}

function newestOf(name) {
  const range = peers[follows(name)]
  const found = JSON.parse(execFileSync('npm', ['view', `${name}@${range}`, 'version', '--json'], { encoding: 'utf8' }))
  const versions = [found].flat().filter((v) => !v.includes('-'))
  return versions.sort((a, b) => a.localeCompare(b, undefined, { numeric: true })).at(-1)
}

const CONSUMER = ['payload', '@payloadcms/next', '@payloadcms/ui', 'next', 'react', 'react-dom']

function resolve(label, dependencies) {
  const dir = mkdtempSync(join(tmpdir(), 'peer-bounds-'))
  try {
    // The package under test is described by its own manifest: peers and engines, no build needed.
    writeFileSync(
      join(dir, 'package.json'),
      JSON.stringify({ name: 'consumer', private: true, dependencies: { ...dependencies, [manifest.name]: 'file:./plugin' } }),
    )
    mkdirSync(join(dir, 'plugin'))
    writeFileSync(
      join(dir, 'plugin', 'package.json'),
      JSON.stringify({
        name: manifest.name,
        version: manifest.version,
        peerDependencies: peers,
        peerDependenciesMeta: manifest.peerDependenciesMeta,
      }),
    )
    execFileSync('npm', ['install', '--package-lock-only', '--ignore-scripts', '--no-audit', '--no-fund'], {
      cwd: dir,
      stdio: 'pipe',
    })
    console.log(`ok    ${label}`)
    return true
  } catch (error) {
    const output = String(error.stderr || error.message)
    console.error(`FAIL  ${label}\n${output.split('\n').slice(0, 20).join('\n')}`)
    return false
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

function checkBounds() {
  const alternatives = Math.max(...CONSUMER.map((name) => lowestVersions(peers[follows(name)]).length))
  const results = []
  for (let i = 0; i < alternatives; i += 1) {
    const set = Object.fromEntries(CONSUMER.map((name) => [name, floorOf(name, i)]))
    results.push(resolve(`lowest: payload ${set.payload}, next ${set.next}, react ${set.react}`, set))
  }
  const newest = Object.fromEntries(CONSUMER.map((name) => [name, newestOf(name)]))
  results.push(resolve(`newest: payload ${newest.payload}, next ${newest.next}, react ${newest.react}`, newest))
  return results.every(Boolean)
}

function useFloor() {
  const dev = manifest.devDependencies
  for (const name of Object.keys(dev)) {
    if (follows(name) in peers) dev[name] = floorOf(name)
  }
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`)
  console.log(`devDependencies set to the floor: payload ${floorOf('payload')}, next ${floorOf('next')}, react ${floorOf('react')}`)
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (process.argv.includes('--floor')) useFloor()
  else if (!checkBounds()) process.exit(1)
}
