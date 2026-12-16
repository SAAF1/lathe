"""Portable canvas packages. Only local filesystem operations; no network or dependency install."""
import json
import os
import re
import shutil
import sqlite3
import stat
import subprocess
import sys
import tempfile
import zipfile
from pathlib import Path, PurePosixPath

CAPTURE = re.compile(r'(?:map|previews|audit)\.json|frame-\d+(?:\.png|-thumb\.webp|-(?:desktop|tablet|phone)(?:-hug)?(?:-2x)?\.webp)')
FRAME_ID = re.compile(r'[a-z0-9][a-z0-9_-]{0,127}', re.I | re.ASCII)
OMIT = {'.git', 'node_modules', '.cache', '.vite', 'vite-cache', '__pycache__', '.ds_store',
        '.npmrc', '.pypirc', '.netrc', '.ssh', '.aws', '.gnupg', '.env', 'credentials.json',
        'credentials', 'secrets.json', 'secrets', 'id_rsa', 'id_ed25519', '.docker', 'paired-helper.local.json'}
SENSITIVE = re.compile(rb'-----BEGIN (?:[A-Z ]+ )?PRIVATE KEY-----|'
                       rb'(?:AKIA|ASIA)[A-Z0-9]{16}|gh[pousr]_[A-Za-z0-9]{36,}|'
                       rb'github_pat_[A-Za-z0-9_]{60,}|sk_live_[a-zA-Z0-9]{20,}')
MAX_ENTRIES = 100000
MAX_BYTES = 4 * 1024 ** 3
# Same limits the canvas server reads with: marks save up to 128 KB (MARKS_LIMITS.maxFileBytes)
# and older files may run 8 KB over (variant-marks-io.mjs), sketches.json and its pasted
# images follow sketch-store.mjs.
MAX_MARKS_BYTES = 128 * 1024 + 8 * 1024
MAX_SKETCH_BYTES = 2 * 1024 * 1024
MAX_SKETCH_ASSET_BYTES = 15 * 1024 * 1024
SKETCH_ASSET = re.compile(r'[\da-f-]{36}\.(?:png|jpg|webp|gif)', re.ASCII)

def read_json(path):
    return json.loads(path.read_bytes())

def excluded(path):
    return any(p.lower() in OMIT or p.lower().startswith('.env.') or
               p.lower().endswith(('.pem', '.key', '.p12', '.pfx', '.keystore'))
               for p in path.parts)

def safe_name(name):
    rel = PurePosixPath(name)
    if (not rel.parts or rel.is_absolute() or '..' in rel.parts or str(rel) != name
            or '\\' in name or ':' in name or '\x00' in name):
        raise ValueError('Invalid file path in package')
    return rel

def write_file(z, file, name):
    safe_name(name)
    if file.is_symlink() or not file.is_file():
        raise ValueError('Expected a regular file: ' + str(file))
    # Reject recognizable credentials even when stored under an ordinary filename.
    tail = b''
    with file.open('rb') as src, z.open(name, 'w') as dest:
        while chunk := src.read(1024 * 1024):
            if SENSITIVE.search(tail + chunk):
                raise ValueError('Possible credential in ' + str(file))
            dest.write(chunk)
            tail = chunk[-160:]

def copy_tree(z, root, dest, source=False):
    if root.is_symlink() or not root.is_dir():
        raise ValueError('Expected a directory: ' + str(root))
    if source and (root / '.git').exists():
        listing = subprocess.check_output(['git', '-C', str(root), 'ls-files', '-z', '--cached', '--others', '--exclude-standard'])
        for name in sorted(set(os.fsdecode(p) for p in listing.split(b'\0') if p)):
            rel = safe_name(name)
            if excluded(rel):
                continue
            file = root / rel
            if file.is_symlink() or not file.resolve().is_relative_to(root):
                raise ValueError('Source link cannot be packaged: ' + name)
            if file.exists():
                write_file(z, file, dest + '/' + name)
        return
    for base, dirs, files in os.walk(root):
        base = Path(base)
        dirs[:] = sorted(d for d in dirs if not excluded(Path(d)) and
                         not (source and d in ('dist', 'build', 'coverage', '.next', '.turbo')))
        if any((base / d).is_symlink() for d in dirs):
            raise ValueError('Directory links cannot be packaged: ' + str(base))
        for name in sorted(files):
            if not excluded(Path(name)):
                file = base / name
                write_file(z, file, dest + '/' + file.relative_to(root).as_posix())

def add_source(z, canvas, folder):
    ref = folder / 'source.json'
    if not ref.exists():
        return
    source = (canvas / read_json(ref)['path']).resolve(strict=True)
    preview = folder / 'preview'
    if source.is_relative_to(preview):
        ref_path = source.relative_to(canvas).as_posix()
    else:
        # Inspector proposal metadata carries machine-local paths. The editable app is in app/.
        if source.is_dir() and (source / 'proposal.json').is_file() and (source / 'app').is_dir():
            source = (source / 'app').resolve()
        ref_path = 'sources/' + folder.name
        if source.is_file():
            if excluded(Path(source.name)):
                raise ValueError('Sensitive source file is excluded')
            ref_path += '/' + source.name
            write_file(z, source, ref_path)
        else:
            copy_tree(z, source, ref_path, source=True)
    z.writestr('variants/' + folder.name + '/source.json', json.dumps({'path': ref_path}))

def valid_marks(path):
    if path.is_symlink() or not path.is_file() or path.stat().st_size > MAX_MARKS_BYTES:
        return None
    parsed = read_json(path)
    if parsed.get('version') != 1 or not isinstance(parsed.get('marks'), list) or type(parsed.get('revision')) is not int or parsed['revision'] < 0:
        return None
    return parsed

def export_review_extras(z, canvas, map_ids):
    # Official-screen feedback: screens/<frameId>/marks.json (official-screen-marks.mjs).
    # Guardrail: see docs/decisions/official-screen-feedback.md
    screens = canvas / 'screens'
    if screens.is_symlink():
        raise ValueError('Unexpected official screen feedback link')
    if screens.is_dir():
        for folder in sorted(screens.iterdir()):
            if not FRAME_ID.fullmatch(folder.name):
                continue
            marks = folder / 'marks.json'
            if folder.is_symlink() or marks.is_symlink():
                raise ValueError('Unexpected official screen marks link')
            if marks.exists():
                parsed_marks = valid_marks(marks)
                if parsed_marks is None:
                    raise ValueError('Invalid official screen marks: ' + folder.name)
                if folder.name not in map_ids and not isinstance(parsed_marks.get('detached'), dict):
                    raise ValueError('Official screen feedback names a screen missing from the packaged map: ' + folder.name)
                write_file(z, marks, 'screens/' + folder.name + '/marks.json')
    # Canvas drawings and the pasted images they show. Unreferenced images stay behind.
    sketches = canvas / 'sketches.json'
    if sketches.is_symlink():
        raise ValueError('Unexpected sketch link')
    if not sketches.exists():
        return
    if not sketches.is_file() or sketches.stat().st_size > MAX_SKETCH_BYTES:
        raise ValueError('Invalid saved sketches')
    write_file(z, sketches, 'sketches.json')
    assets = canvas / 'sketch-assets'
    if assets.is_symlink():
        raise ValueError('Unexpected sketch image link')
    for name in sorted(sketch_assets(read_json(sketches))):
        image = assets / name
        if image.is_symlink():
            raise ValueError('Unexpected sketch image link')
        if image.is_file():
            if image.stat().st_size > MAX_SKETCH_ASSET_BYTES:
                raise ValueError('Sketch image exceeds size limit: ' + name)
            write_file(z, image, 'sketch-assets/' + name)

def sketch_assets(document):
    if (not isinstance(document, dict) or document.get('version') != 1 or type(document.get('revision')) is not int
            or document['revision'] < 0 or not isinstance(document.get('objects'), list) or len(document['objects']) > 5000):
        raise ValueError('Unknown sketch format')
    names = set()
    for item in document['objects']:
        if isinstance(item, dict) and item.get('kind') == 'image':
            if not isinstance(item.get('asset'), str) or not SKETCH_ASSET.fullmatch(item['asset']):
                raise ValueError('Invalid sketch image reference')
            names.add(item['asset'])
    return names

def frame_stores(folder, frame):
    if frame.get('steps', []) == []:
        return [(frame['id'], frame, folder)]
    steps = frame['steps']
    if not isinstance(steps, list) or not steps:
        raise ValueError('Expected an ordered list of flow steps')
    stores = []
    keys = set()
    for step in steps:
        key = step['key']
        if not FRAME_ID.fullmatch(key) or key.lower() in keys:
            raise ValueError('Invalid or duplicate flow step')
        keys.add(key.lower())
        stores.append((frame['id'] + '~' + key, step, folder / 'steps' / key))
    return stores

def gathered(frame):
    # Gathered sections point at mapped screens and have no built preview.
    # Guardrail: see docs/decisions/gathered-live-screens.md
    steps = frame.get('steps')
    return isinstance(steps, list) and bool(steps) and all(isinstance(s, dict) and isinstance(s.get('sourceFrame'), str) for s in steps)

def saved_edits(folder):
    database = folder / 'edits.sqlite'
    if database.exists():
        if database.is_symlink():
            raise ValueError('Unexpected variant journal link')
        # Read a committed snapshot while a live preview may still be saving.
        uri = database.as_uri() + '?mode=ro'
        connection = sqlite3.connect(uri, uri=True)
        try:
            row = connection.execute('SELECT body FROM journal WHERE id = 1').fetchone()
            if row:
                return json.loads(row[0])
        finally:
            connection.close()
    portable = folder / 'edits.json'
    return read_json(portable) if portable.is_file() else None

def portable_original_edits(canvas, supplied):
    baseline = read_json(canvas / 'inspector-state.json') if (canvas / 'inspector-state.json').is_file() else None
    paired = canvas / 'paired-helper.local.json'
    if paired.is_file():
        ref = read_json(paired)
        if not re.fullmatch(r'[a-fA-F0-9-]{36}', ref['id']):
            raise ValueError('Unknown paired canvas identity')
        state = Path(ref['state'])
        binding = read_json(state / 'bindings.json').get(ref['origin'])
        if not binding or binding['id'] != ref['id']:
            raise ValueError('Canvas helper binding changed')
        journal_file = state / (ref['id'] + '-changes.json')
        journal = read_json(journal_file) if journal_file.exists() else {'version': 2, 'binding': binding, 'revision': 0, 'edits': []}
        if journal.get('version') != 2 or any(journal['binding'].get(k) != binding[k] for k in ('id','origin','source')):
            raise ValueError('Unknown paired canvas journal')
        registrations = {}
        for kind in ('colors', 'spacing', 'font-families', 'text-styles', 'button-size'):
            path = state / (ref['id'] + '-' + kind + '.json')
            if path.exists():
                registrations[kind] = read_json(path)
        current = {'version': 1, 'revision': journal['revision'], 'edits': journal['edits'],
                   'textStyleDefinitions': journal.get('textStyleDefinitions', []), 'registrations': registrations}
    else:
        current = saved_edits(canvas)
    if supplied:
        provided = read_json(Path(supplied))
        if current and provided != baseline and provided != current:
            raise ValueError('Supplied edits differ from the saved canvas. Reconcile the two histories before exporting.')
        return current or provided
    return current if current is not None else baseline

def export(directory, output, app, inspector_state=None):
    canvas, app = Path(directory).resolve(strict=True), Path(app).resolve(strict=True)
    output = Path(output).absolute()
    if not (app / 'index.html').is_file() or read_json(canvas / 'canvas-project.json')['version'] != 1:
        raise ValueError('Expected a saved canvas and a built original app')
    inspector_state = portable_original_edits(canvas, inspector_state)
    if output.is_relative_to(app) or output.is_relative_to(canvas):
        raise ValueError('Choose an archive destination outside the app and canvas')
    with tempfile.NamedTemporaryFile(dir=output.parent) as temp:
        with zipfile.ZipFile(temp.name, 'w', compression=zipfile.ZIP_DEFLATED, compresslevel=5) as z:
            z.writestr('package.json', json.dumps({'format': 'localhost-inspector-canvas', 'version': 1}))
            write_file(z, canvas / 'canvas-project.json', 'canvas-project.json')
            if inspector_state:
                encoded = json.dumps(inspector_state).encode('utf8')
                if SENSITIVE.search(encoded):
                    raise ValueError('Possible credential in Inspector edits')
                z.writestr('inspector-state.json', encoded)
            folders = sorted(f for f in (canvas / 'variants').iterdir() if FRAME_ID.fullmatch(f.name))
            registered = {id for f in folders for id, _, _ in frame_stores(f, read_json(f / 'frame.json'))}
            mapped = read_json(canvas / 'map.json')
            map_ids = {f.get('id') for f in mapped['frames']} if isinstance(mapped.get('frames'), list) else set()
            if any(v['id'] not in registered for v in mapped.get('variants', [])):
                raise ValueError('Save the preview files for every linked variant before exporting')
            for v in mapped.get('variants', []):
                v.pop('origin', None)
            z.writestr('map.json', json.dumps(mapped))
            for file in sorted(canvas.iterdir()):
                if file.name != 'map.json' and CAPTURE.fullmatch(file.name):
                    write_file(z, file, file.name)
            sections_dir = canvas / 'sections'
            if sections_dir.is_symlink():
                raise ValueError('Unexpected sections directory link')
            if sections_dir.is_dir():
                for sec in sorted(sections_dir.iterdir()):
                    if sec.suffix == '.md' or sec.name == 'queue-state.json':
                        write_file(z, sec, 'sections/' + sec.name)
            responses = {}
            activity_file = canvas / 'variant-activity.sqlite'
            if activity_file.is_symlink():
                raise ValueError('Unexpected canvas activity link')
            if activity_file.exists():
                with sqlite3.connect(activity_file.as_uri() + '?mode=ro', uri=True) as db:
                    if db.execute("SELECT 1 FROM sqlite_master WHERE name = 'responses'").fetchone():
                        responses = dict(db.execute('SELECT id, at FROM responses'))
            for folder in folders:
                if (folder / 'frame.json').is_symlink():
                    raise ValueError('Unexpected variant metadata link')
                frame = read_json(folder / 'frame.json')
                if frame['id'] != folder.name:
                    raise ValueError('Invalid saved frame ID')
                if gathered(frame) and any(step['sourceFrame'] not in map_ids for step in frame['steps']):
                    raise ValueError('Gathered screen is missing from the packaged map')
                prefix = 'variants/' + folder.name
                for id, entry, store in frame_stores(folder, frame):
                    if id in responses:
                        entry['respondedAt'] = responses[id]
                    if store.is_symlink() or (folder / 'steps').is_symlink():
                        raise ValueError('Unexpected journal directory link')
                    edits = saved_edits(store)
                    if edits is not None:
                        z.writestr((store.relative_to(canvas) / 'edits.json').as_posix(), json.dumps(edits))
                    context = store / 'context.md'
                    if context.is_symlink():
                        raise ValueError('Unexpected variant context link')
                    if context.exists():
                        write_file(z, context, (store.relative_to(canvas) / 'context.md').as_posix())
                    marks = store / 'marks.json'
                    if marks.is_symlink():
                        raise ValueError('Unexpected variant marks link')
                    if marks.exists():
                        write_file(z, marks, (store.relative_to(canvas) / 'marks.json').as_posix())
                if frame.get('steps'):
                    flow_context = folder / 'context.md'
                    if flow_context.is_symlink():
                        raise ValueError('Unexpected flow context link')
                    if flow_context.exists():
                        write_file(z, flow_context, prefix + '/context.md')
                data = json.dumps(frame).encode('utf8')
                if SENSITIVE.search(data):
                    raise ValueError('Possible credential in frame metadata')
                z.writestr(prefix + '/frame.json', data)
                if not (gathered(frame) and not (folder / 'preview').exists()):
                    copy_tree(z, folder / 'preview', prefix + '/preview')
                add_source(z, canvas, folder)
            export_review_extras(z, canvas, map_ids)
            copy_tree(z, app, 'original')
        os.link(temp.name, output)  # publish once; keep an existing archive intact

def unpack(archive, destination):
    target = Path(destination).absolute()
    if target.exists():
        raise ValueError('Choose a new destination directory')
    with tempfile.TemporaryDirectory(dir=target.parent) as staging:
        root = Path(staging) / 'canvas'
        root.mkdir()
        with zipfile.ZipFile(archive) as z:
            entries = z.infolist()
            if len(entries) > MAX_ENTRIES or sum(e.file_size for e in entries) > MAX_BYTES:
                raise ValueError('Archive exceeds local import limits')
            names = set()
            for entry in entries:
                rel = safe_name(entry.filename)
                folded = str(rel).casefold()
                if folded in names or stat.S_ISLNK(entry.external_attr >> 16) or excluded(rel):
                    raise ValueError('Unsafe or duplicate package entry: ' + str(rel))
                names.add(folded)
                if not (rel.parts[0] in {'variants', 'original', 'sources', 'sections', 'screens', 'sketch-assets'} or
                        str(rel) in ('package.json', 'canvas-project.json', 'inspector-state.json', 'sketches.json') or CAPTURE.fullmatch(str(rel))):
                    raise ValueError('Unexpected package file: ' + str(rel))
                if rel.parts[0] == 'sections' and (len(rel.parts) != 2 or not (rel.name.endswith('.md') or rel.name == 'queue-state.json')):
                    raise ValueError('Invalid section doc path: ' + str(rel))
                if rel.parts[0] == 'screens' and (len(rel.parts) != 3 or not FRAME_ID.fullmatch(rel.parts[1]) or rel.name != 'marks.json'):
                    raise ValueError('Invalid official screen feedback path: ' + str(rel))
                if rel.parts[0] == 'sketch-assets' and (len(rel.parts) != 2 or not SKETCH_ASSET.fullmatch(rel.name)):
                    raise ValueError('Invalid sketch image path: ' + str(rel))
                limit = {'screens': MAX_MARKS_BYTES, 'sketch-assets': MAX_SKETCH_ASSET_BYTES, 'sketches.json': MAX_SKETCH_BYTES}.get(rel.parts[0])
                if limit and entry.file_size > limit:
                    raise ValueError('Package file exceeds size limit: ' + str(rel))
                path = root / rel
                path.parent.mkdir(parents=True, exist_ok=True)
                with z.open(entry) as src, path.open('xb') as dest:
                    shutil.copyfileobj(src, dest)
        if read_json(root / 'package.json') != {'format': 'localhost-inspector-canvas', 'version': 1}:
            raise ValueError('Unknown canvas package')
        if read_json(root / 'canvas-project.json')['version'] != 1 or not (root / 'original/index.html').is_file():
            raise ValueError('Incomplete canvas package')
        variant_dir = root / 'variants'
        variant_dir.mkdir(exist_ok=True)
        registered = set()
        mapped = read_json(root / 'map.json')
        map_ids = {f.get('id') for f in mapped['frames']} if isinstance(mapped.get('frames'), list) else set()
        for frame in variant_dir.iterdir():
            record = read_json(frame / 'frame.json') if FRAME_ID.fullmatch(frame.name) else {}
            if record.get('id') != frame.name or not ((frame / 'preview/index.html').is_file() or gathered(record)):
                raise ValueError('Invalid packaged variant')
            if gathered(record) and any(step['sourceFrame'] not in map_ids for step in record['steps']):
                raise ValueError('Gathered screen is missing from the packaged map')
            for id, _, store in frame_stores(frame, read_json(frame / 'frame.json')):
                registered.add(id)
                store.mkdir(parents=True, exist_ok=True)
                if (store / 'edits.sqlite').exists():
                    raise ValueError('Expected a portable JSON variant journal')
                if (store / 'edits.json').exists():
                    edits = read_json(store / 'edits.json')
                    if edits.get('version') != 1 or not isinstance(edits.get('edits'), list) or type(edits.get('revision')) is not int or edits['revision'] < 0:
                        raise ValueError('Unknown variant edit format')
                context = store / 'context.md'
                if context.exists():
                    if context.is_symlink() or not context.is_file() or context.stat().st_size > 16384:
                        raise ValueError('Invalid packaged variant context')
                    context.read_text('utf8')
                marks = store / 'marks.json'
                if marks.exists() and valid_marks(marks) is None:
                    raise ValueError('Invalid packaged variant marks')
            if (frame / 'context.md').exists():
                fc = frame / 'context.md'
                if fc.is_symlink() or not fc.is_file() or fc.stat().st_size > 16384:
                    raise ValueError('Invalid packaged flow context')
                fc.read_text('utf8')
            if (frame / 'source.json').exists():
                source = safe_name(read_json(frame / 'source.json')['path'])
                if not (root / source).exists():
                    raise ValueError('Missing packaged editable source')
        sections_dir = root / 'sections'
        if sections_dir.exists():
            for sec in sections_dir.iterdir():
                if sec.is_symlink() or not sec.is_file():
                    raise ValueError('Invalid packaged section doc')
                if sec.name == 'queue-state.json':
                    if sec.stat().st_size > 65536:
                        raise ValueError('Invalid packaged queue state')
                    parsed_queue = read_json(sec)
                    if parsed_queue.get('version') != 1 or not isinstance(parsed_queue.get('sections'), dict):
                        raise ValueError('Unknown queue state format')
                elif sec.suffix != '.md' or sec.stat().st_size > 8192:
                    raise ValueError('Invalid packaged section doc')
                else:
                    sec.read_text('utf8')
        if not isinstance(mapped['frames'], list) or any(v['id'] not in registered for v in mapped.get('variants', [])):
            raise ValueError('Missing packaged canvas frame')
        screens_dir = root / 'screens'
        if screens_dir.exists():
            for folder in screens_dir.iterdir():
                parsed_marks = valid_marks(folder / 'marks.json')
                if parsed_marks is None:
                    raise ValueError('Invalid packaged official screen marks')
                # A screen's feedback names a packaged map screen, or was kept detached by a refresh.
                if folder.name not in map_ids and not isinstance(parsed_marks.get('detached'), dict):
                    raise ValueError('Official screen feedback names a screen missing from the packaged map')
        if (root / 'sketch-assets').exists() and not (root / 'sketches.json').exists():
            raise ValueError('Sketch images without sketches.json')
        if (root / 'sketches.json').exists():
            # The canvas server checks every sketch field on read; here the shape and image references.
            sketch_assets(read_json(root / 'sketches.json'))
        root.rename(target)

if __name__ == '__main__':
    cmd, *args = sys.argv[1:]
    if cmd == 'export':
        export(*args)
    elif cmd == 'import':
        unpack(*args)
    else:
        sys.exit('Expected export or import')
