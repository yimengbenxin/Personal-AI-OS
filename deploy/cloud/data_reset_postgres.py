"""PostgreSQL reset engine: one partition policy, the clear archive and one locked clear transaction."""
from graphlib import TopologicalSorter
from pathlib import Path
import hashlib
import json
import os
import re
import shutil
import subprocess

from data_reset_policy import PG_CLEAR, PG_KEEP, GUARD, Unreachable, require, sync_directory

PINNED_LEASE = 'lease_ref_id IN (SELECT iphone_lease_ref_id FROM public.apple_physical_canary_bindings UNION SELECT watch_lease_ref_id FROM public.apple_physical_canary_bindings)'
MIXED = {'public.device_leases': PINNED_LEASE,
         'public.realtime_sessions': 'session_ref_id IN (SELECT session_ref_id FROM public.apple_physical_canary_bindings UNION '
             'SELECT session_ref_id FROM public.device_leases WHERE ' + PINNED_LEASE + ')'}
FORMAT = 'rq102-postgres-clear-v2'
# Composite text uses each field's native type I/O, preserving SQL NULL, JSON
# null, array bounds and nested composites. Use the same bytes for every seal.
ROW_TEXT = 't::text'
TEXT_SETTINGS = ("SET standard_conforming_strings=on; SET DateStyle='ISO, YMD'; SET IntervalStyle='postgres'; "
                 "SET TimeZone='UTC'; SET extra_float_digits=3; SET bytea_output='hex'; "
                 "SET array_nulls=on; SET client_encoding='UTF8';")


def quoted(name):
    return '.'.join('"' + part.replace('"', '""') + '"' for part in name.split('.'))


def literal(value):
    return "'" + value.replace("'", "''") + "'"


def planned_tables(before):
    return [(row['table'], row['action'], 'true' if row['action'] == 'keep' else MIXED.get(row['table'], 'false'),
             quoted(row['table'])) for row in before]


class Postgres:
    def __init__(self, commands):
        self.commands = commands

    @classmethod
    def local(cls, prefix, arguments):
        return cls({'query': prefix + ['psql', '-XAt', '--set', 'ON_ERROR_STOP=1'] + arguments})

    def query(self, sql):
        result = subprocess.run(self.commands['query'] + ['-q'], input=TEXT_SETTINGS + sql, text=True,
                                stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        if result.returncode == 2 or result.returncode and 'is not running' in result.stderr:
            raise Unreachable('RESET_POSTGRES_UNREACHABLE')  # psql's connection exit, or Compose's stopped service
        if result.returncode:
            failure = re.search(r'\bRESET_POSTGRES_(?:WRITER_ACTIVE|CHANGED_SINCE_PLAN|CLEAR_VERIFY_FAILED)\b', result.stderr)
            raise ValueError(failure.group(0) if failure else 'RESET_POSTGRES_QUERY_FAILED')
        return result.stdout.strip()

    def declarations(self):
        relations = json.loads(self.query("SELECT coalesce(json_agg(n.nspname||'.'||c.relname ORDER BY n.nspname,c.relname),'[]') "
            "FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE c.relkind IN ('r','p') "
            "AND n.nspname NOT LIKE 'pg_%' AND n.nspname<>'information_schema';"))
        selections = []
        for table in relations:
            schema, name = table.split('.')
            require(table in PG_KEEP or name in PG_CLEAR and (schema == 'public' or name.startswith('paios_l3_')),
                    'RESET_POSTGRES_UNCLASSIFIED_TABLE')
            action = 'keep' if table in PG_KEEP else 'mixed' if table in MIXED else 'clear'
            selections.append((table, action, 'true' if action == 'keep' else MIXED.get(table, 'false'), quoted(table)))
        require('public.paired_devices' in relations and 'paios_migrations.schema_migrations' in relations,
                'RESET_POSTGRES_BASELINE_REQUIRED')
        return selections

    def inventory(self):
        return scan(self.commands['query'], self.declarations())

    def fingerprints(self, before):
        statements = ['BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;', "SET LOCAL temp_file_limit='512MB';"]
        for table, _, _, relation in planned_tables(before):
            statements.append("SELECT json_build_array(" + literal(table) + ',' + fingerprint(relation, 'true') + ');')
        statements.append('COMMIT;')
        return dict(json.loads(line) for line in self.query(''.join(statements)).splitlines())

    def clear_sql(self, before, fresh):
        selected = [row['table'] for row in before if row['action'] == 'clear']
        sql = ''
        if selected:
            sql = 'TRUNCATE ' + ','.join(map(quoted, selected)) + (' RESTART IDENTITY;' if fresh else ' CONTINUE IDENTITY;')
        sql += ''.join('DELETE FROM ' + quoted(table) + ' WHERE NOT (' + MIXED[table] + ');'
                       for table in ('public.device_leases', 'public.realtime_sessions') if any(row['table'] == table for row in before))
        if fresh and 'public.memory_authority_clock' in selected:
            sql += "INSERT INTO public.memory_authority_clock(clock_id,watermark) VALUES(true,'1');"
        return sql

    def clear(self, before, fresh=True, *, resume=False):
        """One lock/compare/clear/verify transaction; no row outside the cut is deleted."""
        tables = planned_tables(before)
        unchanged = ' AND '.join(fingerprint(relation, 'true') + '=' + literal(row['sha256'])
                                for row, (_, _, _, relation) in zip(before, tables)) or 'true'
        cleared = []
        for row, (table, _, predicate, relation) in zip(before, tables):
            cleared.append(fingerprint(relation, predicate) + '=' + literal(row['keep_sha256']))
            if fresh and table == 'public.memory_authority_clock':
                cleared.append("(SELECT count(*)=1 AND bool_and(clock_id AND watermark='1') FROM " + relation + ')')
            else:
                cleared.append('NOT EXISTS(SELECT 1 FROM ' + relation + ' WHERE NOT (' + predicate + '))')
        verified = ' AND '.join(cleared) or 'true'
        body = 'BEGIN LOCK TABLE ' + ','.join(relation for _, _, _, relation in tables) + ' IN ACCESS EXCLUSIVE MODE NOWAIT;'
        body += 'IF NOT (' + unchanged + ') THEN '
        if resume:
            # The prior COMMIT may have succeeded before the receipt save. Never clear again on this path.
            body += 'IF ' + verified + ' THEN RETURN; END IF;'
        body += "RAISE EXCEPTION 'RESET_POSTGRES_CHANGED_SINCE_PLAN'; END IF;"
        body += self.clear_sql(before, fresh)
        body += 'IF NOT (' + verified + ") THEN RAISE EXCEPTION 'RESET_POSTGRES_CLEAR_VERIFY_FAILED'; END IF;"
        body += "EXCEPTION WHEN lock_not_available THEN RAISE EXCEPTION 'RESET_POSTGRES_WRITER_ACTIVE'; END;"
        # No CASCADE and no disabled FKs: any failure rolls back clear and releases all locks. TRUNCATE
        # RESTART IDENTITY also locks owned sequences; a bounded wait reports WRITER_ACTIVE instead of hanging.
        self.query("BEGIN; SET LOCAL temp_file_limit='512MB'; SET LOCAL lock_timeout='30s'; DO " + literal(body) + '; COMMIT;')

    def order(self, declarations):
        graph = {table: set() for table, _, _, _ in declarations}
        edges = json.loads(self.query("SELECT coalesce(json_agg(json_build_array(n.nspname||'.'||c.relname,"
            "pn.nspname||'.'||p.relname)),'[]') FROM pg_constraint f JOIN pg_class c ON c.oid=f.conrelid "
            "JOIN pg_namespace n ON n.oid=c.relnamespace JOIN pg_class p ON p.oid=f.confrelid "
            "JOIN pg_namespace pn ON pn.oid=p.relnamespace WHERE f.contype='f';"))
        for child, parent in edges:
            if child in graph and parent in graph and child != parent:
                graph[child].add(parent)
        order = list(TopologicalSorter(graph).static_order())
        return sorted(declarations, key=lambda declaration: order.index(declaration[0]))

    def dump(self, before=None, keep=False):
        """The cleared rows (the offsite copy), or with `keep` the kept rows (the owner-declined keep snapshot)."""
        statements = [TEXT_SETTINGS, 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;',
                      'SELECT json_build_object(\'format\',' + literal(FORMAT) + ');']
        declarations = self.declarations() if before is None else planned_tables(before)
        for table, action, predicate, relation in self.order(declarations):
            if keep or action != 'keep':
                statements.append(export_rows(table, relation, predicate if keep else 'NOT (' + predicate + ')'))
        sequences = json.loads(self.query("SELECT coalesce(json_agg(quote_ident(n.nspname)||'.'||quote_ident(c.relname)),'[]') "
            "FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE c.relkind='S' AND n.nspname NOT LIKE 'pg_%';"))
        for sequence in sequences:
            statements.append("SELECT json_build_object('sequence'," + literal(sequence)
                              + ",'value',last_value,'called',is_called) FROM " + sequence + ';')
        statements.append('COMMIT;')
        return subprocess.Popen(self.commands['query'] + ['-q', '-c', ''.join(statements)],
                                stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)

    def write_dump(self, target, before=None, keep=False):
        target = Path(target)
        temporary = target.with_suffix('.partial')
        target.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
        process = self.dump(before, keep)
        digest = hashlib.sha256()
        try:
            with temporary.open('wb') as stream:
                os.chmod(temporary, 0o600)
                while chunk := process.stdout.read(1 << 20):
                    require(shutil.disk_usage(target.parent).free > GUARD + len(chunk), 'RESET_POSTGRES_DUMP_CAPACITY')
                    stream.write(chunk)
                    digest.update(chunk)
                require(process.wait() == 0, 'RESET_POSTGRES_DUMP_FAILED')
                stream.flush()
                os.fsync(stream.fileno())
            temporary.replace(target)
            sync_directory(target.parent)
        finally:
            process.stdout.close()
            if process.poll() is None:
                process.kill()
                process.wait()
        return {'pg_dump': str(target), 'pg_sha256': digest.hexdigest(), 'pg_bytes': target.stat().st_size}

    def database_bytes(self):
        return int(self.query('SELECT pg_database_size(current_database());'))

    def identity(self):
        return json.loads(self.query("SELECT json_build_object('database',current_database(),'user',current_user,"
                                     "'cluster',(SELECT system_identifier::text FROM pg_control_system()));"))

    def verify_dump(self, path, before):
        expected = {row['table']:{'clear_rows':row['clear_rows'], 'clear_sha256':row['clear_sha256']}
                    for row in before if row['action'] != 'keep'}
        require(self.archive_inventory(path, before) == expected, 'RESET_POSTGRES_DUMP_PLAN_CHANGED')

    def restore_keep(self, path, before, log):
        """Back to the cut point by primary key, parents before children, in one transaction: a kept row that is
        missing is inserted, one whose row digest differs gets the cut's values. The prior values of every row it
        replaces go to `log` (root-only) first. A table without a primary key only gets its missing rows back."""
        rows = {}
        with Path(path).open('rb') as stream:
            require(json.loads(stream.readline()) == {'format': FORMAT}, 'RESET_POSTGRES_ARCHIVE_FORMAT')
            for line in stream:
                row = json.loads(line)
                if 'table' in row:
                    rows.setdefault(row['table'], []).append(row)
        order = [(table, relation) for table, _, _, relation in self.order(planned_tables(before)) if rows.get(table)]
        shape = json.loads(self.query(
            "SELECT coalesce(json_object_agg(n.nspname||'.'||c.relname, json_build_object("
            "'key',(SELECT json_agg(a.attname ORDER BY array_position(i.indkey::int2[],a.attnum)) FROM pg_index i "
            "JOIN pg_attribute a ON a.attrelid=i.indrelid AND a.attnum=ANY(i.indkey) WHERE i.indrelid=c.oid AND i.indisprimary),"
            "'columns',(SELECT json_agg(a.attname ORDER BY a.attnum) FROM pg_attribute a WHERE a.attrelid=c.oid AND a.attnum>0 "
            "AND NOT a.attisdropped AND a.attgenerated='' AND a.attidentity<>'a'))),'{}') FROM pg_class c "
            "JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname||'.'||c.relname=ANY(ARRAY[" +
            ','.join(literal(table) for table, _ in order) + "]::text[]);") if order else '{}')
        name = lambda column: '"' + column.replace('"', '""') + '"'
        prior, statements = [], ['BEGIN;']
        for table, relation in order:
            key = shape[table]['key']
            if key:
                pairs = ','.join('(' + literal(row['row']) + ',' + literal(row['hash']) + ')' for row in rows[table])
                matched = ('(' + ','.join('t.' + name(c) for c in key) + ')=(' +
                           ','.join('(k.r::' + relation + ').' + name(c) for c in key) + ')')
                prior.append("WITH k(r,h) AS (VALUES " + pairs + ") SELECT json_build_object('table'," + literal(table)
                             + ",'row'," + ROW_TEXT + ",'hash'," + row_digest() + ') FROM ' + relation + ' t JOIN k ON '
                             + matched + ' WHERE ' + row_digest() + '<>k.h;')
                values = [c for c in shape[table]['columns'] if c not in key]
                change = ('DO UPDATE SET (' + ','.join(map(name, values)) + ')=ROW(' +
                          ','.join('EXCLUDED.' + name(c) for c in values) + ') WHERE ' + row_digest() + '<>'
                          if values else 'DO NOTHING')
                statements += ['INSERT INTO ' + relation + ' AS t SELECT (' + literal(row['row']) + '::' + relation
                               + ').* ON CONFLICT (' + ','.join(map(name, key)) + ') ' + change
                               + (literal(row['hash']) if values else '') + ' RETURNING (xmax=0)::text;'
                               for row in rows[table]]
            else:
                statements += ['INSERT INTO ' + relation + ' SELECT (' + literal(row['row']) + '::' + relation + ').* WHERE NOT '
                               'EXISTS(SELECT 1 FROM ' + relation + ' t WHERE ' + row_digest() + '=' + literal(row['hash'])
                               + ') RETURNING true::text;' for row in rows[table]]
        replaced = [line for line in self.query(''.join(prior)).splitlines() if line] if prior else []
        log = Path(log); log.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        with open(os.open(log, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600), 'w') as stream:
            stream.write(''.join(line + '\n' for line in replaced)); stream.flush(); os.fsync(stream.fileno())
        answers = self.query(''.join(statements) + 'COMMIT;').split()
        return {'kept_rows': sum(map(len, rows.values())), 'inserted': answers.count('true'),
                'updated': answers.count('false'), 'replaced_log': str(log),
                'without_primary_key': [table for table, _ in order if not shape[table]['key']]}

    def verify_keep_dump(self, path, before):
        expected = {row['table']: {'clear_rows': row['keep_rows'], 'clear_sha256': row['keep_sha256']} for row in before}
        require(self.archive_inventory(path, before, keep=True) == expected, 'RESET_KEEP_SNAPSHOT_UNVERIFIED')

    def archive_inventory(self, path, before=None, keep=False):
        declarations = self.declarations() if before is None else planned_tables(before)
        result = {table: {'clear_rows': 0, 'hash': hashlib.sha256()} for table, action, _, _ in declarations
                  if keep or action != 'keep'}
        with Path(path).open('rb') as stream:
            require(json.loads(stream.readline()) == {'format': FORMAT}, 'RESET_POSTGRES_ARCHIVE_FORMAT')
            for line in stream:
                row = json.loads(line)
                if 'table' in row:
                    current = result[row['table']]
                    current['hash'].update((b'\n' if current['clear_rows'] else b'') + row['hash'].encode())
                    current['clear_rows'] += 1
        return {table: {'clear_rows': row['clear_rows'], 'clear_sha256': row['hash'].hexdigest()} for table, row in result.items()}


def fingerprint(relation, predicate, row_text=ROW_TEXT):
    return "(SELECT encode(sha256(convert_to(coalesce(string_agg(h,E'\\n' ORDER BY h),''),'UTF8')),'hex') FROM " \
        + '(SELECT ' + row_digest(row_text) + ' h FROM ' + relation + ' t WHERE ' + predicate + ') s)'


def row_digest(row_text=ROW_TEXT):
    return "encode(sha256(convert_to(" + row_text + ",'UTF8')),'hex')"


def export_rows(table, relation, where):
    hashed = row_digest()
    return "SELECT json_build_object('table'," + literal(table) + ",'row'," + ROW_TEXT + ",'hash'," + hashed \
        + ') FROM ' + relation + ' t WHERE ' + where + ' ORDER BY ' + hashed + ';'


def scan(command, declarations):
    statements = [TEXT_SETTINGS, 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;', "SET LOCAL temp_file_limit='512MB';"]
    for table, action, predicate, relation in declarations:
        literal = table.replace("'", "''")
        statements += ["SELECT json_build_object('table','" + literal + "','action','" + action + "');",
            "SELECT json_build_object('keep',(" + predicate + "),'hash',h) FROM "
            "(SELECT t.*," + row_digest() + ' h FROM ' + relation + ' t) t ORDER BY h;']
    statements.append('COMMIT;')
    process = subprocess.Popen(command + ['-q', '-c', ''.join(statements)], stdout=subprocess.PIPE,
                               stderr=subprocess.DEVNULL, text=True)
    rows, current, all_hash, keep_hash, clear_hash = [], None, None, None, None
    def finish():
        if current is not None:
            current.update(sha256=all_hash.hexdigest(), keep_sha256=keep_hash.hexdigest(), clear_sha256=clear_hash.hexdigest(),
                           clear_rows=current['rows']-current['keep_rows'])
            rows.append(current)
    try:
        for line in process.stdout:
            value = json.loads(line)
            if 'table' in value:
                finish()
                current = {**value, 'rows': 0, 'keep_rows': 0}
                all_hash, keep_hash, clear_hash = hashlib.sha256(), hashlib.sha256(), hashlib.sha256()
            else:
                require(current is not None, 'RESET_POSTGRES_HASH_ORDER')
                hashed = value['hash'].encode()
                all_hash.update((b'\n' if current['rows'] else b'') + hashed)
                current['rows'] += 1
                if value['keep']:
                    keep_hash.update((b'\n' if current['keep_rows'] else b'') + hashed)
                    current['keep_rows'] += 1
                else:
                    clear_count = current['rows'] - current['keep_rows'] - 1
                    clear_hash.update((b'\n' if clear_count else b'') + hashed)
        require(process.wait() == 0, 'RESET_POSTGRES_HASH_FAILED')
        finish()
        require(len(rows) == len(declarations), 'RESET_POSTGRES_HASH_INCOMPLETE')
        return rows
    finally:
        process.stdout.close()
        if process.poll() is None:
            process.kill(); process.wait()
