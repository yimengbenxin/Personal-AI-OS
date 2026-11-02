"""Read-only: does the cold tier hold a verifiable copy of every item the reset would delete?

The only cold mapping in the product is ColdStorage's: a hot record <storage root>/<namespace>/<key>
(storage.ts directory()/filename()) moves into a content-addressed <pack>.l5pack, indexed as
locations(namespace,key,pack,size,hash) and packs(key,size) in <storage root>/cold.sqlite
(cold-storage.ts move()). Anything else (SQLite stores, Hermes files, PostgreSQL rows, whole mixed
files) has no cold mapping by construction and is a gap. Nothing here writes product data.
"""
from contextlib import ExitStack, closing
import gzip
import hashlib
import json
from pathlib import Path
import re
import sqlite3
import stat as kind
import struct
import tempfile

from data_reset_inventory import file_hash, rows
from data_reset_policy import require
from data_reset_sqlite import connect
import data_reset_walk as walk

NAMESPACE = re.compile(r'central-storage/([a-z][a-z0-9-]{0,40})')
KEY = re.compile(rb'[a-f0-9]{64}')


def pack_header(stream, size):
    """Stream one pack: its sha256 and the item list from its L5P1 header (at most 1 MiB)."""
    digest, prefix, total = hashlib.sha256(), b'', 0
    while chunk := stream.read(1 << 20):
        digest.update(chunk); total += len(chunk)
        if len(prefix) < (1 << 20) + 8:
            prefix += chunk[:(1 << 20) + 8 - len(prefix)]
    require(total == size and prefix[:4] == b'L5P1', 'RESET_COVERAGE_PACK_INVALID')
    end = 8 + struct.unpack('!I', prefix[4:8])[0]
    require(end <= len(prefix), 'RESET_COVERAGE_PACK_INVALID')
    header = json.loads(gzip.decompress(prefix[8:end]))
    return digest.hexdigest(), {(i['namespace'], i['key'], i['hash'], i['size']) for i in header['items']}


def coverage(settings, postgres=None, cold=None, *, verify_hashes=False):
    roots, planned, _, _, _ = rows(settings, hashes=False)
    index = Path(roots['owner']) / 'central-storage/cold.sqlite'
    seal = {}
    remote = {o['path']: o['bytes'] for o in cold.inventory(seal=seal)} if cold else {}
    directory = Path(settings['state_dir']); directory.mkdir(parents=True, exist_ok=True, mode=0o700)
    classes = []
    with tempfile.TemporaryDirectory(prefix='.inspection-', dir=directory) as scratch, ExitStack() as stack:
        work = stack.enter_context(closing(sqlite3.connect(Path(scratch) / 'covered.sqlite')))
        work.execute('CREATE TABLE covered(class TEXT,namespace TEXT,key TEXT,pack TEXT,hash TEXT,size INTEGER)')
        located = stack.enter_context(connect(index, scratch)) if index.is_file() else None
        indexed = dict(located.execute('SELECT key,size FROM packs')) if located else {}
        for row in planned:
            if row['action'] not in ('clear', 'voiceprint', 'override', 'payment'):
                continue
            path = Path(roots[row['root']]) / row['path']
            match = row['root'] == 'owner' and row['type'] == 'directory' and NAMESPACE.fullmatch(row['path'])
            result = {'class': row['id'], 'mapping': 'cold-index' if match else 'none', 'local_files': 0, 'local_bytes': 0,
                      'covered_files': 0, 'covered_bytes': 0}
            for relative, info in walk.entries(path):
                if not kind.S_ISREG(info.st_mode):
                    continue
                result['local_files'] += 1; result['local_bytes'] += info.st_size
                if not (match and located and KEY.fullmatch(relative)):
                    continue
                key = relative.decode()
                location = located.execute('SELECT pack,size,hash FROM locations WHERE namespace=? AND key=?',
                                           (match[1], key)).fetchone()
                # Covered: indexed with this size, and the remote pack is present at its indexed size.
                if not location or location[1] != info.st_size or remote.get(location[0] + '.l5pack', -1) != indexed.get(location[0]):
                    continue
                if verify_hashes:
                    if file_hash(path / key) == location[2]:
                        pack, size, digest = location
                        work.execute('INSERT INTO covered VALUES(?,?,?,?,?,?)', (row['id'], match[1], key, pack, digest, size))
                    continue
                result['covered_files'] += 1; result['covered_bytes'] += info.st_size
            for companion in row.get('companions', []):
                result['local_files'] += 1; result['local_bytes'] += companion['bytes']
            classes.append(result)
        if verify_hashes:
            # Content addressing: a pack whose streamed bytes hash to its name is the exact pack move() verified,
            # and its header must list every covered record with the indexed hash and size.
            for (pack,) in work.execute('SELECT DISTINCT pack FROM covered ORDER BY pack').fetchall():
                with cold.read(pack + '.l5pack') as stream:
                    actual, items = pack_header(stream, indexed[pack])
                listed = work.execute('SELECT namespace,key,hash,size FROM covered WHERE pack=?', (pack,)).fetchall()
                if actual != pack or any(tuple(r) not in items for r in listed):
                    work.execute('DELETE FROM covered WHERE pack=?', (pack,))
            for result in classes:
                result['covered_files'], result['covered_bytes'] = work.execute(
                    'SELECT count(*),coalesce(sum(size),0) FROM covered WHERE class=?', (result['class'],)).fetchone()
    for result in classes:
        result.update(gap_files=result['local_files'] - result['covered_files'],
                      gap_bytes=result['local_bytes'] - result['covered_bytes'])
    tables = postgres.inventory() if postgres else []
    clear_rows = sum(t['clear_rows'] for t in tables if t['action'] != 'keep')
    total = lambda key: sum(c[key] for c in classes)
    return {'complete': total('gap_files') == 0 and clear_rows == 0, 'verify_hashes': verify_hashes,
            'local': {key: total(key) for key in ('local_files', 'local_bytes', 'covered_files', 'covered_bytes', 'gap_files', 'gap_bytes')},
            'classes': classes,
            'postgres': {'mapping': 'none', 'clear_rows': clear_rows, 'gap_rows': clear_rows,
                         'tables': [{'table': t['table'], 'clear_rows': t['clear_rows']} for t in tables if t['action'] != 'keep']},
            'cold': {'access': cold.access() if cold else None, 'index_present': index.is_file(),
                     'indexed_packs': len(indexed) if index.is_file() else 0, 'object_bytes': sum(remote.values()),
                     'objects': [{'path': p, 'size': b, 'etag': seal[p][0]} for p, b in sorted(remote.items())]},
            'evidence': {'mapping': 'storage.ts directory()/filename(); cold-storage.ts move() locations/packs',
                         'gap_by_construction': 'SQLite stores, Hermes files, PostgreSQL rows and mixed files are never tiered'}}
