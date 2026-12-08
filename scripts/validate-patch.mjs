/**
 * Validates cordis.patch.yml without installing anything: parses the Loader
 * dialect (plain YAML here), then normalizes its config through the plugin's own
 * config module so a typo fails loudly.
 *
 * Dev-only: needs a `yaml` module resolvable (e.g. set NODE_PATH to the DSH
 * install's node_modules). Run: node scripts/validate-patch.mjs
 */
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { normalizeConfig } from '../lib/config.js'

const require = createRequire(import.meta.url)
let yaml
try {
  yaml = require('yaml')
} catch {
  console.error('validate-patch: a "yaml" module is required (set NODE_PATH to a directory that contains it)')
  process.exit(2)
}

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const text = await readFile(path.join(root, 'cordis.patch.yml'), 'utf8')
const document = yaml.parse(text)
const rows = document?.find?.(entry => entry?.insert)?.insert ?? []
if (rows.length !== 1) throw new Error(`expected exactly one inserted row, found ${rows.length}`)
const row = rows[0]
if (row.id !== 'turn-limit-relay') throw new Error(`unexpected row id: ${String(row.id)}`)
if (row.name !== './index.js') throw new Error(`unexpected module path: ${String(row.name)}`)

const warnings = []
const config = normalizeConfig(row.config, { warn: message => warnings.push(message) })
if (warnings.length > 0) throw new Error(`config warnings:\n${warnings.join('\n')}`)

const checks = [
  ['threshold', config.threshold, 70],
  ['cooldownMs', config.cooldownMs, 600000],
  ['maxChainDepth', config.maxChainDepth, 3],
  ['reuseExistingSummary', config.reuseExistingSummary, true],
]
for (const [key, actual, expected] of checks) {
  if (actual !== expected) throw new Error(`${key}: expected ${String(expected)}, got ${String(actual)}`)
}
for (const source of config.excludeTitles) new RegExp(source, 'u')

console.log(JSON.stringify({
  ok: true,
  row: { id: row.id, name: row.name },
  stateDir: config.stateDir,
  threshold: config.threshold,
  cooldownMs: config.cooldownMs,
  maxChainDepth: config.maxChainDepth,
  excludeTitles: config.excludeTitles,
  excludeOrigins: config.excludeOrigins,
  allowedModels: config.allowedModels,
  countSources: config.countSources,
}, null, 2))
