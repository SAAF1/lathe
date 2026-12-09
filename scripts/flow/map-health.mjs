// A capture that mostly met a sign-in page did not map the app. Say so plainly
// instead of letting a one-screen map pass as a finished capture.
const advice = 'configure fake data and sign-in to map behind the login wall'

export function loginWallWarning({ visited, authLandings, duplicateRoutes }) {
  if (!visited) return null
  const landings = new Map()
  for (const path of authLandings.values()) landings.set(path, (landings.get(path) ?? 0) + 1)
  const [authPath, authCount] = [...landings].sort((a, b) => b[1] - a[1])[0] ?? []
  if (visited >= 3 && authCount && authCount / visited >= 0.5)
    return `Most routes (${authCount} of ${visited}) landed on ${authPath} — ${advice}`
  // A sign-in form shown in place at every URL collapses into one repeated screen.
  const groups = new Map()
  for (const owner of duplicateRoutes.values()) groups.set(owner.route, (groups.get(owner.route) ?? 1) + 1)
  const [screen, size] = [...groups].sort((a, b) => b[1] - a[1])[0] ?? []
  if (visited >= 3 && size / visited >= 0.8)
    return `Most routes (${Math.min(size, visited)} of ${visited}) showed the same screen as ${screen}, which is often a sign-in page — ${advice}`
  return null
}
