(() => {
  const ui = window.LocalhostInspector
  const keyAttribute = 'data-inspector-target'
  // A repeated marker names one authored template part. Occurrence keys still identify individual records.
  const templateAttribute = 'data-inspector-template'
  const contextAttribute = name => /^data-(?!inspector-|localhost-inspector-|state$|slot$|theme$|active$|disabled$|open$|selected$|highlighted$|hovered$)/.test(name)
  const templateOf = node => {
    const value = node?.getAttribute(templateAttribute)
    return /^[a-z0-9][a-z0-9._:/-]{0,119}$/i.test(value ?? '') ? value : undefined
  }
  const normalize = text => (text ?? '').trim().replace(/\s+/g, ' ')
  const labelOf = node => normalize(node.innerText || node.getAttribute('aria-label')).slice(0, 100)
  const landmarks = {
    main: 'main, [role="main"]',
    navigation: 'nav, [role="navigation"]',
    complementary: 'aside, [role="complementary"]',
  }

  function targetKey(node) {
    const key = node.getAttribute(keyAttribute)
    return key?.trim() && key.length <= 120 ? key : null
  }

  async function fingerprint(text) {
    const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))
    return Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, '0')).join('')
  }

  const templateSources = new Map()
  function sourceFingerprint(source) {
    if (!templateSources.has(source)) {
      const cached = {}
      cached.ready = fingerprint(source).then(value => { cached.value = value; return value })
      templateSources.set(source, cached)
    }
    return templateSources.get(source)
  }
  ui.templateSourceFingerprint = source => typeof source === 'string'
    ? sourceFingerprint(source).ready.then(value => 'v2:' + value) : undefined

  function explicitRole(node) {
    const role = node.getAttribute('role')?.trim().split(/\s+/, 1)[0]
    return role && role.length <= 20 ? role : undefined
  }

  const repeated = 'tr, li, article, [role="row"], [role="listitem"], [role="option"], [role="article"]'
  const headings = 'h1, h2, h3, h4, h5, h6'

  function sectionName(section) {
    if (!section) return ''
    const label = normalize(section.getAttribute('aria-label'))
    if (label) return label
    const owned = Array.from(section.querySelectorAll(headings)).filter(heading =>
      heading.closest('section') === section && !heading.closest(repeated))
    const level = Math.min(...owned.map(heading => Number(heading.localName[1])))
    const titles = owned.filter(heading => Number(heading.localName[1]) === level)
    return titles.length === 1 ? normalize(titles[0].textContent) : ''
  }

  function scopedAnchor(node, text, useSection = true) {
    // A repeated item needs its own authored identifier, even on a page
    // that currently has just one item.
    if (!text) return null
    const semantic = node.matches('h1, h2, h3, h4, h5, h6, p, button, a, label, [role], [aria-label]')
    if (!semantic && node.childElementCount) return null
    const path = []
    let sectionAnchor
    for (let child = node; child.parentElement && path.length < 8; child = child.parentElement) {
      if (child.matches(repeated) || !/^[a-z][a-z0-9-]{0,39}$/.test(child.localName)) return null
      path.unshift(child.localName)
      const parent = child.parentElement
      const key = targetKey(parent)
      if (key) return { kind: 'key', value: key, path: path.join('>') }
      if (semantic && parent.id && parent.id.length <= 120) return sectionAnchor ?? { kind: 'id', value: parent.id, path: path.join('>') }
      if (useSection && parent.localName === 'section' && parent === node.closest('section') &&
          node.matches(headings + ', p') && !node.closest(repeated)) {
        const name = sectionName(parent)
        if (name && name !== normalize(node.textContent)) {
          sectionAnchor = { kind: 'section', value: 'section', path: path.join('>') }
        }
      }
      if (semantic) {
        const landmark = Object.keys(landmarks).find(name => parent.matches(landmarks[name]))
        if (landmark) return sectionAnchor ?? { kind: landmark === 'main' ? 'main' : 'landmark', value: landmark, path: path.join('>') }
      }
    }
    return sectionAnchor ?? null
  }

  const sameAnchor = (a, b) => Boolean(a && b && a.kind === b.kind && a.value === b.value && a.path === b.path)

  function regionIdentity(node, anchor) {
    const regions = []
    if (anchor?.kind === 'section') {
      regions.push({ section: sectionName(node.closest('section')), text: normalize(node.textContent) })
    }
    let parent = node.parentElement
    for (let depth = 0; parent && depth < 6; depth++, parent = parent.parentElement) {
      const key = targetKey(parent)
      const id = !key && parent.id && parent.id.length <= 120 ? parent.id : undefined
      const role = explicitRole(parent)
      if (key || id || role) regions.push({ tag: parent.localName, key: key ?? undefined, id, role })
    }
    return JSON.stringify(regions)
  }

  function classIdentity(node) {
    return JSON.stringify(Array.from(node.classList).sort())
  }

  function dataContext(node, legacySelectedDepth = -1) {
    const evidence = []
    for (let depth = 0; node && depth < 6; depth++, node = node.parentElement) {
      const attrs = Array.from(node.attributes)
        .filter(attr => contextAttribute(attr.name))
        .map(attr => [attr.name, attr.value])
      if (depth === legacySelectedDepth) attrs.push(['data-localhost-inspector-selected', ''])
      attrs.sort(([left], [right]) => left.localeCompare(right))
      if (attrs.length) evidence.push([depth, attrs])
    }
    return JSON.stringify(evidence)
  }

  function describe(node, useSection = true) {
    const key = targetKey(node)
    const id = node.id || null
    const text = labelOf(node)
    const anchor = !key && !id ? scopedAnchor(node, text, useSection) : null
    const guarded = !key && (id || anchor)
    const rawSource = node.getAttribute('data-inspector-source')
    // This attribute can also carry React component metadata as JSON.
    let sourceLocation = rawSource && rawSource.length <= 260 && !rawSource.includes('..') &&
      /^[^:{\s][^:]*\.[jt]sx:\d+(?::\d+)?$/.test(rawSource) ? rawSource : undefined
    let sourceColumnBase = sourceLocation ? 0 : undefined
    let expectedTag
    if (!sourceLocation && typeof ui.locateSource === 'function') {
      const located = ui.locateSource(node)
      const sharedUi = /(?:^|\/)(?:components\/ui|packages\/ui|lib\/ui-components|components-common)(?:\/|$)/i
      const pick = located?.provider === 'react18-fiber'
        ? (located.host && !sharedUi.test(located.host.file) ? located.host : located.component)
        : located
      if (pick?.file && Number.isInteger(pick.line) && pick.line >= 1) {
        const formatted = pick.file + ':' + pick.line + (Number.isInteger(pick.column) ? ':' + pick.column : '')
        if (formatted.length <= 260 && !formatted.includes('..') && /^[^:{\s][^:]*\.[jt]sx:\d+(?::\d+)?$/.test(formatted)) {
          sourceLocation = formatted
          sourceColumnBase = pick.columnBase === 1 ? 1 : 0
          expectedTag = pick.name || pick.tagName
        }
      }
    }
    // React 19 has no synchronous source; use a completed helper lookup for this node when present.
    const remote = sourceLocation ? {} : ui.remoteSource?.journalFields(ui.remoteSource.peek(node)) ?? {}
    if (remote.sourceLocation) {
      sourceLocation = remote.sourceLocation
      sourceColumnBase = remote.sourceColumnBase
      expectedTag = remote.expectedTag
    }
    return {
      tag: node.localName, id, key, slot: node.getAttribute('data-slot'), text,
      ...(anchor ? { anchor } : {}),
      ...(sourceLocation ? { sourceLocation } : {}),
      ...(sourceColumnBase === 0 || sourceColumnBase === 1 ? { sourceColumnBase } : {}),
      ...(expectedTag ? { expectedTag } : {}),
      ...(remote.sourceLocator ? { sourceLocator: remote.sourceLocator } : {}),
      region: guarded ? regionIdentity(node, anchor) : undefined,
      classes: guarded ? classIdentity(node) : undefined,
      context: guarded ? dataContext(node) : undefined,
    }
  }

  function matchesTarget(node, target, rebind = false) {
    if (target?.mount) return node?.isConnected && ui.componentEdits.liveNode(target) === node
    if (!node?.isConnected || !target || node.localName !== target.tag ||
        node.getAttribute('data-slot') !== target.slot) return false
    const key = targetKey(node)
    if (target.key || key) return key === target.key
    if ((node.id || null) !== target.id || (target.region !== undefined && target.region !== regionIdentity(node, target.anchor))) return false
    if (target.anchor && !sameAnchor(target.anchor, scopedAnchor(node, labelOf(node), target.anchor.kind === 'section'))) return false
    if (target.classes !== undefined && target.classes !== classIdentity(node)) return false
    if (target.context !== undefined && target.context !== dataContext(node)) return false
    // A live ID-bearing node can outlast changes to its descendants. A new
    // node found through a legacy ID still needs the recorded text guard.
    return (!rebind && Boolean(target.id)) || !target.text ||
      labelOf(node) === target.text
  }

  function candidatesFor(target, exemplar) {
    if (target.anchor && !target.key && !target.id) {
      const { kind, value, path } = target.anchor
      if (!/^[a-z][a-z0-9-]{0,39}(>[a-z][a-z0-9-]{0,39}){0,7}$/.test(path)) return []
      if (kind === 'section') {
        const eligible = new Map()
        const wanted = exemplar && sectionName(exemplar.closest('section'))
        for (const root of document.querySelectorAll('section')) {
          const name = sectionName(root)
          if (name && (!exemplar || name === wanted)) eligible.set(name, eligible.has(name) ? null : root)
        }
        return Array.from(eligible.values()).flatMap(root => root
          ? Array.from(root.querySelectorAll(':scope>' + path)).filter(node =>
            node.closest('section') === root && node.getAttribute('data-slot') === target.slot)
          : [])
      }
      const selector = kind === 'main' || kind === 'landmark' ? (Object.hasOwn(landmarks, value) && landmarks[value]) :
        kind === 'key' ? '[' + keyAttribute + '="' + CSS.escape(value) + '"]' : '#' + CSS.escape(value)
      if (!selector) return []
      const roots = document.querySelectorAll(selector)
      if (roots.length !== 1) return []
      return [...roots[0].querySelectorAll(':scope>' + path)]
        .filter(node => node.getAttribute('data-slot') === target.slot)
    }
    if (!target.key && !target.id) return []
    const selector = target.key
      ? '[' + keyAttribute + '="' + CSS.escape(target.key) + '"]'
      : '#' + CSS.escape(target.id)
    return Array.from(document.querySelectorAll(selector))
  }

  function findTarget(target, liveNode) {
    const candidates = candidatesFor(target, liveNode)
    const label = target.anchor && (target.text || (liveNode && labelOf(liveNode)))
    const matches = label ? candidates.filter(node => labelOf(node) === label) : candidates
    if (matches.length !== 1) return null
    const [node] = matches
    return matchesTarget(node, target, node !== liveNode) ? node : null
  }

  function ownsDeclaration({ node, property, requested, priority = '' }) {
    return node.style.getPropertyValue(property) === requested &&
      node.style.getPropertyPriority(property) === priority
  }

  function gapPart(value, axis) {
    const [row, column = row] = value.trim().split(/\s+/)
    return axis === 'row-gap' ? row : column
  }

  ui.previewPartValue = (entry, property) => entry.property === 'gap' ? gapPart(entry.requested, property) : entry.requested
  const borderShorthand = /^border-(width|color)$/
  const borderLonghand = /^border-(top|right|bottom|left)-(width|color)$/
  const borderSides = ['top', 'right', 'bottom', 'left']

  async function verifySavedNode(edit, node, identity, isCurrent) {
    const { key, anchor, textFingerprint, regionFingerprint, classFingerprint, contextFingerprint } = edit.target
    if (anchor && (!textFingerprint || !regionFingerprint || !classFingerprint)) return false
    if (!key && (textFingerprint || regionFingerprint || classFingerprint)) {
      const [text, region, classes] = await Promise.all([
        textFingerprint && fingerprint(identity.text),
        regionFingerprint && fingerprint(identity.region ?? ''),
        classFingerprint && fingerprint(identity.classes ?? ''),
      ])
      if (text !== textFingerprint || region !== regionFingerprint || classes !== classFingerprint) return false
    }
    if (contextFingerprint && await fingerprint(identity.context ?? '') !== contextFingerprint) {
      // Earlier variant journals included the Inspector's own selection marker
      // on the target or one of its ancestors. Require the exact old fingerprint.
      if (!window.localhostInspectorDock?.matches('#variant-dock')) return false
      const legacy = await Promise.all(Array.from({ length: 6 }, (_, depth) => fingerprint(dataContext(node, depth))))
      if (!legacy.includes(contextFingerprint)) return false
    }
    return isCurrent() && findTarget(edit.target, node) === node && matchesTarget(node, identity, true)
  }

  async function resolveSavedNode(edit, isCurrent) {
    const { target } = edit
    if (target.anchor?.kind === 'section') {
      const candidates = candidatesFor(target)
      const matches = await Promise.all(candidates.map(node =>
        verifySavedNode(edit, node, describe(node), isCurrent)))
      return matches.filter(Boolean).length === 1 ? candidates[matches.indexOf(true)] : null
    }
    let node = findTarget(target)
    if (!node && target.anchor && target.textFingerprint) {
      const labels = new Set(candidatesFor(target).map(labelOf))
      const checks = await Promise.all(Array.from(labels, async label => [label, await fingerprint(label)]))
      const match = checks.find(([, digest]) => digest === target.textFingerprint)
      if (match) node = findTarget({ ...target, text: match[0] })
    }
    return node && await verifySavedNode(edit, node, describe(node, false), isCurrent) ? node : null
  }

  ui.describeSourceContext = node => {
    const ancestors = []
    for (let parent = node.parentElement; parent && ancestors.length < 6; parent = parent.parentElement) {
      const role = explicitRole(parent)
      ancestors.push({
        tag: parent.localName,
        slot: parent.getAttribute('data-slot'),
        ...(role ? { role } : {}),
      })
    }
    const childTags = []
    for (let child = node.firstElementChild; child && childTags.length < 4; child = child.nextElementSibling) {
      childTags.push(child.localName)
    }
    const box = node.getBoundingClientRect()
    const bounds = [box.x, box.y, box.width, box.height].map(Math.round)
    const context = { ancestors, childTags, bounds }
    const cell = node.closest('td,th')
    const row = cell?.parentElement
    if (row?.localName !== 'tr' || cell.cellIndex < 0) return context
    return {
      ...context,
      tableCellPosition: cell.cellIndex + 1,
      tableRowCellCount: row.cells.length,
    }
  }

  ui.describePreviewTarget = describe
  ui.previewTargetForJournal = async ({ text, region, classes, context, ...target }) => ({
    ...target,
    ...(!target.key && (target.id || target.anchor) && text ? { textFingerprint: await fingerprint(text) } : {}),
    ...(region !== undefined ? { regionFingerprint: await fingerprint(region) } : {}),
    ...(classes !== undefined ? { classFingerprint: await fingerprint(classes) } : {}),
    ...(context !== undefined ? { contextFingerprint: await fingerprint(context) } : {}),
  })
  ui.findPreviewTarget = findTarget
  ui.matchesPreviewTarget = matchesTarget
  ui.ownsPreviewDeclaration = ownsDeclaration
  ui.isPreviewContextAttribute = contextAttribute
  const templateMatches = (edit, node) => node.isConnected && templateOf(node) === edit.template &&
    node.localName === edit.target.tag && node.getAttribute('data-slot') === edit.target.slot
  const templateNodes = edit => Array.from(document.querySelectorAll(
    '[' + templateAttribute + '="' + CSS.escape(edit.template) + '"]',
  )).filter(node => node instanceof HTMLElement && templateMatches(edit, node) &&
    node.getClientRects().length && getComputedStyle(node).visibility === 'visible')
  ui.templatePreview = { attribute: templateAttribute, of: templateOf, nodes: templateNodes }
  const cornerProperties = ui.corners.map(({ property }) => property)
  function physicalRadiusEdits(edit) {
    if (edit.property !== 'border-radius') return [edit]
    const style = document.createElement('div').style
    const longhands = shorthand => {
      style.borderRadius = ''
      style.borderRadius = shorthand ?? ''
      return cornerProperties.map(property => style.getPropertyValue(property))
    }
    const before = longhands(edit.before)
    const requested = longhands(edit.requested)
    const observed = longhands(edit.observed ?? edit.requested)
    if (![...before, ...requested, ...observed].every(Boolean)) return [edit]
    // Keep the journal ID and track ownership on each physical declaration.
    return cornerProperties.map((property, index) => ({
      ...edit, id: index === 0 ? edit.id : edit.id + ':' + property, group: edit.group ?? edit.id,
      property, before: before[index], requested: requested[index], observed: observed[index], legacyRadius: true,
    }))
  }
  const isGroupedRadius = edit => edit?.group && cornerProperties.includes(edit.property)

  ui.createPreviewRecovery = ({ apply, remove, canEdit, removeButtonSize, readFrameState, projectTextStyles }) => {
    const saved = new Map()
    const attached = new Map()
    const inlineStacks = new WeakMap()
    const templateIndex = new Map()
    const conflicts = new Set()
    const gridTakeovers = new Map()
    const suspendedTracks = new Map()
    const suspendedEffects = new Map()
    let templateConflicts = new WeakMap()
    const original = new Map()
    let sourceEndpoints = new Map()
    let savedRouteKey
    let liveRoute
    const inState = (edit, state) => !edit?.frameState || edit.frameState === state
    const hasScopedEdits = () => Array.from(saved.values()).some(edit => edit.frameState)
    const currentState = () => hasScopedEdits() ? readFrameState() : undefined
    const editId = (id, entry) => entry.templateEditId ?? id
    const templateLayers = id => Array.from(templateIndex.get(id)?.values() ?? [])
    const conflicted = (edit, node) => templateConflicts.get(node)?.has(edit.property)

    function originalStyleInline(node, property) {
      const stack = inlineStacks.get(node)?.get(property)
      const first = stack?.[0]
      return first && ownsDeclaration(stack.at(-1)) ? { value: first.prior, priority: first.priorPriority } :
        { value: node.style.getPropertyValue(property), priority: node.style.getPropertyPriority(property) }
    }

    function previewBaseline(node, property) {
      if (ui.gridTrackProperties.includes(property)) return ui.gridTrackState(node, property).canonical
      if (ui.effects.properties.includes(property)) {
        const state = ui.effects.read(node, property, originalStyleInline(node, property))
        return state.css ?? state.current
      }
      return getComputedStyle(node).getPropertyValue(property)
    }

    function suspendTrack(id, entry) {
      suspendedTracks.set(id, { node: entry.node, target: entry.liveTarget, gridSource: entry.gridSource })
    }

    function canReplay(node, edit) {
      if (!canEdit(node, edit.property)) return false
      if (ui.effects.properties.includes(edit.property)) return Boolean(edit.effectsSource)
      if (edit.gridLayout) {
        if (!ui.gridLayoutSupports(node, edit.property)) return false
        if (ui.gapAxes.includes(edit.property)) {
          const { editable, variable } = ui.gridGapState(node, edit.property)
          return editable && (!variable || Boolean(edit.spacingToken) || edit.before === edit.requested)
        }
        if (edit.property === 'gap') return ui.gapAxes.every(axis => {
          const { shared, value } = ui.gridGapState(node, axis)
          return shared && ui.validGapPixels(value)
        })
      } else if (ui.gapAxes.includes(edit.property) || edit.property === 'align-content') {
        return ui.supportsPhysicalGaps(getComputedStyle(node))
      }
      return true
    }

    function templateSource(node, property, pendingLayer, positional = false) {
      return ui.authoredTemplateSource(node, property, current => {
        const layers = inlineStacks.get(current)?.get(property)
        const pending = pendingLayer?.node === current ? pendingLayer : undefined
        const first = layers?.[0] ?? pending
        if (first && ownsDeclaration(pending ?? layers.at(-1))) return { value: first.prior, priority: first.priorPriority }
      }, positional)
    }

    function savedTemplateSource(edit, node, pendingLayer) {
      const positional = Boolean(edit.templateSourceFingerprint && !edit.templateSourceFingerprint.startsWith('v2:'))
      if (edit.legacyRadius) {
        return ui.authoredTemplateSource(node, 'border-radius', current => {
          const stacks = inlineStacks.get(current)
          const pendingEntries = [].concat(pendingLayer ?? [])
          if (!pendingEntries.length && !cornerProperties.some(property => stacks?.get(property)?.length)) return undefined
          const style = document.createElement('div').style
          const baseline = []
          for (const property of cornerProperties) {
            const layers = stacks?.get(property)
            const pending = pendingEntries.find(entry => entry.node === current && entry.property === property)
            const first = layers?.[0] ?? pending
            const top = pending ?? layers?.at(-1)
            const owned = first && top && ownsDeclaration(top)
            baseline.push({ property, shorthand: owned && first.priorRadius,
              value: owned ? first.prior : current.style.getPropertyValue(property),
              priority: owned ? first.priorPriority : current.style.getPropertyPriority(property) })
          }
          const shorthand = baseline.find(entry => entry.shorthand)?.shorthand
          if (shorthand) style.setProperty(shorthand.property, shorthand.value, shorthand.priority)
          for (const entry of baseline) {
            if (!shorthand || entry.value) style.setProperty(entry.property, entry.value, entry.priority)
          }
          return { value: style.borderRadius, priority: style.getPropertyPriority('border-radius') }
        }, positional)
      }
      return templateSource(node, edit.property, pendingLayer, positional)
    }

    function sameTemplateSource(edit, node, pendingLayer) {
      const source = savedTemplateSource(edit, node, pendingLayer)
      if (source === null || (source === undefined) !== (edit.templateSourceFingerprint === undefined)) return false
      if (source === undefined) return true
      const { value } = sourceFingerprint(source)
      return value === undefined ? undefined : value === edit.templateSourceFingerprint?.replace(/^v2:/, '')
    }

    const sessionEntry = entry => entry?.property === 'button-size' || Boolean(entry?.target?.mount)

    function attach(id, entry) {
      attached.set(id, entry)
      if (!inlineStacks.has(entry.node)) inlineStacks.set(entry.node, new Map())
      const stacks = inlineStacks.get(entry.node)
      if (!stacks.has(entry.property)) stacks.set(entry.property, [])
      stacks.get(entry.property).push(entry)
    }

    function attachTemplate(edit, entry) {
      entry.templateEditId = edit.id
      const key = Symbol()
      attach(key, entry)
      if (!templateIndex.has(edit.id)) templateIndex.set(edit.id, new Map())
      templateIndex.get(edit.id).set(entry.node, [key, entry])
    }

    function shorthandParts(property) {
      if (property === 'gap') return ui.gapAxes
      const match = borderShorthand.exec(property)
      return match ? borderSides.map(side => 'border-' + side + '-' + match[1]) : null
    }

    function detach(id, preserveDeclaration = false, preservedParts, covered = false) {
      const entry = attached.get(id)
      if (!entry) return
      if (!sessionEntry(entry) && !covered) {
        if (preservedParts?.size) remove(entry, preservedParts)
        else if (!preserveDeclaration || shorthandParts(entry.property)) remove(entry)
      }
      attached.delete(id)
      const stack = inlineStacks.get(entry.node).get(entry.property)
      stack.splice(stack.indexOf(entry), 1)
      if (entry.templateEditId) {
        const nodes = templateIndex.get(entry.templateEditId)
        nodes.delete(entry.node)
        if (!nodes.size) templateIndex.delete(entry.templateEditId)
      }
    }

    function topEntries() {
      const byNode = new Map()
      for (const entry of attached.values()) {
        if (sessionEntry(entry)) continue
        if (!byNode.has(entry.node)) byNode.set(entry.node, new Map())
        byNode.get(entry.node).set(entry.property, entry)
      }
      return Array.from(byNode.values()).flatMap(properties => Array.from(properties.values()))
    }

    function lostPreview(entry) {
      const { node, property } = entry
      if (entry.effectsSource) {
        if (!ownsDeclaration(entry)) return true
        if (!node.isConnected) return false
        const style = getComputedStyle(node)
        const authored = ui.effects.source(node, property, entry.effectOriginalInline, style)
        const promoted = sourceEndpoints.get(node)?.get(property) ?? entry.effectAppliedBaseline
        const sourceMatches = authored.signature === entry.effectsSource || (promoted !== undefined &&
          ui.effects.matches(ui.effects.parse(property, promoted), authored.rows))
        return !ui.effects.supports(node, style) || !sourceMatches ||
          !ui.effects.matches(ui.effects.parse(property, entry.observed), ui.effects.parse(property, ui.effects.currentValue(node, property, style)))
      }
      if (node.isConnected && entry.gridLayout && !ui.gridLayoutSupports(node, property)) return true
      if (ui.gridTrackProperties.includes(property)) {
        return !ownsDeclaration(entry) || (node.isConnected && !ui.gridTrackCurrent(entry))
      }
      if (property === 'gap' || ui.gapAxes.includes(property)) {
        const axes = property === 'gap' ? ui.gapAxes : [property]
        const records = Array.from(attached.values()).filter(layer => layer.node === node)
        const active = axes.filter(axis => records.findLast(layer =>
          layer.property === axis || layer.property === 'gap') === entry)
        if (!active.length) return false
        if (active.length === axes.length) {
          if (!ownsDeclaration(entry)) return true
        } else if (active.some(axis => node.style.getPropertyValue(axis) !== ui.previewPartValue(entry, axis) ||
            node.style.getPropertyPriority(axis))) return true
        if (!node.isConnected) return false
        if (entry.spacingToken) return active.some(axis => !ui.spacingVariableMatches(node, axis, entry.spacingToken.name))
        const style = getComputedStyle(node)
        return active.some(axis => style.getPropertyValue(axis) !== (property === 'gap' ? gapPart(entry.observed, axis) : entry.observed))
      }
      const shorthand = borderShorthand.exec(property)
      const longhand = borderLonghand.exec(property)
      if (shorthand || longhand) {
        const properties = shorthand ? borderSides.map(side => 'border-' + side + '-' + shorthand[1]) : [property]
        const records = Array.from(attached.values()).filter(layer => layer.node === node)
        const active = properties.filter(name => {
          const alias = 'border-' + name.split('-').at(-1)
          const owner = records.findLast(layer => layer.property === name || layer.property === alias)
          return owner === entry
        })
        if (!active.length) return false
        const style = getComputedStyle(node)
        const expected = entry.colorToken ? ui.resolveColorVariable(node, entry.colorToken.name) : entry.observed
        // A later physical edit can cover part of a legacy shorthand.
        // Remove Stroke masks widths without taking over their declarations.
        const owns = active.length === properties.length ? ownsDeclaration(entry) :
          active.every(name => node.style.getPropertyValue(name) === entry.requested && !node.style.getPropertyPriority(name))
        return !owns || (node.isConnected && active.some(name => {
          if (style.getPropertyValue(name) === expected) return false
          if (!name.endsWith('-width')) return true
          const styleName = name.replace(/width$/, 'style')
          const mask = records.findLast(layer => layer.property === styleName)
          return !mask || mask.requested !== 'none' || style.getPropertyValue(styleName) !== 'none' || !ownsDeclaration(mask)
        }))
      }
      if (!ownsDeclaration(entry)) return true
      // Responsive width modes can change their computed size with layout.
      if (!entry.node.isConnected || ['100%', 'fit-content'].includes(entry.requested)) return false
      if (entry.spacingToken) return !ui.spacingVariableMatches(entry.node, entry.property, entry.spacingToken.name)
      if (entry.textStyleToken || entry.pendingTextStyle) return !ui.textStyleMatches(
        getComputedStyle(entry.node).getPropertyValue(entry.property),
        entry.pendingTextStyle?.values[entry.property] ?? ui.textStyleValues(entry.node, entry.textStyleToken.name)?.[entry.property],
      )
      const expected = entry.colorToken ? ui.resolveColorVariable(entry.node, entry.colorToken.name) : entry.observed
      return getComputedStyle(entry.node).getPropertyValue(entry.property) !== expected
    }

    function hasStyleConflict(records) {
      return topEntries().some(entry => (!records ||
        records.some(record => record.target.contains(entry.node))) && lostPreview(entry))
    }

    function reconcileConflicts(entries = topEntries(), takeovers = []) {
      const lost = [...entries.filter(entry => !sessionEntry(entry) && lostPreview(entry)), ...takeovers]
      if (!lost.length) return
      const suppressed = new Map()
      const appOwned = new Map()
      const suspended = new Map()
      const mark = (index, node, property, from) => {
        if (!index.has(node)) index.set(node, new Map())
        const properties = index.get(node)
        properties.set(property, Math.min(properties.get(property) ?? Infinity, from))
      }
      for (const entry of lost) {
        mark(suppressed, entry.node, entry.property, 0)
        // When the app took ownership, even a value equal to an earlier
        // preview layer belongs to the app now. Track shorthands per axis/side.
        const parts = shorthandParts(entry.property)
        if (parts) {
          for (const part of parts) {
            if (entry.node.style.getPropertyValue(part) !== ui.previewPartValue(entry, part) || entry.node.style.getPropertyPriority(part)) {
              mark(appOwned, entry.node, part, 0)
            }
          }
        } else if (takeovers.includes(entry) || !ownsDeclaration(entry)) mark(appOwned, entry.node, entry.property, 0)
        else if (entry.node.isConnected && ui.gridTrackProperties.includes(entry.property)) {
          mark(suspended, entry.node, entry.property, 0)
        }
      }
      const pairs = new Map()
      for (const edits of operations().values()) {
        if (edits[0].template && edits.length === 2) {
          pairs.set(edits[0].id, edits[1].id)
          pairs.set(edits[1].id, edits[0].id)
        }
      }
      const layers = Array.from(attached)
      const positions = new Map(layers.map(([id], index) => [id, index]))
      for (const [, layer] of layers) {
        if (suppressed.get(layer.node)?.get(layer.property) !== 0) continue
        const pair = templateIndex.get(pairs.get(layer.templateEditId))?.get(layer.node)
        if (pair) mark(suppressed, layer.node, pair[1].property, positions.get(pair[0]))
      }
      // Unwind atomic style groups together when the app takes
      // over a member, including overlapping groups in the same stack.
      if (lost.some(entry => entry.effectsSource || cornerProperties.includes(entry.property) || ui.gapAxes.includes(entry.property) ||
          ['gap', 'flex-direction', 'justify-content', 'align-content'].includes(entry.property))) {
        const gapGroups = new Set(Array.from(saved.values()).filter(edit => edit.group &&
          (edit.property === 'gap' || ui.gapAxes.includes(edit.property))).map(edit => edit.group))
        const atomicGroups = new Map()
        for (const [index, [id, layer]] of layers.entries()) {
          const edit = saved.get(editId(id, layer))
          if (!isGroupedRadius(edit) && !edit?.layout && !edit?.effectsSource && !gapGroups.has(edit?.group)) continue
          if (!atomicGroups.has(layer.node)) atomicGroups.set(layer.node, new Map())
          const byOperation = atomicGroups.get(layer.node)
          if (!byOperation.has(edit.group)) byOperation.set(edit.group, [])
          byOperation.get(edit.group).push([index, layer.property])
        }
        for (const [node, groups] of atomicGroups) {
          const pending = new Set(groups.values())
          let count
          do {
            count = pending.size
            for (const group of pending) {
              if (!group.some(([index, property]) => index >= (suppressed.get(node)?.get(property) ?? Infinity))) continue
              for (const [index, property] of group) mark(suppressed, node, property, index)
              pending.delete(group)
            }
          } while (pending.size < count)
        }
      }
      // Unwind newer layers before removing the other side of a broken pair.
      for (let index = layers.length - 1; index >= 0; index--) {
        const [id, layer] = layers[index]
        if (index < (suppressed.get(layer.node)?.get(layer.property) ?? Infinity)) continue
        const ownedByApp = appOwned.get(layer.node)
        const parts = shorthandParts(layer.property)
        const preservedParts = parts && ownedByApp
          ? new Set(parts.filter(part => ownedByApp.has(part))) : undefined
        detach(id, ownedByApp?.has(layer.property), preservedParts)
        if (layer.templateEditId) {
          if (!templateConflicts.has(layer.node)) templateConflicts.set(layer.node, new Set())
          templateConflicts.get(layer.node).add(layer.property)
        } else if (suspended.get(layer.node)?.has(layer.property)) suspendTrack(id, layer)
        else if (layer.gridLayout && ownedByApp?.has(layer.property)) gridTakeovers.set(id, layer.node)
        else if (layer.effectsSource && !ownedByApp?.size) {
          suspendedEffects.set(id, { node: layer.node, target: layer.liveTarget, before: layer.before, source: layer.effectsSource })
        } else conflicts.add(id)
      }
    }

    function effectCanResume(effect, property) {
      return matchesTarget(effect?.node, effect?.target) &&
        ui.effects.source(effect.node, property, originalStyleInline(effect.node, property)).signature === effect.source
    }

    function clearAttached() {
      for (const id of Array.from(attached.keys()).reverse()) detach(id)
    }

    function clear({ keepMountedGridState = false } = {}) {
      reconcileConflicts()
      clearAttached()
      saved.clear()
      conflicts.clear()
      if (!keepMountedGridState) {
        gridTakeovers.clear()
        suspendedTracks.clear()
      }
      templateConflicts = new WeakMap()
      original.clear()
      suspendedEffects.clear()
    }

    function load(edits, routeKey, path) {
      savedRouteKey = routeKey
      liveRoute = path
      saved.clear()
      for (const edit of edits.flatMap(physicalRadiusEdits)) saved.set(edit.id, edit)
      for (const id of original.keys()) if (!saved.has(id)) original.delete(id)
      for (const id of conflicts) {
        if (!saved.has(id)) conflicts.delete(id)
      }
      for (const records of [gridTakeovers, suspendedTracks, suspendedEffects]) {
        for (const id of records.keys()) if (!saved.has(id)) records.delete(id)
      }
    }

    function isAttached(edit, entry) {
      if (edit?.template) return templateMatches(edit, entry.node) && sameTemplateSource(edit, entry.node) === true
      return Boolean(edit && matchesTarget(entry.node, entry.liveTarget) &&
        (edit.restore !== 'unique' || findTarget(edit.target, entry.node) === entry.node))
    }

    function forget(id) {
      reconcileConflicts()
      const group = saved.get(id)?.group
      const ids = group ? Array.from(saved.values()).filter(edit => edit.group === group).map(edit => edit.id) : [id]
      const removed = new Set(ids)
      for (const [key, entry] of Array.from(attached).reverse()) {
        if (removed.has(editId(key, entry))) detach(key)
      }
      for (const member of ids) {
        saved.delete(member)
        original.delete(member)
        gridTakeovers.delete(member)
        suspendedTracks.delete(member)
        suspendedEffects.delete(member)
        conflicts.delete(member)
      }
    }

    function operations() {
      const groups = new Map()
      for (const edit of saved.values()) {
        const id = edit.group ?? edit.id
        if (!groups.has(id)) groups.set(id, [])
        groups.get(id).push(edit)
      }
      return groups
    }

    function sharedGroupValid(edits) {
      return !edits[0].sharedPadding ||
        (!edits.some(edit => conflicts.has(edit.id)) && ui.sharedPadding.matchesGroup(edits))
    }

    function prune(groups, state) {
      reconcileConflicts()
      const invalid = new Set()
      for (const [id, edits] of groups) if (!sharedGroupValid(edits)) invalid.add(id)
      for (const [id, entry] of Array.from(attached).reverse()) {
        if (sessionEntry(entry)) continue
        const edit = saved.get(editId(id, entry))
        const pairedTemplateChanged = edit?.template && edit.group && groups.get(edit.group)?.some(member =>
          sameTemplateSource(member, entry.node) !== true)
        if (!inState(edit, state) || invalid.has(edit?.group) || !isAttached(edit, entry) || pairedTemplateChanged) detach(id)
      }
    }

    function pendingTextStyles() {
      return [...projectTextStyles(), ...Array.from(saved.values()).flatMap(edit => edit.pendingTextStyle ? [edit.pendingTextStyle] : [])]
    }

    function sameReplayTarget(earlier, edit, node) {
      if (earlier.template || edit.template) {
        return earlier.template === edit.template && earlier.templateSourceFingerprint === edit.templateSourceFingerprint &&
          earlier.target.tag === edit.target.tag && earlier.target.slot === edit.target.slot
      }
      if (earlier.route !== edit.route || earlier.frameState !== edit.frameState) return false
      const live = original.get(earlier.id)
      if (live?.node.isConnected) return live.node === node && matchesTarget(node, live.target)
      return earlier.restore === 'unique' && edit.restore === 'unique' &&
        JSON.stringify(earlier.target) === JSON.stringify(edit.target)
    }

    // Hiding 8 → 12 must still allow a later 12 → 16 on that exact setting.
    // Conversely, an edit made at 8 while 12 was hidden must still win when
    // 12 is shown again. Only extend the chain from a verified live baseline.
    function matchesBaseline(edit, node, actual, expected) {
      const normalize = value => {
        if (typeof value !== 'string') return value
        if (edit.effectsSource) {
          const rows = ui.effects.parse(edit.property, value)
          if (rows) return ui.effects.serialize(edit.property, rows)
        }
        return ui.appearanceJournalValue(edit.property, value)
      }
      if (normalize(actual) === normalize(expected) || (edit.effectsSource &&
          ui.effects.matches(ui.effects.parse(edit.property, expected), ui.effects.parse(edit.property, actual)))) return true
      const reachable = new Set([normalize(actual)])
      const stack = inlineStacks.get(node)?.get(edit.property)
      const top = stack?.at(-1)
      const owned = top && (edit.property === 'button-size'
        ? ui.buttonSize.currentSize(node, edit.target.key) === top.requested : ownsDeclaration(top))
      let earlierTop = !top
      for (const earlier of saved.values()) {
        if (earlier.id === edit.id) break
        const sameProperty = earlier.property === edit.property
        const fromShorthand = earlier.property === 'gap' && ui.gapAxes.includes(edit.property)
        if (!sameProperty && !fromShorthand) continue
        const entry = earlier.template ? templateIndex.get(earlier.id)?.get(node)?.[1] : attached.get(earlier.id)
        if (sameProperty && owned && entry?.node === node) {
          reachable.add(normalize(entry.before))
          if (entry === top) earlierTop = true
        }
        if (earlier.previewHidden && sameReplayTarget(earlier, edit, node)) {
          const axisValue = value => {
            if (!fromShorthand) return value
            const style = document.createElement('div').style
            style.gap = value
            return style.getPropertyValue(edit.property)
          }
          if (reachable.has(normalize(axisValue(earlier.before)))) reachable.add(normalize(axisValue(earlier.observed)))
        }
      }
      return earlierTop && reachable.has(normalize(expected))
    }

    function templateCanRestore(edits, node, layers) {
      return edits.every((edit, index) => !layers[index] && !conflicted(edit, node) && canReplay(node, edit) &&
        sameTemplateSource(edit, node) !== false && matchesBaseline(edit, node, getComputedStyle(node).getPropertyValue(edit.property), edit.before))
    }

    function templateEntries(edits, node) {
      return edits.map(edit => templateIndex.get(edit.id)?.get(node))
    }

    async function restoreTemplate(edits, isCurrent) {
      const first = edits[0]
      const nodes = templateNodes(first).filter(node => templateCanRestore(edits, node, templateEntries(edits, node)))
      await Promise.all(nodes.flatMap(node => edits.map(edit => {
        const source = savedTemplateSource(edit, node)
        return typeof source === 'string' ? sourceFingerprint(source).ready : undefined
      })))
      const matching = nodes.filter(node => edits.every(edit => sameTemplateSource(edit, node)))
      for (const node of matching) {
        if (!isCurrent()) return
        const current = () => isCurrent() && templateMatches(first, node)
        const applied = []
        const baselines = []
        try {
          for (const edit of edits) {
            const before = getComputedStyle(node).getPropertyValue(edit.property)
            if (!current() || !sameTemplateSource(edit, node, edit.legacyRadius ? applied : undefined) || !canReplay(node, edit) ||
                !matchesBaseline(edit, node, before, edit.before)) break
            baselines.push(before)
            const entry = await apply(node, edit, current)
            if (!entry) break
            applied.push(entry)
          }
        } catch {
          // A peer can have its own layout constraints. Keep the saved intent.
        }
        if (applied.length === edits.length && current() && applied.every((entry, index) =>
          entry.before === baselines[index] && ownsDeclaration(entry) &&
            sameTemplateSource(edits[index], node, edits[index].legacyRadius ? applied : entry))) {
          applied.forEach((entry, index) => attachTemplate(edits[index], entry))
        } else {
          for (const entry of applied.reverse()) remove(entry)
        }
      }
    }

    async function restore(isCurrent, fromOriginal = false) {
      const exactNodes = fromOriginal ? original : new Map()
      // Retain exact references for hidden session-only edits across comparison.
      const groups = operations()
      const state = currentState()
      prune(groups, state)
      const definitions = new Map(pendingTextStyles().map(style => [style.name, style]))
      for (const edits of groups.values()) {
        if (!isCurrent()) return
        if (edits[0].previewHidden) continue
        if (edits[0].template) {
          await restoreTemplate(edits, isCurrent)
          continue
        }
        if (!inState(edits[0], state) || !sharedGroupValid(edits)) continue
        const groupCurrent = () => isCurrent() && (!edits[0].frameState || inState(edits[0], readFrameState()))
        let layoutNode
        if (edits[0].layout) {
          const first = edits[0]
          const exact = exactNodes.get(first.id)
          layoutNode = matchesTarget(exact?.node, exact?.target) ? exact.node :
            attached.get(first.id)?.node ?? (first.restore === 'unique' ? await resolveSavedNode(first, groupCurrent) : null)
          if (!layoutNode || !groupCurrent() || edits.some(edit => {
            if (attached.has(edit.id)) return false
            const before = getComputedStyle(layoutNode).getPropertyValue(edit.property)
            return conflicts.has(edit.id) || !canReplay(layoutNode, edit) ||
              !ui.canRestoreLayoutDeclaration(layoutNode.style, edit.property) ||
              !matchesBaseline(edit, layoutNode, before, exactNodes.get(edit.id)?.before ?? edit.before)
          })) continue
        }
        const pendingTextStyle = edits[0].pendingTextStyle ?? definitions.get(edits[0].pendingTextStyleName)
        const applied = []
        let complete = true
        for (const edit of edits) {
          if (attached.has(edit.id)) continue
          if (edit.target.mount) {
            const node = ui.componentEdits.liveNode(edit.target)
            if (!node) { complete = false; break }
            const actual = await ui.componentEdits.read(edit.target, liveRoute)
            if (ui.componentEdits.equal(actual, edit.afterState)) {
              applied.push([edit.id, { ...edit, node, liveTarget: edit.target, path: liveRoute }])
            } else if (fromOriginal && ui.componentEdits.equal(actual, edit.beforeState)) {
              const entry = await apply(node, edit, groupCurrent).catch(() => null)
              if (entry) applied.push([edit.id, entry])
              else complete = false
            } else complete = false
            break
          }
          const suspended = suspendedTracks.get(edit.id)
          const exact = exactNodes.get(edit.id) ?? suspended ?? suspendedEffects.get(edit.id)
          if (edit.restore === 'session' && (!exact || !matchesTarget(exact.node, exact.target))) {
            complete = false
            break
          }
          const exactMatch = matchesTarget(exact?.node, exact?.target)
          const node = layoutNode ?? (exactMatch ? exact.node : (edit.restore === 'unique' ? await resolveSavedNode(edit, groupCurrent) : null))
          if (conflicts.has(edit.id) || !node || gridTakeovers.get(edit.id) === node) {
            complete = false
            break
          }
          try {
            const identity = describe(node)
            const before = edit.restore === 'session'
              ? ui.buttonSize.currentSize(node, edit.target.key)
              : previewBaseline(node, edit.property)
            if (!canReplay(node, edit) || (suspended && suspended === exact && exactMatch &&
                ui.gridTrackSource(node, edit.property, originalStyleInline(node, edit.property)) !== suspended.gridSource) ||
                !matchesBaseline(edit, node, before, exactMatch ? exact.before ?? edit.before : edit.before)) {
              complete = false
              break
            }
            const replay = edit.property === 'button-size' ? { ...edit, before } :
              pendingTextStyle ? { ...edit, pendingTextStyle } : edit
            const entry = await apply(node, replay, groupCurrent)
            if (!entry || !groupCurrent() || !matchesTarget(node, identity, true) || !isAttached(edit, entry)) {
              if (sessionEntry(entry)) await removeButtonSize(entry).catch(() => false)
              else if (entry) remove(entry)
              complete = false
              break
            }
            applied.push([edit.id, entry])
          } catch {
            complete = false
            break
          }
        }
        if (!complete || !isCurrent() || !sharedGroupValid(edits)) {
          for (const [, entry] of applied.reverse()) {
            if (sessionEntry(entry)) await removeButtonSize(entry).catch(() => false)
            else remove(entry)
          }
          if (edits[0].group && isCurrent()) {
            for (const edit of [...edits].reverse()) detach(edit.id)
          }
          continue
        }
        for (const [id, entry] of applied) {
          attach(id, entry)
          original.delete(id)
          suspendedTracks.delete(id)
          suspendedEffects.delete(id)
          gridTakeovers.delete(id)
        }
        reconcileConflicts(applied.map(([, entry]) => entry))
      }
    }

    return {
      componentEntries(id) {
        return Array.from(attached).reverse().filter(([key, entry]) => sessionEntry(entry) && (!id || id === key))
          .map(([, entry]) => entry)
      },
      pendingColorFor(node) {
        const entry = Array.from(attached.values()).findLast(
          entry => entry.node === node && entry.property === 'background-color',
        )
        return entry?.pendingColor && !lostPreview(entry) ? entry.pendingColor : null
      },
      hasVerticalPaddingPreview(node) {
        return Array.from(attached.values()).some(entry =>
          entry.node === node && ui.sharedPadding.properties.includes(entry.property),
        )
      },
      hasPhysicalGapPreview(node) {
        return ui.gapAxes.some(property => inlineStacks.get(node)?.get(property)?.length)
      },
      previousFixedDistribution(node, property) {
        const stack = inlineStacks.get(node)?.get(property)
        if (!stack?.length || lostPreview(stack.at(-1))) return undefined
        return stack.findLast(entry => !ui.autoSpacing(entry.before))?.before
      },
      pendingTextStyles,
      templateSource,
      pendingTextStyleFor(node) {
        const entries = topEntries().filter(entry => entry.node === node && ui.textStyleProperties.includes(entry.property))
        const pending = entries[0]?.pendingTextStyle
        return pending && entries.length === ui.textStyleProperties.length &&
          entries.every(entry => entry.pendingTextStyle?.name === pending.name && !lostPreview(entry)) ? pending : null
      },
      get hasAttached() { return attached.size > 0 },
      get hasAttachedButtonSize() {
        return Array.from(attached.values()).some(entry => entry.property === 'button-size')
      },
      previewNode(id) {
        const edit = saved.get(id)
        const entry = attached.get(id) ?? (edit?.template
          ? templateLayers(id).find(([, layer]) => isAttached(edit, layer) && layer.node.getClientRects().length)?.[1]
          : null)
        return entry && (!edit?.frameState || inState(edit, readFrameState())) && isAttached(edit, entry) ? entry.node : null
      },
      async locateSavedNode(id, isCurrent) {
        const edit = saved.get(id)
        if (!edit || (edit.frameState && !inState(edit, readFrameState()))) return null
        if (edit.template) {
          const attached = this.previewNode(id)
          if (attached) return attached
          for (const node of templateNodes(edit)) {
            const source = savedTemplateSource(edit, node)
            if (typeof source === 'string') await sourceFingerprint(source).ready
            if (!isCurrent() || saved.get(id) !== edit) return null
            if (sameTemplateSource(edit, node)) return node
          }
          return null
        }
        const targetCurrent = () => isCurrent() && (!edit.frameState || inState(edit, readFrameState()))
        const entry = attached.get(id)
        if (entry && isAttached(edit, entry)) return entry.node
        const exact = original.get(id)
        if (exact && matchesTarget(exact.node, exact.target) &&
            (edit.restore !== 'unique' || findTarget(edit.target, exact.node) === exact.node)) return exact.node
        if (edit.restore !== 'unique') return null
        const node = await resolveSavedNode(edit, targetCurrent)
        return saved.get(id) === edit ? node : null
      },
      sourceTargets() {
        return Array.from(operations().values()).flatMap(group => group.flatMap(edit => {
          const node = this.previewNode(edit.id)
          if (!node || edit.template || edit.route !== savedRouteKey) return []
          return [{ id: edit.legacyRadius ? edit.group : edit.id, node, property: edit.property,
            expected: edit.effectSourceValue ?? edit.observed, skip: group.length > 1 }]
        }))
      },
      stageSourceApply(ids) {
        sourceEndpoints = new Map()
        if (!ids) return
        const selected = new Set(ids)
        for (const [id, entry] of attached) {
          const edit = saved.get(id)
          if (!edit?.effectsSource || !selected.has(edit.group ?? id)) continue
          if (!sourceEndpoints.has(entry.node)) sourceEndpoints.set(entry.node, new Map())
          sourceEndpoints.get(entry.node).set(entry.property, edit.effectSourceValue ?? edit.requested)
        }
      },
      rebaseApplied(ids, edits) {
        const next = new Map(edits.flatMap(physicalRadiusEdits).map(edit => [edit.id, edit]))
        const retired = new Set([...saved.values()].filter(edit => !next.has(edit.id) &&
          (ids.has(edit.id) || edit.legacyRadius && ids.has(edit.group))).map(edit => edit.id))
        const layers = [...attached]
        const lost = new Set(topEntries().filter(entry => !ownsDeclaration(entry) && !shorthandParts(entry.property)))
        const removed = []
        for (const [key, entry] of layers) {
          const id = editId(key, entry)
          if (!retired.has(id)) {
            const rebased = next.get(id)
            if (rebased?.effectAppliedBaseline !== undefined && saved.has(id)) {
              saved.set(id, rebased)
              entry.effectAppliedBaseline = rebased.effectAppliedBaseline
              entry.before = rebased.before
            }
            continue
          }
          const stack = inlineStacks.get(entry.node).get(entry.property)
          const newer = stack[stack.indexOf(entry) + 1]
          const appOwned = lost.has(stack.at(-1))
          if (newer && !appOwned && newer.prior === entry.requested && newer.priorPriority === (entry.priority ?? '')) {
            for (const field of ['prior', 'priorPriority', 'priorParts', 'priorRadius', 'hadInlineStyle']) newer[field] = entry[field]
          }
          if (sessionEntry(entry)) removed.push(entry)
          const preservedParts = new Set(shorthandParts(entry.property)?.filter(part =>
            inlineStacks.get(entry.node).get(part)?.some(layer => ownsDeclaration(layer))) ?? [])
          detach(key, appOwned, preservedParts, Boolean(newer))
        }
        for (const id of retired) {
          saved.delete(id)
          original.delete(id)
          gridTakeovers.delete(id)
          suspendedTracks.delete(id)
          suspendedEffects.delete(id)
          conflicts.delete(id)
        }
        return removed
      },
      matchesSnapshot(edits) {
        const physical = edits.flatMap(physicalRadiusEdits)
        return physical.length === saved.size && physical.every(edit => saved.get(edit.id)?.before === edit.before)
      },
      get hasSessionPreview() {
        return Array.from(attached).some(([id, entry]) => saved.get(editId(id, entry))?.restore !== 'unique')
      },
      get hasSaved() { return Boolean(this.lastSavedId) },
      get hasRecords() { return saved.size > 0 },
      get hasScopedEdits() { return hasScopedEdits() },
      get hasEffectsEdits() { return Array.from(saved.values()).some(edit => edit.effectsSource) },
      get hasGridEdits() { return Array.from(saved.values()).some(edit => edit.gridLayout || ui.gridTrackProperties.includes(edit.property)) },
      get hasTemplateEdits() { return Array.from(saved.values()).some(edit => edit.template) },
      changedBaseline(id, node) {
        const edit = saved.get(id)
        if (!edit || sessionEntry(edit)) return null
        const value = previewBaseline(node, edit.property)
        return value && value !== edit.before && value !== edit.observed
          ? { label: edit.property.replaceAll('-', ' '), value } : null
      },
      get hasUnattached() {
        const state = currentState()
        return Array.from(saved.values()).some(edit => !edit.previewHidden && (edit.template
          ? templateNodes(edit).some(node => sameTemplateSource(edit, node) !== false && !templateIndex.get(edit.id)?.has(node))
          : inState(edit, state) && !attached.has(edit.id) && !suspendedEffects.has(edit.id)))
      },
      get hasConflicts() {
        return [...conflicts].some(id => !saved.get(id)?.previewHidden) ||
          [...gridTakeovers].some(([id, node]) => node.isConnected && !saved.get(id)?.previewHidden)
      },
      get lastSavedId() {
        const edit = Array.from(saved.values()).findLast(edit => edit.route === savedRouteKey ||
          (edit.template && templateNodes(edit).some(node => sameTemplateSource(edit, node) !== false)))
        return edit?.legacyRadius || edit?.effectsSource ? edit.group : edit?.id
      },
      get needsRestore() {
        if (hasStyleConflict()) return true
        const state = currentState()
        return Array.from(operations().values()).some(edits => {
          if (edits[0].previewHidden) return false
          if (!sharedGroupValid(edits)) return edits.some(edit => attached.has(edit.id))
          if (edits[0].template) {
            return edits.some(edit => templateLayers(edit.id).some(([, entry]) =>
              !isAttached(edit, entry) || edits.some(member => conflicted(member, entry.node)))) ||
              templateNodes(edits[0]).some(node => templateCanRestore(edits, node, templateEntries(edits, node)))
          }
          return edits.some(edit => {
            const entry = attached.get(edit.id)
            if (!inState(edit, state)) return Boolean(entry)
            if (entry) return !sessionEntry(entry) && !isAttached(edit, entry)
            const suspended = suspendedTracks.get(edit.id)
            if (matchesTarget(suspended?.node, suspended?.target)) {
              return ui.gridTrackSource(suspended.node, edit.property, originalStyleInline(suspended.node, edit.property)) === suspended.gridSource
            }
            const effect = suspendedEffects.get(edit.id)
            if (matchesTarget(effect?.node, effect?.target)) return effectCanResume(effect, edit.property)
            return !conflicts.has(edit.id) && edit.restore === 'unique' &&
              candidatesFor(edit.target).some(node => gridTakeovers.get(edit.id) !== node)
          })
        })
      },
      hasEffectStateChange() {
        return topEntries().some(entry => entry.effectsSource && lostPreview(entry)) ||
          Array.from(suspendedEffects).some(([id, effect]) => effectCanResume(effect, saved.get(id).property))
      },
      hasStyleConflict,
      hasTargetClassChange(records) {
        const ids = new Set(records.filter(record => record.attributeName === 'class').map(record => record.target.id).filter(Boolean))
        return ids.size > 0 && Array.from(saved.values()).some(edit => edit.target.classFingerprint && ids.has(edit.target.id))
      },
      remember(edit, entry, peers = []) {
        saved.set(edit.id, { ...edit, route: savedRouteKey })
        if (!entry) return
        if (edit.template) for (const member of [entry, ...peers]) attachTemplate(edit, member)
        else attach(edit.id, entry)
        reconcileConflicts([entry, ...peers])
      },
      originalStyleInline,
      suspendEffectTakeovers(entries, ids) {
        reconcileConflicts(topEntries(), entries)
        for (const id of ids) conflicts.add(id)
      },
      rememberInterruptedGrid(edit, entry, owned) {
        saved.set(edit.id, { ...edit, route: savedRouteKey })
        if (owned) suspendTrack(edit.id, entry)
        else {
          if (ui.gridTrackProperties.includes(entry.property)) reconcileConflicts([entry])
          gridTakeovers.set(edit.id, entry.node)
        }
      },
      forget,
      hasUnverifiedDependentPreview(id) {
        const group = operations().get(id)
        if (!group) return false
        const members = new Set(group.map(edit => edit.id))
        const next = []
        for (const [member, edit] of [...saved].reverse()) {
          const entries = edit.template ? templateLayers(member).map(([, entry]) => entry) : [attached.get(member)].filter(Boolean)
          if (!members.has(member)) {
            for (const entry of entries) next.push({ edit, entry })
          } else if (entries.some(entry => next.some(candidate => candidate.entry.node === entry.node &&
            candidate.edit.property === edit.property && (Boolean(edit.template) !== Boolean(candidate.edit.template) ||
              edit.restore !== 'unique' || candidate.edit.restore !== 'unique')))) return true
        }
        return false
      },
      async removeOperation(id, rebased, isCurrent) {
        reconcileConflicts()
        const radiusRebase = rebased.length && (isGroupedRadius(saved.get(id)) ||
          rebased.some(edit => isGroupedRadius(saved.get(edit.id))))
        if (radiusRebase) this.showOriginal()
        if (saved.get(id)?.template && rebased.length) {
          const edit = saved.get(id)
          for (const [layer, entry] of [...attached].reverse()) {
            const peer = saved.get(entry.templateEditId)
            if (peer?.template === edit.template && peer.templateSourceFingerprint === edit.templateSourceFingerprint &&
                entry.property === edit.property) detach(layer)
          }
        }
        const removed = attached.get(id)
        if (removed && rebased.length) {
          // Unwind this declaration's later layers before removing its baseline.
          const later = Array.from(attached).slice(Array.from(attached.keys()).indexOf(id) + 1)
          for (const [member, entry] of later.reverse()) {
            if (entry.node === removed.node && entry.property === removed.property) detach(member)
          }
        }
        forget(id)
        for (const { id: member, before } of rebased) {
          const edit = saved.get(member)
          if (edit) {
            saved.set(member, { ...edit, before })
            if (radiusRebase && original.has(member)) original.get(member).before = before
          }
        }
        if (rebased.length) await restore(isCurrent, radiusRebase)
      },
      hasOperation(id) { return saved.has(id) },
      isPreviewHidden(id) { return saved.get(id)?.previewHidden === true },
      async setPreviewHidden(changes, isCurrent, comparing = false) {
        const changed = [...saved.values()].filter(edit => changes.has(edit.group ?? edit.id) &&
          Boolean(edit.previewHidden) !== changes.get(edit.group ?? edit.id))
        if (!changed.length) return
        if (!comparing) this.showOriginal()
        for (const edit of changed) saved.set(edit.id, { ...edit, previewHidden: changes.get(edit.group ?? edit.id) })
        if (!comparing) await restore(isCurrent, true)
      },
      showOriginal() {
        reconcileConflicts()
        for (const [id, entry] of Array.from(attached).reverse()) {
          detach(id)
          if (entry.templateEditId) continue
          // A named edit’s original value may depend on the app’s current styles.
          // Use the baseline we just exposed only for the same mounted node.
          const before = entry.colorToken || entry.pendingColor || entry.spacingToken || entry.textStyleToken || entry.pendingTextStyle
            ? getComputedStyle(entry.node).getPropertyValue(entry.property) : entry.before
          original.set(id, { node: entry.node, before, target: entry.liveTarget })
        }
      },
      clear,
      load,
      restore,
    }
  }
})()
