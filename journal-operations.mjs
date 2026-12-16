import { constants } from 'node:fs'
import { access } from 'node:fs/promises'
import { declaresVariable, effectProperties, physicalBorderStyle, validRoute } from './journal-values.mjs'
import { pendingEdits, removePendingEdit, setPreviewVisibility } from './journal-edits.mjs'

export function journalSnapshot(message, journal, journalRoute, buttonSize) {
  if (!validRoute(message.route)) throw Error('Expected a route')
  const route = journalRoute(message.route)
  return { revision: journal.revision, route, scopedPreviewTargets: true, landmarkPreviewTargets: true, sectionPreviewTargets: true, templatePreviews: true,
    templateSourcePreviews: true, templatePaddingPreviews: true, groupedGapPreviews: true, projectWideRevert: true, previewVisibility: true,
    textStyleDefinitions: journal.textStyleDefinitions ?? [],
    ...(message.forComponentReset === true ? { componentEdits: journal.edits.filter(edit => edit.target.mount) } : {}),
    edits: journal.edits.filter(edit => edit.route === route || edit.template), pending: pendingEdits(journal.edits), buttonSizeKey: buttonSize?.key }
}

// Every write applyJournalOperation accepts. Anything else is refused before the revision check, so an
// unsupported request never reports a bogus "changed in another tab" conflict.
export const journalOperationTypes = new Set(['saveTextStyleDefinition', 'save', 'saveButtonSize', 'saveComponentProperty',
  'saveSharedPadding', 'savePairedPadding', 'saveCornerRadii', 'saveFlexLayout', 'saveGap', 'saveStroke', 'saveEffects', 'saveSelectionPaint',
  'saveTypography', 'saveGridTracks', 'saveTextStyle', 'setPreviewVisibility', 'removeEdit', 'undo', 'resetAll', 'reset'])

export function requireRevision(message, journal) {
  if (!Number.isSafeInteger(message.expectedRevision) || message.expectedRevision !== journal.revision) {
    const error = Error('Saved previews changed in another tab. Reload the page and try again.')
    error.code = 'STALE_JOURNAL'
    throw error
  }
}

export async function applyJournalOperation(message, journal, { validators, journalRoute, readCatalog, readButtonSize }) {
  const { groupedCornerEdits, groupedPaddingEdits, componentPropertyEdit, buttonSizeEdit, validateTextStyleDefinition, textStyleEdits, editFrom } = validators
  let removed = []
  let rebased
  let definition
  if (message.type === 'saveTextStyleDefinition') {
    definition = await validateTextStyleDefinition(message.definition, await readCatalog('text-styles'), journal)
    journal.textStyleDefinitions ??= []
    journal.textStyleDefinitions.push(definition)
  } else if (message.type === 'save') {
    const catalog = message.record?.spacingToken ? await readCatalog('spacing') :
      message.record?.colorToken || message.record?.pendingColor ? await readCatalog('colors') : null
    const edit = editFrom(message.record, catalog)
    if (effectProperties.includes(edit.property)) throw Error('Expected an Effects operation')
    if (physicalBorderStyle.test(edit.property)) throw Error('Expected a grouped Stroke operation')
    if (journal.edits.some(e => e.id === edit.id)) return { value: { revision: journal.revision } }
    if (edit.pendingColor) {
      const { name } = edit.pendingColor
      await access(catalog.file, constants.W_OK).catch(() => { throw Error('The color source is read-only.') })
      if (declaresVariable(catalog.css, name) ||
        journal.edits.some(entry => entry.pendingColor?.name === name)) {
        throw Error('That variable name is already in use.')
      }
    }
    journal.edits.push(edit)
  } else if (message.type === 'saveButtonSize' || message.type === 'saveComponentProperty') {
    const edit = message.type === 'saveButtonSize' ? buttonSizeEdit(message.record, await readButtonSize()) : componentPropertyEdit(message.record)
    if (journal.edits.some(entry => entry.id === edit.id)) return { value: { revision: journal.revision } }
    journal.edits.push(edit)
  } else if (message.type === 'saveSharedPadding' || message.type === 'savePairedPadding') {
    const catalog = Array.isArray(message.records) && message.records.some(record => record?.spacingToken) ? await readCatalog('spacing') : null
    journal.edits.push(...groupedPaddingEdits(message.records, catalog, journal, message.type === 'saveSharedPadding'))
  } else if (message.type === 'saveCornerRadii') {
    journal.edits.push(...groupedCornerEdits(message.records, journal))
  } else if (message.type === 'saveFlexLayout') {
    journal.edits.push(...flexLayoutEdits(message.records, journal, editFrom))
  } else if (message.type === 'saveGap') {
    journal.edits.push(...gapEdits(message.records, journal, editFrom))
  } else if (message.type === 'saveEffects') {
    journal.edits.push(...effectEdits(message.records, journal, editFrom))
  } else if (message.type === 'saveStroke') {
    journal.edits.push(...strokeEdits(message.records, journal, editFrom))
  } else if (message.type === 'saveTypography') {
    journal.edits.push(...typographyEdits(message.records, journal, editFrom))
  } else if (message.type === 'saveGridTracks') {
    journal.edits.push(...gridTrackEdits(message.records, journal, editFrom))
  } else if (message.type === 'saveSelectionPaint') {
    if (!Array.isArray(message.records) || message.records.length < 2) throw Error('Invalid selection color edit')
    const edits = message.records.map(record => editFrom(record, null))
    const first = edits[0]
    const ids = new Set(edits.map(edit => edit.id))
    if (ids.size !== edits.length || journal.edits.some(edit => ids.has(edit.id)) || edits.some(edit =>
      (edit.intent !== 'selected occurrence only' || edit.route !== first.route || edit.requested !== first.requested ||
        edit.frameState !== first.frameState || !/^(color|fill|stroke|background-color|outline-color|border-(top|right|bottom|left)-color)$/.test(edit.property)))) {
      throw Error('Invalid selection color edit')
    }
    for (const edit of edits) journal.edits.push({ ...edit, group: first.id })
  } else if (message.type === 'saveTextStyle') {
    const first = message.records?.[0]
    const catalog = first?.textStyleToken || first?.pendingTextStyle || first?.pendingTextStyleName ? await readCatalog('text-styles') : null
    journal.edits.push(...await textStyleEdits(message.records, catalog, journal))
  } else if (message.type === 'setPreviewVisibility') {
    const edits = setPreviewVisibility(journal.edits, message.id, message.hidden)
    if (edits === journal.edits) return { value: { revision: journal.revision, pending: pendingEdits(edits) } }
    journal.edits = edits
  } else if (message.type === 'removeEdit') {
    const result = removePendingEdit(journal.edits, message.id)
    journal.edits = result.edits
    removed = result.removed
    rebased = result.rebased
  } else if (message.type === 'undo') {
    const edit = journal.edits.find(e => e.id === message.id)
    if (!edit) throw Error('Edit was not found')
    const matches = member => member === edit || (edit.group && member.group === edit.group)
    removed = journal.edits.filter(matches)
    journal.edits = journal.edits.filter(member => !matches(member))
  } else if (message.type === 'resetAll') {
    removed = journal.edits
    journal.edits = []
  } else if (message.type === 'reset') {
    if (!validRoute(message.route)) throw Error('Expected a route')
    const route = journalRoute(message.route)
    const visible = Array.isArray(message.templateIds) ? new Set(message.templateIds) : new Set()
    const matches = edit => edit.route === route || (edit.template && visible.has(edit.id))
    removed = journal.edits.filter(matches)
    journal.edits = journal.edits.filter(edit => !matches(edit))
  } else throw Error('Unknown operation')
  journal.revision++
  return { changed: true, removed, value: { revision: journal.revision, pending: pendingEdits(journal.edits), rebased, definition } }
}

function flexLayoutEdits(records, journal, editFrom) {
  const invalid = () => Error('Invalid grouped flex layout operation')
  if (!Array.isArray(records) || ![2, 3].includes(records.length)) throw invalid()
  const edits = records.map(record => editFrom(record, null))
  const first = edits[0]
  const ids = new Set(edits.map(edit => edit.id))
  if (ids.size !== edits.length || journal.edits.some(edit => ids.has(edit.id)) || edits.some(edit =>
    edit.template || edit.intent !== 'selected occurrence only' || edit.route !== first.route ||
    edit.frameState !== first.frameState || edit.restore !== first.restore || edit.observed !== edit.requested ||
    JSON.stringify(edit.target) !== JSON.stringify(first.target))) throw invalid()
  const properties = new Map(edits.map(edit => [edit.property, edit]))
  if (edits.length === 2) {
    if (!properties.has('row-gap') || !properties.has('column-gap') ||
        edits.some(edit => edit.requested !== first.requested || edit.requested.startsWith('-') ||
          Number.parseFloat(edit.requested) > 2000)) throw invalid()
  } else {
    const direction = properties.get('flex-direction')
    const main = properties.get('justify-content')
    const cross = properties.get('align-content')
    const auto = value => ['space-between', 'space-around', 'space-evenly'].includes(value)
    if (!direction || !main || !cross || !/^(?:row|column)(?:-reverse)?$/.test(direction.before) ||
        direction.before.startsWith('column') === direction.requested.startsWith('column') ||
        direction.before.endsWith('-reverse') !== direction.requested.endsWith('-reverse') ||
        !(auto(main.before) || auto(cross.before)) ||
        (auto(cross.before) ? main.requested !== cross.before : main.requested !== 'start') ||
        (auto(main.before) ? cross.requested !== main.before : auto(cross.requested))) throw invalid()
  }
  return edits.map(edit => ({ ...edit, group: first.id, layout: true }))
}

function gapEdits(records, journal, editFrom) {
  const invalid = () => Error('Invalid grouped Gap operation')
  if (!Array.isArray(records) || records.length < 2 || records.length > 3) throw invalid()
  const edits = records.map(record => editFrom(record, null))
  const first = edits[0]
  const ids = new Set(edits.map(edit => edit.id))
  const layout = edits.at(-1).property === 'justify-content' ? edits.at(-1) : null
  const gaps = layout ? edits.slice(0, -1) : edits
  const properties = gaps.map(edit => edit.property).join(' ')
  if (properties !== 'row-gap column-gap' ||
      (layout && (layout.requested !== 'start' || layout.observed !== 'start' ||
        !['space-between', 'space-around', 'space-evenly'].includes(layout.before))) ||
      !/^\d+(?:\.\d+)?px$/.test(first.requested) || parseFloat(first.requested) > 2000 ||
      ids.size !== edits.length || journal.edits.some(edit => ids.has(edit.id)) ||
      gaps.some(edit => edit.requested !== first.requested || edit.observed !== first.requested) ||
      edits.some(edit => edit.intent !== 'selected occurrence only' || edit.template || edit.route !== first.route ||
        edit.frameState !== first.frameState || edit.restore !== first.restore ||
        JSON.stringify(edit.target) !== JSON.stringify(first.target))) throw invalid()
  return edits.map(edit => ({ ...edit, group: first.id }))
}

function strokeEdits(records, journal, editFrom) {
  const invalid = () => Error('Invalid grouped Stroke operation')
  if (!Array.isArray(records) || !records.length || records.length > 12) throw invalid()
  const edits = records.map(record => editFrom(record, null))
  const first = edits[0]
  const ids = new Set(edits.map(edit => edit.id))
  const properties = new Set(edits.map(edit => edit.property))
  const width = /^border-(top|right|bottom|left)-width$/
  const color = /^border-(top|right|bottom|left)-color$/
  if (ids.size !== edits.length || properties.size !== edits.length || journal.edits.some(edit => ids.has(edit.id)) ||
      (properties.has('border-color') && edits.some(edit => color.test(edit.property))) ||
      edits.some(edit => {
        const { property, requested, observed } = edit
        const allowed = physicalBorderStyle.test(property) || color.test(property) || property === 'border-color' ||
          (width.test(property) && !requested.startsWith('-') && Number.parseFloat(requested) <= 2000)
        const number = parseFloat(requested)
        const used = parseFloat(observed)
        const snapped = width.test(property) && number > 0 && !Number.isInteger(number) &&
          used > 0 && Math.abs(used - number) < 1
        return !allowed || (requested !== observed && !snapped) || edit.template || edit.route !== first.route ||
          edit.frameState !== first.frameState || edit.restore !== first.restore ||
          JSON.stringify(edit.target) !== JSON.stringify(first.target)
      })) throw invalid()
  return edits.map(edit => ({ ...edit, group: first.id, stroke: true }))
}

function effectEdits(records, journal, editFrom) {
  const invalid = () => Error('Invalid Effects operation')
  if (!Array.isArray(records) || records.length < 1 || records.length > 2) throw invalid()
  const edits = records.map(record => editFrom(record, null))
  const [first] = edits
  const ids = new Set(edits.map(edit => edit.id))
  const properties = new Set(edits.map(edit => edit.property))
  if (ids.size !== edits.length || properties.size !== edits.length || journal.edits.some(edit => ids.has(edit.id)) ||
    edits.some(edit => !effectProperties.includes(edit.property) || edit.route !== first.route ||
      edit.effectInteraction !== first.effectInteraction ||
      edit.frameState !== first.frameState || edit.restore !== first.restore || JSON.stringify(edit.target) !== JSON.stringify(first.target))) {
    throw invalid()
  }
  return edits.map(edit => ({ ...edit, group: first.id }))
}

// One Typography value applied to several text layers of one selection (one Undo step).
const typographyProperties = new Set(['font-family', 'font-weight', 'font-size', 'line-height', 'letter-spacing', 'text-align'])
function typographyEdits(records, journal, editFrom) {
  const invalid = () => Error('Invalid grouped Typography operation')
  if (!Array.isArray(records) || records.length < 2 || records.length > 50) throw invalid()
  const edits = records.map(record => editFrom(record, null))
  const [first] = edits
  const ids = new Set(edits.map(edit => edit.id))
  if (ids.size !== edits.length || journal.edits.some(edit => ids.has(edit.id)) || !typographyProperties.has(first.property) ||
      edits.some(edit => edit.property !== first.property || edit.requested !== first.requested || edit.template ||
        edit.route !== first.route || edit.intent !== first.intent || edit.frameState !== first.frameState ||
        edit.colorToken || edit.spacingToken || edit.pendingColor || edit.gridLayout)) throw invalid()
  return edits.map(edit => ({ ...edit, group: first.id }))
}

// A Grid quick pick that changes both axes of one container (one Undo step).
function gridTrackEdits(records, journal, editFrom) {
  const invalid = () => Error('Invalid grouped Grid tracks operation')
  if (!Array.isArray(records) || records.length !== 2) throw invalid()
  const edits = records.map(record => editFrom(record, null))
  const [first] = edits
  const ids = new Set(edits.map(edit => edit.id))
  if (edits.map(edit => edit.property).join(' ') !== 'grid-template-columns grid-template-rows' ||
      ids.size !== edits.length || journal.edits.some(edit => ids.has(edit.id)) ||
      edits.some(edit => !edit.gridLayout || edit.template || edit.intent !== 'selected occurrence only' ||
        edit.route !== first.route || edit.frameState !== first.frameState || edit.restore !== first.restore ||
        JSON.stringify(edit.target) !== JSON.stringify(first.target))) throw invalid()
  return edits.map(edit => ({ ...edit, group: first.id }))
}
