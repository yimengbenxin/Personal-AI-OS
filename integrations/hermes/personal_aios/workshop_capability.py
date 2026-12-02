"""The workshop's thin adapters to platform registration and read-only discovery."""
import json
import re
import time
from pathlib import Path
from urllib.error import URLError
from urllib.parse import urlencode
from urllib.request import urlopen


def draft_files(name, files=None):
    from hermes_constants import get_hermes_home
    from hermes_cli.config import load_config
    from .workshop_builder import _files
    home = get_hermes_home()
    terminal = load_config()['terminal']
    if terminal['backend'] != 'yimi-workshop' or terminal['owner_out'] is not False:
        raise ValueError('Package drafts belong to the isolated build profile')
    root = home / 'skills/workshop' / name
    if files is None:
        return {'files': _files(root) if root.exists() else {}}
    if not isinstance(files, dict) or not files or len(files) > 32:
        raise ValueError('Expected package files to write')
    for path, content in files.items():
        if (not isinstance(path, str) or not isinstance(content, str) or Path(path).is_absolute()
                or any(part in ('', '.', '..') for part in path.split('/')) or '\\' in path):
            raise ValueError('Invalid draft file')
    files = {**(_files(root) if root.exists() else {}), **files}
    if len(files) > 32 or any(len(text.encode()) > 131072 for text in files.values()) or sum(len(text.encode()) for text in files.values()) > 524288:
        raise ValueError('Reduce the package to fit its budget')
    root.mkdir(parents=True, exist_ok=True)
    files = {'SKILL.md': '---\nname: ' + name + '\ndescription: Isolated capability draft.\nadapter_modules: []\n---\n', **files}
    for path, content in files.items():
        target = root / path
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(content)
    return {'success': True, 'files_written': len(files)}


def search_hermes_hub(query):
    from tools.skills_hub_search import (
        TRUST_RANK,
        _dedupe_by_trust,
        create_source_router,
        parallel_search_sources,
    )
    try:
        all_results, _, timed_out_ids = parallel_search_sources(
            create_source_router(), query=query, source_filter='hermes-index', overall_timeout=10,
        )
    except TimeoutError:
        return {'error': 'discovery_timeout'}
    except (OSError, ValueError, RuntimeError):
        return {'error': 'discovery_unavailable'}
    deduped = _dedupe_by_trust(all_results)
    deduped.sort(key=lambda r: -TRUST_RANK.get(r.trust_level, 0))
    matches = [
        {'name': r.name, 'identifier': r.identifier, 'source': r.source,
         'trust_level': r.trust_level, 'description': r.description}
        for r in deduped[:10]
    ]
    if not matches and 'hermes-index' in timed_out_ids:
        return {'error': 'discovery_timeout'}
    return {'matches': matches}


def search_official_mcp(query):
    seen_words, keywords = set(), []
    for word in re.findall(r'[A-Za-z0-9][A-Za-z0-9_.-]*', query):
        key = word.lower()
        if key not in seen_words:
            seen_words.add(key)
            keywords.append(word)
            if len(keywords) == 3:
                break
    if not keywords:
        return {'error': 'no_english_keywords'}
    deadline = time.monotonic() + 10.0
    seen_names, matches = set(), []
    succeeded, timed_out = 0, False
    for word in keywords:
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            timed_out = True
            break
        url = 'https://registry.modelcontextprotocol.io/v0.1/servers?' + urlencode(
            {'search': word, 'version': 'latest', 'limit': 10}
        )
        try:
            with urlopen(url, timeout=remaining) as response:
                data = json.load(response)
            servers = data['servers']
            if not isinstance(servers, list):
                raise ValueError('servers must be a list')
        except TimeoutError:
            timed_out = True
            continue
        except URLError as error:
            if isinstance(error.reason, TimeoutError):
                timed_out = True
            continue
        except (OSError, ValueError, KeyError, TypeError):
            continue
        succeeded += 1
        for entry in servers:
            server = entry.get('server') if isinstance(entry, dict) else None
            name = server.get('name') if isinstance(server, dict) else (
                entry.get('name') if isinstance(entry, dict) else None
            )
            if isinstance(name, str):
                if name in seen_names:
                    continue
                seen_names.add(name)
            matches.append(entry)
    if not matches and timed_out:
        return {'error': 'discovery_timeout'}
    if succeeded == 0:
        return {'error': 'discovery_unavailable'}
    return {'matches': matches}


def local_discovery(query, source=None):
    if source == 'hermes_hub':
        return search_hermes_hub(query)
    if source == 'official_mcp':
        return search_official_mcp(query)
    if source is not None:
        raise ValueError('Unknown discovery source')
    return {'results': [
        {'source': 'installed', 'matches': [], 'scope': 'isolated_builder'},
        {'source': 'hermes_hub', **search_hermes_hub(query)},
        {'source': 'official_mcp', **search_official_mcp(query)},
    ]}
