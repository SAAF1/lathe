// Live previews for Design System Sheet components: matching Storybook stories when a
// Storybook URL is configured, otherwise the project's own Vite specimen page in --source mode.
import { storyCategory } from './design-system-layout.mjs'
import { specimenUrl } from './component-specimen.mjs'
import { fetchStorybookStories, matchStorybookPreviews } from './storybook-previews.mjs'

const localFile = /\.[cm]?[jt]sx?$/
const storiesPerCard = 12

export function createComponentPreviews({ storybookUrl = null, specimenSpec = () => null, cacheMs = 30000 } = {}) {
  let cached = null
  function stories() {
    if (!storybookUrl) return Promise.resolve(null)
    if (!cached || Date.now() - cached.at > cacheMs) cached = { at: Date.now(), read: fetchStorybookStories(storybookUrl) }
    return cached.read
  }

  return async function attachPreviews(sheet) {
    const storybook = await stories()
    const spec = specimenSpec()
    const specimens = new Set(spec?.groups.flatMap(group => group.components.map(comp => comp.source + '\0' + comp.name)))
    const components = sheet.sections.flatMap(section => section.items).filter(item => item.type === 'component')
    const familyOf = new Map((sheet.families ?? []).flatMap(f => f.memberIds.map(id => [id, f.id])))
    const matches = storybook?.stories.length
      ? matchStorybookPreviews(components.map(({ id, name, source, definitionSource, definitionName, importPaths }) => ({
        id, name, source, definitionName, importPaths, familyId: familyOf.get(id), file: definitionSource ?? (localFile.test(source) ? source : undefined),
      })), storybook.stories)
      : new Map()
    for (const item of components) {
      const found = matches.get(item.id)
      if (found) {
        item.preview = { source: 'storybook', frames: found.slice(0, storiesPerCard).map(story => ({ label: story.variantName, url: story.iframeUrl })) }
      } else if (specimens.has(item.source + '\0' + item.name)) {
        item.preview = { source: 'vite', frames: [{ label: item.name + ' variants', url: specimenUrl(item.source, item.name) }],
          family: { label: 'parts', url: specimenUrl(item.source, item.name, { parts: true }) } }
      }
    }
    for (const family of sheet.families ?? []) {
      const category = storyCategory(family.memberIds.flatMap(id => matches.get(id) ?? []))
      if (category) family.category = category
    }
    sheet.previewSources = {
      storybook: storybook ? { origin: storybook.origin, stories: storybook.stories.length, error: storybook.error ?? null } : null,
      vite: Boolean(spec?.groups.length),
    }
    return sheet
  }
}
