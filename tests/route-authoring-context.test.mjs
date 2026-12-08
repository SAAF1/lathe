import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { routeAuthoringContext } from '../scripts/flow/route-authoring-context.mjs'

test('authoring context follows the filtered route to the screen and a nearby usage', async t => {
  const root = await mkdtemp(join(tmpdir(), 'inspector-screen-source-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  async function save(name, content) {
    const file = join(root, name)
    await mkdir(dirname(file), { recursive: true })
    await writeFile(file, content)
  }
  const routeFile = 'src/routes/users.tsx'
  const screen = 'src/features/users/index.tsx'
  const example = 'src/features/users/actions.tsx'
  const routeSource = `import { createFileRoute } from '@tanstack/react-router'
import { Users } from '@/features/users'
export const Route = createFileRoute('/_shell/users/')({ component: Users })
`
  const routeType = `'/_shell/users/': { fullPath: '/users/'; preLoaderRoute: typeof UsersRoute }`
  const manifest = entries => `import { Route as UsersRoute } from './routes/users'
declare module '@tanstack/react-router' { interface FileRoutesByPath { ${entries} } }
`
  await Promise.all([
    save('tsconfig.json', '{ /* application paths */ "compilerOptions": { "paths": { "@/*": ["./src/*"] } } }'),
    save('src/routeTree.gen.ts', manifest(routeType)),
    save(routeFile, routeSource),
    save(screen, "import { Actions } from './actions'\nexport function Users() { return <Actions /> }"),
    save(example, "import { Button } from '@/ui/button'\nexport function Actions() { return <Button>Invite</Button> }"),
  ])
  const info = await routeAuthoringContext(root, '/users?status=invited')
  assert.equal(info.routeFile, routeFile)
  assert.deepEqual(info.screen, { file: screen, component: 'Users' })
  assert.deepEqual(info.nearby, [{ file: example, uses: [{ name: 'Button', from: '@/ui/button', line: 2 }] }])
  assert.equal(await routeAuthoringContext(root, '/unknown'), undefined)
  await save(routeFile, routeSource.replace('/_shell/users/', '/_shell/other/'))
  assert.equal(await routeAuthoringContext(root, '/users'), undefined)
  await save(routeFile, routeSource)
  await save('src/routeTree.gen.ts', manifest(routeType + '; ' + routeType.replace('_shell/', '_other/')))
  assert.equal(await routeAuthoringContext(root, '/users'), undefined)
})
