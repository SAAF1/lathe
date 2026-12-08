// Confirmed decisions belong to a helper binding. Discovery only supplies candidates.
import { createHash, randomUUID } from 'node:crypto'
import { link, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { resolveTokens, scanTokens } from './scripts/flow/token-inventory.mjs'
import { discoverComponentCatalog } from './component-catalog.mjs'
import { extractCssTokens, parseCssBlocks } from './css-tokens.mjs'
import { cssVariables, variableValues } from './scripts/flow/token-css.mjs'

const categories = [
  ['colors', 'colorCatalog', 'color'], ['spacing', 'spacingCatalog', 'spacing'],
  ['text-styles', 'textStyleCatalog', 'typography'],
]

async function persist(path, list, initialize) {
  const temp = path + '.' + randomUUID() + '.tmp'
  await writeFile(temp, JSON.stringify(list, null, 2) + '\n', { flag: 'wx', mode: 0o600 })
  try {
    // A concurrent migration must never replace a confirmed update.
    if (initialize) await link(temp, path).catch(error => { if (error.code !== 'EEXIST') throw error })
    else await rename(temp, path)
  } finally {
    await unlink(temp).catch(error => { if (error.code !== 'ENOENT') throw error })
  }
}

function registeredCandidates(inventory, registrations) {
  const seeds = []
  for (const [, key, category] of categories) {
    const registration = registrations[key]
    if (!registration) continue
    const declared = extractCssTokens(registration.css)
    const variables = cssVariables({ files: [registration.source], source: file => file,
      sheet: () => ({ blocks: parseCssBlocks(registration.css) }) })
    const aliases = category === 'color' ? declared.colorAliases : declared.spacingAliases
    for (const name of registration.names) {
      let row = inventory.tokens.find(t => t.system === 'css' && t.file === registration.source &&
        t.category === category && t.name === name)
      if (!row) {
        // Legacy registration accepts any declared CSS name, including plain CSS outside a framework graph.
        const id = ['registered', registration.source, category, name].join(':')
        const modes = variables.get(name)
        const declaration = modes?.get('light') ?? modes?.values().next().value
        const marker = declaration?.inline ? /^var\(\s*(--[\w-]+)\s*\)$/.exec(declaration.value)?.[1] : name
        row = { id, name, category, kind: category === 'typography' ? 'recipe' : category,
          file: registration.source, system: 'css', values: variableValues(variables, name),
          proof: marker ? { var: marker, ...(aliases?.[name] && { alias: aliases[name] }) } : null }
        inventory.tokens.push(row)
      }
      seeds.push({ id: row.id, verdict: 'use', registered: true })
    }
  }
  return seeds
}

export async function bindingRegistrations(binding, readCatalog) {
  return Object.fromEntries(await Promise.all(categories.map(async ([kind, key]) => [key, await readCatalog(binding, kind)])))
}

function resolved(inventory, seeds, saved) {
  if (typeof saved?.confirmed !== 'boolean' || !Array.isArray(saved.tokens)) throw Error('Invalid token Allowed List')
  // A legacy registration command replaces its previous name list. Explicit verdicts win over inherited ones.
  const current = new Set(seeds.map(row => row.id))
  const previous = new Set(saved.registeredIds ?? current)
  const decisions = new Map(seeds.filter(row => !previous.has(row.id)).map(row => [row.id, row]))
  for (const row of saved.tokens) if (!row.registered || current.has(row.id)) decisions.set(row.id, row)
  const list = { confirmed: saved.confirmed, tokens: [...decisions.values()] }
  const policy = resolveTokens(inventory, list)
  const revision = createHash('sha256').update(JSON.stringify([list.confirmed, policy])).digest('hex')
  return { list, policy: { ...policy, revision } }
}

export async function readTokenPolicy(stateDir, binding, registrations, patch) {
  const inventory = scanTokens(binding.source, { readRoot: binding.repoRoot ?? binding.source })
  const seeds = registeredCandidates(inventory, registrations)
  const registeredIds = seeds.map(row => row.id)
  const path = join(stateDir, binding.id + '-tokens.json')
  const load = () => readFile(path, 'utf8').then(JSON.parse)
  const saved = await load().catch(async error => {
    if (error.code !== 'ENOENT') throw error
    await persist(path, { confirmed: true, tokens: seeds, registeredIds }, true)
    return load()
  })
  const { list, policy } = resolved(inventory, seeds, saved)
  if (patch === undefined) return policy
  // Updates run in the helper's serialized mutation queue. Reject clients editing an older inventory.
  if (patch?.expectedRevision !== policy.revision) throw Error('Token policy changed. Read it again before updating verdicts.')
  if (!Array.isArray(patch.tokens) || !patch.tokens.length) throw Error('Expected token verdicts')
  const known = new Map(inventory.tokens.map(row => [row.id, row]))
  const decisions = new Map((list.confirmed ? list.tokens : []).map(row => [row.id, row]))
  const changed = new Set()
  for (const row of patch.tokens) {
    const token = known.get(row?.id)
    if (!token || changed.has(row.id) || !['use', 'phase-out', 'ignore', 'decide-later'].includes(row.verdict)) {
      throw Error('Expected one verdict per known token ID')
    }
    const { id, verdict, replaceWith } = row
    if (replaceWith !== undefined && (verdict !== 'phase-out' || replaceWith === id || known.get(replaceWith)?.category !== token.category)) {
      throw Error('Expected a different replacement token of the same category')
    }
    changed.add(id)
    decisions.set(id, { id, verdict, ...(replaceWith !== undefined && { replaceWith }) })
  }
  const updated = { confirmed: true, tokens: [...decisions.values()], registeredIds }
  await persist(path, updated, false)
  return resolved(inventory, seeds, updated).policy
}

export function auditTokenCatalog(catalog, policy) {
  const approved = policy.tokens.filter(token => token.verdict === 'use')
  for (const [, key, category] of categories) {
    const tokens = approved.filter(token => token.category === category)
    catalog[key] = { source: catalog[key]?.source ?? null, configured: tokens.length > 0, tokens,
      names: tokens.filter(t => category === 'typography' ? t.kind === 'recipe' && t.system === 'css' :
        t.proof?.var).map(t => t.name) }
  }
  const typography = catalog.textStyleCatalog.tokens
  catalog.typographyScale = {
    families: typography.filter(t => t.kind === 'family' && t.proof?.var).map(t => t.proof.var),
    sizes: typography.filter(t => t.kind === 'size' && t.proof?.var).map(t => ({ name: t.proof.var })),
  }
  catalog.tokenPolicyRevision = policy.revision
  return catalog
}

// Unpaired captures and standalone canvases can only use their own verified registrations.
export async function standaloneAuditCatalog(root, registrations = {}) {
  const inventory = { tokens: [] }
  const seeds = registeredCandidates(inventory, registrations)
  const { policy } = resolved(inventory, seeds, { confirmed: true, tokens: seeds })
  return auditTokenCatalog({ ...registrations, componentCatalog: root && await discoverComponentCatalog(root) }, policy)
}

export async function copyTokenPolicy(stateDir, original, proposal) {
  const path = binding => join(stateDir, binding.id + '-tokens.json')
  const saved = await readFile(path(original), 'utf8').catch(error => { if (error.code !== 'ENOENT') throw error })
  if (saved) await persist(path(proposal), JSON.parse(saved), true)
}
