const labels = {
  flow: 'Flow',
  'single-checkpoint': 'Single checkpoint',
  'not-run': 'Not run',
  failed: 'Failed',
  timedOut: 'Timed out',
  timeout: 'Timed out',
  'multiple-attempts': 'Multiple attempts',
  'no-checkpoints': 'No checkpoints',
  unimportable: 'Import error',
}

function statusName(status) {
  return labels[status] ?? status[0].toUpperCase() + status.slice(1)
}

async function mount() {
  const response = await fetch('./suite.json')
  if (!response.ok) throw Error('Couldn’t load test coverage.')
  const suite = await response.json()
  const summary = document.querySelector('#summary')
  const search = document.querySelector('input[type="search"]')
  const coverage = document.querySelector('#coverage')
  const target = document.querySelector('#target')
  const visible = document.querySelector('#visible-count')
  const body = document.querySelector('tbody')
  summary.textContent = [suite.rows.length + ' discovered',
    ...Object.entries(suite.totals).map(([key, count]) => count + ' ' + statusName(key).toLowerCase())].join(' · ')
  for (const key of Object.keys(suite.totals)) coverage.add(new Option(statusName(key), key))
  for (const key of new Set(suite.rows.map(row => row.target))) target.add(new Option(key, key))
  const params = new URLSearchParams(location.search)
  search.value = params.get('q') ?? ''
  for (const select of [coverage, target]) {
    const value = params.get(select.id)
    if ([...select.options].some(option => option.value === value)) select.value = value
  }

  function render() {
    const query = search.value.trim().toLowerCase()
    const filtered = suite.rows.filter(row => (!coverage.value || row.status === coverage.value) &&
      (!target.value || row.target === target.value) && (row.title + ' ' + row.file).toLowerCase().includes(query))
    visible.textContent = filtered.length + ' of ' + suite.rows.length + ' tests'
    body.replaceChildren(...filtered.map(row => {
      const line = document.createElement('tr')
      const test = line.insertCell()
      if (row.journey) {
        const link = document.createElement('a')
        link.href = './journeys/' + row.journey + '/'
        link.textContent = row.title
        test.append(link)
      } else test.textContent = row.title
      const path = document.createElement('small')
      path.textContent = row.file
      test.append(path)
      line.insertCell().textContent = row.target
      const coverageCell = line.insertCell()
      coverageCell.textContent = statusName(row.status) + (row.reason ? ' · ' + row.reason : '')
      if (row.journey && row.assertionsAfterLastCapture) {
        const extra = document.createElement('small')
        extra.textContent = row.assertionsAfterLastCapture + (row.assertionsAfterLastCapture === 1 ? ' assertion' : ' assertions') + ' after final capture'
        coverageCell.append(extra)
      }
      line.insertCell().textContent = row.checkpoints || '—'
      return line
    }))
  }
  search.addEventListener('input', render)
  coverage.addEventListener('change', render)
  target.addEventListener('change', render)
  render()
}

mount().catch(error => { document.querySelector('#visible-count').textContent = error.message })
