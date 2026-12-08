// Browser code of the specimen page (after COMPONENTS and the shared runtime). One component shows
// a Variant × State grid with a Size strip; a family composes its standard compound shape, such
// as Card > CardHeader(CardTitle + CardDescription) + CardContent + CardFooter. Parts that need a
// parent and cannot be composed safely render nothing, and the page reports itself empty so the
// sheet shows a clean No preview card. The page measures a max-content root and posts
// { frameKey, width, height } to the sheet, which sizes the frame to fit with no scrollbars.
export const specimenPage = String.raw`
const h = React.createElement;
const STATEFUL = /Button|Toggle|Input|Textarea|Checkbox|Switch|Radio|Slider|Trigger/;
const TEXT_INPUT = /Textarea|(?:^|[a-z])Input$/;
const VOID = /Separator|Divider|Input|Textarea|Slider|Switch|Checkbox|Progress|Skeleton|Image|Icon|Spinner|Toaster|Sonner|Calendar|RadioGroupItem|Indicator|Thumb|Track|Value$|Avatar$/;
const TEXTUAL = /Button|Badge|Label|Chip|Tab|Link|Title|Description|Trigger|Caption|Head|Cell|Kbd|Toggle/;
const WIDE = /Separator|Divider|Progress|Slider|Skeleton|Input|Textarea/;
const OVERLAY = /Dialog|Sheet|Drawer|Popover|Menu|Tooltip|HoverCard|Select|Command|Context|Navigation|Form|Sidebar|Carousel|Chart/;
const caption = { fontSize: 10, lineHeight: '14px', color: '#6b7280', fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace', whiteSpace: 'nowrap' };
const frameKey = new URLSearchParams(location.hash.slice(1)).get('li-frame');

function statesFor(comp) {
  if (/OTP/i.test(comp.name)) return [['Default', {}]];
  if (TEXT_INPUT.test(comp.name)) {
    return [
      ['Default', { placeholder: 'Placeholder' }],
      ['Filled', { defaultValue: 'Sample text' }],
      ['Disabled', { placeholder: 'Disabled', disabled: true }],
      ['Invalid', { defaultValue: 'Invalid value', 'aria-invalid': true }],
    ];
  }
  if (/Checkbox/.test(comp.name)) {
    return [
      ['Default', {}],
      ['Checked', { defaultChecked: true }],
      ['Disabled', { disabled: true }],
      ['Invalid', { 'aria-invalid': true }],
    ];
  }
  if (/Switch/.test(comp.name)) {
    return [
      ['Default', {}],
      ['Checked', { defaultChecked: true }],
      ['Disabled', { disabled: true }],
      ['Checked · disabled', { defaultChecked: true, disabled: true }],
    ];
  }
  if (STATEFUL.test(comp.name)) return [['Default', {}], ['Disabled', { disabled: true }]];
  return [['Default', {}]];
}

// Name text goes only into parts that take text: never into a separator, input or other void part.
function textFor(comp) {
  return !VOID.test(comp.name) && (comp.hasChildren || TEXTUAL.test(comp.name)) ? comp.name : undefined;
}

function cell(label, element, wide = false, extra = {}) {
  const width = typeof wide === 'number' ? wide : wide ? 200 : undefined;
  return h('div', { key: label, 'data-li-specimen-case': label, ...extra, style: { display: 'flex', alignItems: 'center', minHeight: 20 } },
    h('div', { 'data-li-specimen-body': 'true', style: width ? { width } : undefined }, h(CardBoundary, { quiet: true }, element)));
}

// An icon-sized case gets a one-character glyph so the real square size is not overflowed by a name.
function caseCell(comp, Target, props, label, wideWidth) {
  const text = textFor(comp) === undefined ? undefined : /icon/i.test(label) ? '+' : comp.name;
  const wide = wideWidth ?? WIDE.test(comp.name);
  return cell(label, text === undefined ? h(Target, props) : h(Target, props, text), wide);
}

// Rows: default plus each value of the variant axis. Columns: deterministic HTML/ARIA states. Other axes, such as size, form strips below.
function VariantGrid({ comp, Target }) {
  const axisOf = item => item.label === 'default' ? null : item.label.split('=')[0];
  const axes = [...new Set(comp.cases.map(axisOf).filter(Boolean))];
  const rowAxis = axes.includes('variant') ? 'variant' : axes.find(axis => axis !== 'size');
  const base = comp.cases.find(item => item.label === 'default') ?? comp.cases[0];
  const states = statesFor(comp);
  if (!axes.length && states.length <= 1) return caseCell(comp, Target, base.props, base.label);
  const wideWidth = WIDE.test(comp.name) && states.length > 2 ? 148 : undefined;
  if (!axes.length) {
    return h('div', { 'data-li-specimen-grid': 'true', style: { display: 'grid', gridTemplateColumns: 'auto'.repeat(states.length).replace(/auto/g, 'auto ').trim(), alignItems: 'center', columnGap: 16, rowGap: 8 } },
      ...states.map(([state]) => h('span', { key: state, style: caption }, state)),
      ...states.map(([state, props]) => caseCell(comp, Target, { ...base.props, ...props }, state === 'Default' ? base.label : state.toLowerCase(), wideWidth)));
  }
  const rows = [base, ...comp.cases.filter(item => rowAxis && axisOf(item) === rowAxis)];
  const grid = h('div', { 'data-li-specimen-grid': 'true', style: { display: 'grid', gridTemplateColumns: 'auto' + ' auto'.repeat(states.length), alignItems: 'center', columnGap: 20, rowGap: 10 } },
    h('span', { key: 'corner' }), ...states.map(([state]) => h('span', { key: state, style: caption }, state)),
    ...rows.flatMap(item => [
      h('span', { key: item.label + ':label', style: caption }, item.label === 'default' ? 'default' : item.label.split('=')[1]),
      ...states.map(([state, props]) => caseCell(comp, Target, { ...item.props, ...props }, state === 'Default' ? item.label : item.label + ' · ' + state.toLowerCase(), wideWidth)),
    ]));
  const strips = axes.filter(axis => axis !== rowAxis).map(axis => h('div', { key: axis, 'data-li-specimen-strip': axis, style: { display: 'flex', flexDirection: 'column', gap: 6 } },
    h('span', { style: caption }, axis),
    h('div', { style: { display: 'flex', alignItems: 'flex-end', gap: 16 } },
      comp.cases.filter(item => axisOf(item) === axis).map(item => h('div', { key: item.label, style: { display: 'flex', flexDirection: 'column', alignItems: 'flex-start', gap: 4 } },
        caseCell(comp, Target, item.props, item.label), h('span', { style: caption }, item.label.split('=')[1]))))));
  return h('div', { style: { display: 'flex', flexDirection: 'column', gap: 16 } }, grid, ...strips);
}

// Standard compound shapes, composed only from parts the module really exports.
function compose(root, mod, rootProps = null, familyComps = []) {
  const has = name => isComponent(mod[root + name]);
  const part = (name, props, ...children) => has(name) ? h(mod[root + name], props, ...children) : null;
  const Root = (props, ...children) => h(mod[root], rootProps ? { ...props, ...rootProps } : props, ...children);
  const text = value => h('p', { style: { margin: 0 } }, value);
  if (has('List') && has('Trigger') && has('Content') && !/Navigation|Menu/.test(root)) {
    return h('div', { style: { width: 320 } }, Root({ defaultValue: 'a' },
      part('List', null,
        part('Trigger', { value: 'a' }, 'Account'),
        part('Trigger', { value: 'b' }, 'Password'),
        part('Trigger', { value: 'c', disabled: true }, 'Disabled')),
      part('Content', { value: 'a' }, text('Tab content'))));
  }
  if (has('Header') && has('Row') && has('Cell')) {
    return h('div', { style: { width: 320 } }, Root(null, part('Header', null, part('Row', null, part('Head', null, 'Name'), part('Head', null, 'Status'))),
      part('Body', null, ['Alpha', 'Beta'].map(name => part('Row', { key: name }, part('Cell', null, name), part('Cell', null, 'Active'))))));
  }
  if (has('Input') && has('List') && has('Item')) {
    const items = [part('Item', { key: 'a' }, 'Calendar'), part('Item', { key: 'b' }, 'Settings')];
    return h('div', { style: { width: 300 } }, Root(null, part('Input', { placeholder: 'Search…' }), part('List', null, has('Group') ? part('Group', { heading: 'Suggestions' }, items) : items)));
  }
  if (/Select/.test(root) && has('Trigger') && has('Value')) {
    const triggerComp = familyComps.find(item => item.name === root + 'Trigger');
    const triggerCases = triggerComp?.cases?.length ? triggerComp.cases : [{ label: 'default', props: {} }];
    const states = [['Default', {}], ['Disabled', { disabled: true }], ['Invalid', { 'aria-invalid': true }]];
    const renderTrigger = (caseProps, stateProps, key) => h('div', { key, 'data-li-specimen-case': key },
      Root(null, part('Trigger', { style: { width: 168 }, ...caseProps, ...stateProps }, part('Value', { placeholder: 'Select an option' }))));
    if (triggerCases.length === 1) {
      return h('div', { style: { display: 'grid', gridTemplateColumns: 'auto auto auto', alignItems: 'center', columnGap: 14, rowGap: 8 } },
        ...states.map(([state]) => h('span', { key: state, style: caption }, state)),
        ...states.map(([state, props]) => renderTrigger(triggerCases[0].props, props, state === 'Default' ? 'default' : state.toLowerCase())));
    }
    return h('div', { style: { display: 'grid', gridTemplateColumns: 'auto auto auto auto', alignItems: 'center', columnGap: 14, rowGap: 10 } },
      h('span', { key: 'corner' }), ...states.map(([state]) => h('span', { key: state, style: caption }, state)),
      ...triggerCases.flatMap(item => [
        h('span', { key: item.label + ':label', style: caption }, item.label === 'default' ? 'default' : item.label.split('=')[1] ?? item.label),
        ...states.map(([state, props]) => renderTrigger(item.props, props, state === 'Default' ? item.label : item.label + ' · ' + state.toLowerCase())),
      ]));
  }
  if (/Radio/.test(root) && has('Item')) {
    return Root({ defaultValue: 'a', style: { display: 'flex', alignItems: 'center', gap: 12 } },
      part('Item', { value: 'a', 'aria-label': 'Selected' }),
      part('Item', { value: 'b', 'aria-label': 'Unselected' }),
      part('Item', { value: 'c', disabled: true, 'aria-label': 'Disabled' }));
  }
  if (/Accordion/.test(root) && has('Item') && has('Trigger') && has('Content')) {
    return h('div', { style: { width: 300 } }, Root({ type: 'single', collapsible: true, defaultValue: 'a' },
      part('Item', { value: 'a' }, part('Trigger', null, 'Is it accessible?'), part('Content', null, 'Yes.'))));
  }
  if (has('List') && has('Item') && has('Link')) {
    return Root(null, part('List', null, part('Item', null, part('Link', { href: '#' }, 'Home')), part('Separator'), part('Item', null, has('Page') ? part('Page', null, 'Settings') : 'Settings')));
  }
  if (has('Fallback')) return Root(null, part('Fallback', null, 'AB'));
  if (!OVERLAY.test(root) && (has('Title') || has('Content') || has('Header'))) {
    const heading = [part('Title', { key: 't' }, root + ' title'), part('Description', { key: 'd' }, 'A short supporting description.')];
    return h('div', { style: { width: 320 } }, Root(null, has('Header') ? part('Header', null, heading) : heading,
      part('Content', null, text('Content goes here.')), part('Footer', null, text('Footer'))));
  }
  return null;
}

function chosen(params) {
  const named = COMPONENTS.find(item => item.source === params.get('source') && item.name === params.get('name'));
  return named ? { named, parts: params.get('parts') === '1' } : null;
}

let lastSize = '';
function postSize(empty = false) {
  const main = document.querySelector('[data-li-specimen]');
  if (!main || parent === window) return;
  const box = main.getBoundingClientRect();
  const width = Math.ceil(Math.max(box.width, main.scrollWidth)), height = Math.ceil(Math.max(box.height, main.scrollHeight));
  const key = width + 'x' + height + (empty ? ' empty' : '');
  if (key === lastSize) return;
  lastSize = key;
  // Only a size crosses origins; the sheet matches it to the frame that sent it.
  parent.postMessage({ type: 'inspector-specimen-size', frameKey, width, height, empty }, '*');
}

function Specimen() {
  const params = new URLSearchParams(location.search);
  const choice = chosen(params);
  const source = choice?.named.source;
  const [loaded, setLoaded] = useState(source ? null : { error: 'This component is not in the component matrix.' });

  useEffect(() => {
    if (!source) return;
    import(/* @vite-ignore */ '/' + source.replace(/^\/+/, ''))
      .then(mod => setLoaded({ mod }), error => setLoaded({ error: String(error?.message || error) }));
  }, []);

  useEffect(() => {
    if (!loaded) return;
    const main = document.querySelector('[data-li-specimen]');
    requestAnimationFrame(() => requestAnimationFrame(() => {
      // Parts that draw nothing on their own, such as a Radix root, leave no empty slot.
      for (const node of document.querySelectorAll('[data-li-specimen-body]')) {
        const box = node.getBoundingClientRect();
        if ((!box.width || !box.height) && !node.closest('[data-li-specimen-grid]')) node.parentElement.hidden = true;
      }
      const drawn = [...document.querySelectorAll('[data-li-specimen-body]')].filter(node => {
        const box = node.getBoundingClientRect();
        return box.width && box.height && !node.parentElement.hidden;
      }).length;
      window.__liSpecimenReady = { name: params.get('name'), cases: drawn, contextOnly: 0, error: loaded.error ?? null, empty: !drawn };
      if (!drawn) { postSize(true); return; }
      new ResizeObserver(() => postSize()).observe(main);
      document.fonts?.ready.then(() => postSize());
      postSize();
    }));
  }, [loaded]);

  const Target = loaded?.mod?.[choice?.named.name];
  let body = 'Loading…';
  if (loaded && (loaded.error || !isComponent(Target))) {
    body = h('span', { 'data-li-specimen-error': 'true', style: { fontSize: 11, color: '#b91c1c' } }, loaded.error || params.get('name') + ' is not exported.');
  } else if (loaded) {
    const familyComps = COMPONENTS.filter(item => item.source === choice.named.source);
    const baseCases = choice.named.cases?.length ? choice.named.cases : [{ label: 'default', props: {} }];
    const hasVariants = baseCases.some(item => item.label !== 'default');
    const composed = choice.parts && compose(choice.named.name, loaded.mod, baseCases[0].props, familyComps);
    if (composed && hasVariants) {
      const variants = baseCases.filter((item, index) => index === 0 || item.label !== 'default');
      body = h('div', { 'data-li-specimen-composed': choice.named.name, 'data-li-specimen-grid': 'true', style: { display: 'flex', flexDirection: 'column', gap: 12 } },
        variants.map(item => h('div', { key: item.label, style: { display: 'flex', flexDirection: 'column', gap: 4 } },
          h('span', { style: caption }, item.label === 'default' ? 'default' : item.label.split('=')[1] ?? item.label),
          cell(item.label, compose(choice.named.name, loaded.mod, item.props, familyComps)))));
    } else {
      body = composed ? cell(choice.named.name, composed, false, { 'data-li-specimen-composed': choice.named.name })
        : h(VariantGrid, { comp: choice.named, Target });
    }
  }
  return h('main', {
    'data-li-specimen': params.get('name') ?? '',
    style: { display: 'block', width: 'max-content', padding: 16, boxSizing: 'border-box' },
  }, body);
}

document.documentElement.style.background = 'transparent';
document.documentElement.style.overflow = 'hidden';
document.body.style.margin = '0';
createRoot(document.getElementById('li-specimen-root')).render(h(Specimen));
`
