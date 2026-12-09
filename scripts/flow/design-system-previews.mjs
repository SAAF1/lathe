// Live previews for Design System Sheet components, in tier order: matching Storybook stories when a
// Storybook URL is configured, then the app's component sheet (componentsUrl or the generated kitchen
// sink), then the project's own Vite specimen page in --source mode, then a 2x in-app photo.
import { readPhotoIndex } from './component-photo-files.mjs'
import { storyCategory } from './design-system-layout.mjs'
import { specimenUrl } from './component-specimen.mjs'
import { attachIconGlyphs } from './icon-glyphs.mjs'
import { fetchStorybookStories, matchStorybookPreviews } from './storybook-previews.mjs'

const localFile = /\.[cm]?[jt]sx?$/
const storiesPerCard = 12

// componentSheet() resolves to { url, components: [{ name, source }] } or null. Only components listed on a
// generated sheet get a card frame; any other components page is offered as one sheet-level link.
export function createComponentPreviews({ appRoot = null, storybookUrl = null, componentSheet = async () => null, specimenSpec = () => null, cacheMs = 30000 } = {}) {
  let cached = null
  const iconCache = new Map()
  function stories() {
    if (!storybookUrl) return Promise.resolve(null)
    if (!cached || Date.now() - cached.at > cacheMs) {
      const urls = [].concat(storybookUrl)
      const read = Promise.all(urls.map(url => fetchStorybookStories(url))).then(sources => ({
        origin: sources.map(source => source.origin).join(', '),
        stories: sources.flatMap(source => source.stories),
        error: sources.map(source => source.error).filter(Boolean).join(', ') || null,
      }))
      cached = { at: Date.now(), read }
    }
    return cached.read
  }

  return async function attachPreviews(sheet, canvasDir) {
    const [storybook, photos, page] = await Promise.all([stories(), readPhotoIndex(canvasDir), componentSheet().catch(() => null)])
    const onSheet = new Map(page?.components.map(comp => [comp.source + '\0' + comp.name, comp.name]))
    const spec = specimenSpec()
    const specimens = new Set(spec?.groups.flatMap(group => group.components.map(comp => comp.source + '\0' + comp.name)))
    const components = sheet.sections.flatMap(section => section.items).filter(item => item.type === 'component')
    await attachIconGlyphs(components, appRoot, iconCache)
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
      } else if (onSheet.has(item.source + '\0' + item.name) || onSheet.has(item.definitionSource + '\0' + (item.definitionName ?? item.name))) {
        const name = onSheet.get(item.source + '\0' + item.name) ?? onSheet.get(item.definitionSource + '\0' + (item.definitionName ?? item.name))
        item.preview = { source: 'components', frames: [{ label: item.name + ' sheet', url: page.url + '#lathe-component=' + encodeURIComponent(name) }] }
      } else if (specimens.has(item.source + '\0' + item.name)) {
        item.preview = { source: 'vite', frames: [{ label: item.name + ' variants', url: specimenUrl(item.source, item.name) }],
          family: { label: 'parts', url: specimenUrl(item.source, item.name, { parts: true }) } }
      } else {
        const photo = photos.get(JSON.stringify([item.definitionSource ?? item.source, item.definitionName ?? item.name]))
        if (photo) item.preview = photo
        else delete item.preview
      }
    }
    for (const family of sheet.families ?? []) {
      const category = storyCategory(family.memberIds.flatMap(id => matches.get(id) ?? []))
      if (category) family.category = category
    }
    sheet.previewSources = {
      storybook: storybook ? { origin: storybook.origin, stories: storybook.stories.length, error: storybook.error ?? null } : null,
      vite: Boolean(spec?.groups.length),
      ...(page && { components: { url: page.url, components: page.components.length } }),
    }
    return sheet
  }
}
