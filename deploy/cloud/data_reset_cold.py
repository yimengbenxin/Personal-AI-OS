"""Scoped cold tier: metadata-only listing, streamed reads for verification and exact-object DELETE."""
import base64
from contextlib import contextmanager
from pathlib import Path
import re
from urllib.error import HTTPError
from urllib.parse import quote, unquote, urlsplit
from urllib.request import Request, build_opener, HTTPRedirectHandler
import xml.etree.ElementTree as ET

from data_reset_policy import require

# The only names ColdStorage writes (cold-storage.ts http(): packs, backups/, originals/<date>/).
OBJECT = r'(?:[a-f0-9]{64}\.l5pack|backups/[A-Za-z0-9][A-Za-z0-9_.-]{0,199}|originals/\d{4}-\d{2}-\d{2}/[A-Za-z0-9_-]+\.jpg)'
COLLECTION = r'(?:backups|originals|originals/\d{4}-\d{2}-\d{2})'
# These three 4096-byte objects match bootstrap-openlist.py's l5-smoke-<uuid> probe.
# Only these exact object and ETag pairs are eligible; other smoke names stay unknown.
REVIEWED_SMOKE = {
    'l5-smoke-5b9b42bac9b84ef799eb2c73b5824fa6': '"B8C48F1C133772D0896D1F9B84D7A697E263CA07"',
    'l5-smoke-898fb28b0ba84e1395698182e2f6e741': '"3485BE3F989F6DA7AB8C19F15D88A83B1F2D5823"',
    'l5-smoke-99d3106d42df43a0832a37326e6d84d5': '"0F1F655DF098793A8E33F7C47F2E11520C03A40A"',
}


def object_path(relative):
    return bool(re.fullmatch(OBJECT, relative) or relative in REVIEWED_SMOKE)


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args):
        raise ValueError('RESET_COLD_REDIRECT_REFUSED')


class Cold:
    def __init__(self, config):
        self.config = config
        self.folder = Path(config['directory']).resolve(strict=True) if 'directory' in config else None
        self.opener = build_opener(NoRedirect)
        if not self.folder:
            url = urlsplit(config['url'])
            require(url.scheme in ('http', 'https') and not url.username and not url.password and not url.query and not url.fragment,
                    'RESET_COLD_URL')
            self.url = config['url'].rstrip('/')

    def access(self):
        """What the backup command needs to read the tier itself: never the password, only its file."""
        if self.folder:
            return {'directory': str(self.folder)}
        return {'url': self.url, 'username': self.config['username'], 'password_file': self.config['password_file']}

    def path(self, relative):
        require(relative == '' or re.fullmatch(COLLECTION, relative) or object_path(relative), 'RESET_COLD_UNKNOWN_OBJECT')
        return relative

    def request(self, relative, method, data=None, headers=None):
        self.path(relative)
        credential = self.config['username'] + ':' + Path(self.config['password_file']).read_text().rstrip('\r\n')
        authorization = 'Basic ' + base64.b64encode(credential.encode()).decode()
        return self.opener.open(Request(self.url + '/' + quote(relative, safe='/'), data=data, method=method,
                                        headers={'Authorization': authorization, **(headers or {})}), timeout=300)

    def listing(self, relative='', *, seal=None):
        """Files below relative as [{path, bytes}]; seal records each name's [etag, modified, collection, length]."""
        self.path(relative)
        if self.folder:
            return self.folder_listing(relative, seal)
        try:
            with self.request(relative, 'PROPFIND', b'<propfind xmlns="DAV:"><allprop/></propfind>', {'Depth': '1'}) as response:
                body = response.read(8 << 20)
                require(len(body) < 8 << 20, 'RESET_COLD_LIST_TOO_LARGE')
        except HTTPError as error:
            if error.code == 404:
                return None
            raise ValueError('RESET_COLD_LIST_FAILED') from None
        result, base, seen = [], urlsplit(self.url).path.rstrip('/') + '/', False
        for item in ET.fromstring(body).findall('{DAV:}response'):
            href = unquote(urlsplit(item.findtext('{DAV:}href', '')).path)
            require(href.rstrip('/') == base.rstrip('/') or href.startswith(base), 'RESET_COLD_SCOPE_ESCAPE')
            name = href[len(base):].rstrip('/')
            prop = item.find('{DAV:}propstat/{DAV:}prop')
            require(prop is not None, 'RESET_COLD_LIST_FAILED')
            collection = prop.find('{DAV:}resourcetype/{DAV:}collection') is not None
            if name == relative:
                seen = True
            tag = prop.findtext('{DAV:}getetag')
            if name in REVIEWED_SMOKE:
                require(not collection and tag == REVIEWED_SMOKE[name], 'RESET_COLD_LEGACY_ETAG_CHANGED')
            if seal is not None:
                modified = prop.findtext('{DAV:}getlastmodified')
                require(collection or tag, 'RESET_COLD_ETAG_REQUIRED')
                seal[name] = [tag, modified, collection, prop.findtext('{DAV:}getcontentlength')]
            if name == relative and (collection or not name):
                continue
            require(name == relative or (name.rsplit('/', 1)[0] == relative if '/' in name else not relative),
                    'RESET_COLD_DEPTH_MISMATCH')
            self.path(name)
            if collection:
                result.extend(self.listing(name, seal=seal) or [])
            else:
                size = int(prop.findtext('{DAV:}getcontentlength', '-1'))
                require(size >= 0, 'RESET_COLD_SIZE')
                result.append({'path': name, 'bytes': size})
        require(seen, 'RESET_COLD_LIST_FAILED')
        return result

    def folder_listing(self, relative, seal):
        path = self.folder / relative
        if not path.exists():
            return None
        from data_reset_walk import stamp
        result = []
        for child in sorted(path.iterdir()):
            name = child.relative_to(self.folder).as_posix()
            self.path(name)
            require(name not in REVIEWED_SMOKE, 'RESET_COLD_LEGACY_ETAG_REQUIRED')
            info = child.lstat()
            require(not child.is_symlink() and info.st_dev == self.folder.stat().st_dev, 'RESET_COLD_UNSAFE_FILE')
            if seal is not None:
                seal[name] = stamp(info)
            if child.is_dir():
                result.extend(self.folder_listing(name, seal))
            else:
                result.append({'path': name, 'bytes': info.st_size})
        return result

    def inventory(self, *, seal=None):
        rows = sorted(self.listing(seal=seal) or [], key=lambda r: r['path'])
        require(len({r['path'] for r in rows}) == len(rows), 'RESET_COLD_DUPLICATE_OBJECT')
        return rows

    @contextmanager
    def read(self, relative):
        """Stream one object's bytes; nothing is written locally."""
        require(object_path(relative), 'RESET_COLD_UNKNOWN_OBJECT')
        if relative in REVIEWED_SMOKE:
            require(self.folder is None, 'RESET_COLD_LEGACY_ETAG_REQUIRED')
            require(self.listing(relative, seal={}) is not None, 'RESET_COLD_READ_FAILED')
        if self.folder:
            with (self.folder / relative).open('rb') as stream:
                yield stream
            return
        try:
            with self.request(relative, 'GET') as response:
                yield response
        except HTTPError:
            raise ValueError('RESET_COLD_READ_FAILED') from None

    def delete(self, relative):
        """Delete exactly one planned object; an object already gone counts as deleted."""
        require(object_path(relative), 'RESET_COLD_UNKNOWN_OBJECT')
        if relative in REVIEWED_SMOKE:
            require(self.folder is None, 'RESET_COLD_LEGACY_ETAG_REQUIRED')
            if self.listing(relative, seal={}) is None:  # An interrupted deletion may already have removed it.
                return
        if self.folder:
            (self.folder / relative).unlink(missing_ok=True)
            return
        try:
            with self.request(relative, 'DELETE') as response:
                require(response.status in (200, 204), 'RESET_COLD_DELETE_FAILED')
        except HTTPError as error:
            if error.code != 404:
                raise ValueError('RESET_COLD_DELETE_FAILED') from None
