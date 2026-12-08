import { readFileSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { parse, parseExpression } from '@babel/parser'
import { createComponentTypeResolver } from '../../component-catalog.mjs'
import { lookupComponents } from './component-lookup.mjs'

const manifest = 'src/routeTree.gen.ts'
const pathKey = path => path.replace(/\/$/, '') || '/'
const name = node => node?.name ?? node?.value
const member = (nodes, key) => nodes?.find(node => !node.computed && name(node.key) === key)
const ast = (root, file) => parse(readFileSync(join(root, file), 'utf8'), {
  sourceType: 'module', plugins: ['jsx', 'typescript', 'decorators-legacy'],
}).program.body

function imports(body) {
  return new Map(body.filter(node => node.type === 'ImportDeclaration' && node.importKind !== 'type')
    .flatMap(node => node.specifiers.filter(spec => spec.importKind !== 'type')
      .map(spec => [spec.local.name, node.source.value])))
}

// Read simple, local root tsconfig paths without evaluating project tooling.
// Any other alias convention can still leave a useful route file as evidence.
function localImports(root) {
  const resolveModule = createComponentTypeResolver(root)
  let config
  try { config = parseExpression(readFileSync(join(root, 'tsconfig.json'), 'utf8')) }
  catch { /* Relative imports can still be resolved. */ }
  const options = member(config?.properties, 'compilerOptions')?.value?.properties
  const base = member(options, 'baseUrl')?.value?.value
  const paths = member(options, 'paths')?.value?.properties ?? []
  return (file, specifier) => {
    if (!specifier) return
    if (specifier.startsWith('.')) return resolveModule(file, specifier)?.module?.file

    const matches = paths.filter(path => {
      const alias = name(path.key)
      return typeof alias === 'string' && (alias === specifier ||
        (alias.endsWith('/*') && specifier.startsWith(alias.slice(0, -1))))
    })
    if (matches.length !== 1) return
    const alias = name(matches[0].key)
    const targets = matches[0].value?.elements ?? []
    if (targets.length !== 1 || targets[0]?.type !== 'StringLiteral') return
    const tail = alias.endsWith('/*') ? specifier.slice(alias.length - 1) : ''
    const target = relative(root, resolve(root, typeof base === 'string' ? base : '.', targets[0].value.replace('*', tail)))
    if (!target || target === '..' || target.startsWith('..' + sep) || isAbsolute(target)) return
    return resolveModule(file, './' + relative(dirname(file), target))?.module?.file
  }
}

// Generated TanStack types connect a public URL to a route declaration. Keep
// this advisory and decline ambiguous routes rather than guessing an owner.
export async function routeAuthoringContext(root, page) {
  try {
    const index = ast(root, manifest)
    const declaration = index.find(node => node.type === 'TSModuleDeclaration' && name(node.id) === '@tanstack/react-router')
    const routes = declaration?.body?.body?.find(node => node.type === 'TSInterfaceDeclaration' && node.id.name === 'FileRoutesByPath')
    const pathname = pathKey(new URL(page, 'http://127.0.0.1').pathname)
    const matches = (routes?.body?.body ?? []).filter(route => {
      const fullPath = member(route.typeAnnotation?.typeAnnotation?.members, 'fullPath')?.typeAnnotation?.typeAnnotation?.literal?.value
      return typeof fullPath === 'string' && pathKey(fullPath) === pathname
    })
    if (matches.length !== 1) return

    const record = matches[0]
    const loader = member(record.typeAnnotation.typeAnnotation.members, 'preLoaderRoute')?.typeAnnotation?.typeAnnotation?.exprName?.name
    const resolveLocal = localImports(root)
    const routeFile = resolveLocal(manifest, imports(index).get(loader))
    if (!routeFile) return
    const route = ast(root, routeFile)
    const routeImports = imports(route)
    const declarations = route.filter(node => node.type === 'ExportNamedDeclaration')
      .flatMap(node => node.declaration?.declarations ?? [])
    const call = declarations.find(node => node.id?.name === 'Route')?.init
    const factory = call?.callee
    if (factory?.arguments?.[0]?.value !== name(record.key) ||
        routeImports.get(factory?.callee?.name) !== '@tanstack/react-router') return
    const component = member(call.arguments?.[0]?.properties, 'component')?.value?.name
    const componentFile = resolveLocal(routeFile, routeImports.get(component))
    const evidence = { router: 'TanStack Router', routeFile }
    if (!componentFile) return evidence

    const composition = await lookupComponents(root, '--used-in', componentFile)
    const neighbors = await Promise.all(composition.importedComponentsUsed.filter(use => use.from.startsWith('./')).slice(0, 5)
      .map(use => {
        const file = resolveLocal(componentFile, use.from)
        return file && lookupComponents(root, '--used-in', file)
      }))
    return {
      ...evidence,
      screen: { file: composition.source, component },
      nearby: neighbors.filter(example => example?.importedComponentsUsed.length).slice(0, 2)
        .map(example => ({ file: example.source, uses: example.importedComponentsUsed.slice(0, 3) })),
    }
  } catch {
    // Optional evidence cannot block creating a draft.
    return undefined
  }
}
