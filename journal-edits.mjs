import { cornerProperties, sameEffectValue } from './journal-values.mjs'

function operations(edits) {
  const groups = new Map()
  for (const edit of edits) {
    const id = edit.group ?? edit.id
    if (!groups.has(id)) groups.set(id, [])
    groups.get(id).push(edit)
  }
  return groups
}

// Source workers report individual record IDs. Journal operations retire together.
export function completedEditIds(edits, appliedIds) {
  const applied = new Set(appliedIds)
  return Array.from(operations(edits).values())
    .filter(group => group.every(edit => applied.has(edit.id)))
    .flatMap(group => group.map(edit => edit.id))
}

export function pendingEdits(edits) {
  return Array.from(operations(edits), ([id, group]) => {
    const { route, target, property, before, requested, pendingTextStyle, textStyleToken, spacingToken, colorToken, frameState, template } = group[0]
    const pair = properties => properties.every(name => group.some(edit => edit.property === name))
    const corners = group.length === cornerProperties.length && pair(cornerProperties)
    const gaps = pair(['row-gap', 'column-gap'])
    const autoGap = (gaps || property === 'gap') && group.some(edit => edit.property === 'justify-content')
    const comparable = group.length === 1 || ((corners || (gaps && group.length === 2)) &&
      group.every(edit => edit.observed === group[0].observed))
    const label = pendingTextStyle?.name ?? textStyleToken?.name ?? spacingToken?.name ?? colorToken?.name
    const occurrence = target.key ? ['key', target.key] : target.id ? ['id', target.id] :
      target.anchor ? ['anchor', target.anchor, target.textFingerprint] : ['source', target.sourceLocation, target.contextFingerprint]
    const effect = group[0].effectsSource
    const radius = corners || cornerProperties.includes(property) || property === 'border-radius'
    const family = effect ? ['effect', group[0].effectInteraction ?? property] : radius ? 'border-radius' :
      group[0].stroke || property.startsWith('border-') ? 'stroke' : gaps || ['row-gap', 'column-gap'].includes(property) ? 'gap' :
      pendingTextStyle || textStyleToken ? 'text-style' : property
    return {
      id, route, frameState,
      interaction: occurrence.slice(1).some(Boolean) || template || group[0].effectInteraction
        ? JSON.stringify([route, frameState, template, target.tag, target.slot, occurrence, family]) : id,
      ...(template ? { template } : {}), ...(group[0].previewHidden ? { previewHidden: true } : {}),
      sessionOnly: group.some(edit => edit.restore !== 'unique'), target: { id: target.id, tag: target.tag, slot: target.slot },
      property: group[0].effectsSource && group.length > 1 ? 'effects' : group[0].stroke ? 'stroke' : pendingTextStyle || textStyleToken ? 'text-style' :
        corners ? 'border-radius' : gaps ? 'gap' :
        pair(['padding-top', 'padding-bottom']) ? 'vertical-padding' :
        pair(['padding-left', 'padding-right']) ? 'horizontal-padding' : property,
      before: autoGap ? 'Auto' : (corners || gaps) && group.some(edit => edit.before !== before) ? 'Mixed' : before,
      requested: label ?? requested,
      // A compound row can cover different properties or targets.
      observed: comparable ? group[0].observed : undefined,
    }
  })
}

export function setPreviewVisibility(edits, id, hidden) {
  if (typeof hidden !== 'boolean') throw Error('Expected preview visibility')
  const members = operations(edits).get(id)
  if (!members) throw Error('Edit was not found')
  if (members.every(edit => Boolean(edit.previewHidden) === hidden)) return edits
  return edits.map(edit => {
    if ((edit.group ?? edit.id) !== id) return edit
    const updated = { ...edit }
    if (hidden) updated.previewHidden = true
    else delete updated.previewHidden
    return updated
  })
}

function sameOccurrence(a, b) {
  const left = a.target
  const right = b.target
  if (a.template && b.template) {
    if (a.templateSourceFingerprint && b.templateSourceFingerprint &&
        a.templateSourceFingerprint.startsWith('v2:') === b.templateSourceFingerprint.startsWith('v2:') &&
        a.templateSourceFingerprint !== b.templateSourceFingerprint) return false
    return a.template === b.template && left.tag === right.tag && left.slot === right.slot
  }
  if (a.route !== b.route || left.tag !== right.tag) return false
  if (a.frameState && b.frameState && a.frameState !== b.frameState) return false
  if (left.slot !== right.slot) return false
  if (left.key || right.key) return Boolean(left.key && left.key === right.key)
  if (left.anchor && right.anchor) {
    if (left.textFingerprint && right.textFingerprint && left.textFingerprint !== right.textFingerprint) return false
    return ['kind', 'value', 'path'].every(key => left.anchor[key] === right.anchor[key])
  }
  return left.id === right.id
}

export function retireSourceEdits(edits, appliedIds) {
  const retired = new Set(completedEditIds(edits, appliedIds))
  return edits.flatMap((edit, index) => {
    if (retired.has(edit.id)) return []
    if (!edit.effectsSource || (!edit.target.key && !edit.target.classFingerprint)) return [edit]
    const peers = candidate => candidate.effectsSource === edit.effectsSource && candidate.property === edit.property &&
      candidate.frameState === edit.frameState && sameOccurrence(candidate, edit) &&
      (edit.target.key || ['regionFingerprint', 'classFingerprint', 'textFingerprint', 'contextFingerprint']
        .every(key => candidate.target[key] === edit.target[key]))
    const closest = edits.slice(0, index).findLast(candidate => peers(candidate) && retired.has(candidate.id))
    if (!closest || edits.slice(index + 1).some(candidate => peers(candidate) && retired.has(candidate.id))) return [edit]
    const between = edits.slice(edits.indexOf(closest) + 1, index).filter(peers)
    const first = between[0] ?? edit
    if (!sameEffectValue(edit.property, first.before, closest.observed)) return [edit]
    const effectAppliedBaseline = closest.effectSourceValue ?? closest.requested
    return [{ ...edit, effectAppliedBaseline, ...(edit === first ? { before: effectAppliedBaseline } : {}) }]
  })
}

function literal(edit) {
  return (!edit.group || cornerProperties.includes(edit.property)) && !edit.colorToken && !edit.spacingToken && !edit.pendingColor &&
    !edit.textStyleToken && !edit.pendingTextStyle && !edit.pendingTextStyleName && edit.property !== 'button-size' &&
    !edit.requested.startsWith('var(')
}

function strokeDependency(earlier, later) {
  if (!(earlier.stroke || later.stroke) || earlier.property === later.property) return false
  const border = /^border-(?:(top|right|bottom|left)-)?(width|style|color)$/
  const left = border.exec(earlier.property)
  const right = border.exec(later.property)
  return left && right && (left[2] === 'style' || left[2] === right[2]) &&
    (!left[1] || !right[1] || left[1] === right[1])
}

export function removePendingEdit(edits, id) {
  const group = operations(edits).get(id)
  if (!group) throw Error('Edit was not found')
  const removed = new Set(group.map(edit => edit.id))
  const rebase = new Map()
  for (const edit of group) {
    const later = edits.slice(edits.indexOf(edit) + 1).filter(entry => !removed.has(entry.id))
    const style = edit.pendingTextStyle?.name
    if (style && edits.some(entry => !removed.has(entry.id) && entry.pendingTextStyleName === style)) {
      throw Error('Remove edits using this text style first.')
    }
    const color = edit.pendingColor?.name
    if (color && edits.some(entry => !removed.has(entry.id) && entry.colorToken?.name === color)) {
      throw Error('Remove edits using this color first.')
    }
    if (later.some(entry => sameOccurrence(edit, entry) && strokeDependency(edit, entry))) {
      throw Error('A newer Stroke edit may use this border. Remove the newer edit first.')
    }
    const overlapsGap = next => /^((row|column)-)?gap$/.test(edit.property) &&
      /^((row|column)-)?gap$/.test(next.property) && edit.property !== next.property &&
      (edit.property === 'gap' || next.property === 'gap')
    const crossRouteTemplateGap = next => edit.template && !next.template &&
      edit.target.tag === next.target.tag && edit.target.slot === next.target.slot &&
      (overlapsGap(next) || edit.property === next.property) &&
      edit.before !== edit.observed && next.before === edit.observed
    if (later.some(entry => (overlapsGap(entry) && sameOccurrence(edit, entry)) || crossRouteTemplateGap(entry))) {
      throw Error('A newer gap edit may use this value. Remove the newer edit first.')
    }
    const possible = later.filter(entry => sameOccurrence(edit, entry) && entry.property === edit.property)
    if (later.some(entry => sameOccurrence(edit, entry) &&
      ((entry.property === 'border-radius' && cornerProperties.includes(edit.property)) ||
        (edit.property === 'border-radius' && cornerProperties.includes(entry.property))))) {
      throw Error('Remove the newer corner radius edit first.')
    }
    const guarded = next => edit.target.id || (edit.target.anchor && next.target.anchor)
    const sameVerifiedTarget = next => edit.template || next.template
      ? Boolean(edit.template && edit.template === next.template && edit.templateSourceFingerprint === next.templateSourceFingerprint)
      : edit.frameState === next.frameState && Boolean(edit.target.key ||
      (guarded(next) && edit.target.regionFingerprint &&
        ['regionFingerprint', 'classFingerprint', 'textFingerprint', 'contextFingerprint'].every(key => edit.target[key] === next.target[key])))
    // A matching tag is weak evidence. A later baseline can only depend on an
    // unverified earlier edit if that edit actually changed the value saved.
    const next = possible.find(entry => sameVerifiedTarget(entry) ||
      (edit.before !== edit.observed && entry.before === edit.observed))
    if (!next) continue
    if (!sameVerifiedTarget(next)) {
      throw Error('Inspector can’t tell whether a newer edit uses this value. Remove the newer edit first.')
    }
    if (next.before !== edit.observed || Boolean(edit.gridLayout) !== Boolean(next.gridLayout) ||
        !literal(edit) || !literal(next) || edit.restore !== 'unique' || next.restore !== 'unique') {
      throw Error('A newer edit on this element may use this value. Remove the newer edit first.')
    }
    // A hidden intermediate preview lets two later edits use this same baseline.
    // Rebasing just the first one would strand the other after a reload.
    const branch = possible.slice(possible.indexOf(next))
    if (branch.some((entry, index) => index > 0 && entry.before === edit.observed &&
        entry.before !== branch[index - 1].observed)) {
      throw Error('Multiple newer edits may use this value. Remove the newer edits first.')
    }
    rebase.set(next.id, edit.before)
  }
  return {
    edits: edits.filter(edit => !removed.has(edit.id))
      .map(edit => rebase.has(edit.id) ? { ...edit, before: rebase.get(edit.id) } : edit),
    removed: group,
    rebased: Array.from(rebase, ([id, before]) => ({ id, before })),
  }
}
