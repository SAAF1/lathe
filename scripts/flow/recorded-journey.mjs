import { renderFrames } from './render-frames.mjs'

async function mountJourney() {
  const response = await fetch('./journey.json')
  if (!response.ok) throw Error('Couldn’t load the recorded journey.')
  const journey = await response.json()
  document.title = journey.title + ' · Inspector'
  if (/\/journeys\/[0-9a-f]{64}\/$/.test(location.pathname)) {
    const back = document.querySelector('#test-coverage-link')
    const catalog = new URL('../../', location.href)
    const previous = document.referrer && new URL(document.referrer)
    if (previous && previous.origin === catalog.origin && previous.pathname === catalog.pathname) {
      catalog.search = previous.search
    }
    back.href = catalog.href
    back.hidden = false
  }
  document.querySelector('h1').textContent = journey.title
  const { runner, target, file, revision } = journey.source
  document.querySelector('#source').textContent = [runner, target, file, revision?.slice(0, 10)].filter(Boolean).join(' · ')
  const dialog = document.querySelector('dialog')
  const detailTitle = document.querySelector('#checkpoint-title')
  const detailImage = document.querySelector('#checkpoint-image')
  const evidence = document.querySelector('#evidence')
  const assertions = evidence.querySelector('ul')

  function open(frame) {
    detailTitle.textContent = frame.label
    detailImage.src = './' + frame.image
    detailImage.alt = frame.label
    assertions.replaceChildren(...frame.assertions.map(assertion => {
      const item = document.createElement('li')
      item.textContent = assertion
      return item
    }))
    evidence.hidden = !frame.assertions.length
    dialog.showModal()
  }

  const frames = new Map(journey.frames.map(frame => [frame.id, frame]))
  const group = { key: journey.id, label: journey.frames.length === 1 ? journey.frames[0].label : 'Test order',
    frames: journey.frames, baseId: journey.frames[0].id }
  const map = document.querySelector('#map')
  const track = document.querySelector('#track')
  const viewport = track.parentElement
  const gap = 64
  const count = Math.min(journey.frames.length, 4)
  const largest = Math.min(520, Math.max(...journey.frames.map(frame => frame.width)))
  const availableWidth = () => Math.min(largest,
    Math.max(220, Math.floor((viewport.clientWidth - gap * count) / count)))
  let tileWidth = availableWidth()
  const { cards, layout } = renderFrames(map, { ...journey, viewport: journey.frames[0] }, [group], open, id => {
    const frame = frames.get(id)
    const width = Math.min(tileWidth, frame.width)
    return { width, height: Math.round(width * frame.height / frame.width), preset: 'desktop', mode: 'fixed' }
  }, null, undefined, { gap, ordered: true })
  const sizeTrack = () => {
    track.style.width = Math.max(...[...cards.values()].map(card => card.x + card.width)) + 'px'
    track.style.height = Math.max(...[...cards.values()].map(card => card.y + card.labelHeight + card.height)) + 32 + 'px'
  }
  sizeTrack()
  new ResizeObserver(() => {
    const width = availableWidth()
    if (width === tileWidth) return
    tileWidth = width
    layout()
    sizeTrack()
  }).observe(viewport)
  for (const { button } of cards.values()) {
    button.removeAttribute('aria-pressed')
    button.setAttribute('aria-haspopup', 'dialog')
  }
}

mountJourney().catch(error => { document.querySelector('#import-error').textContent = error.message })
