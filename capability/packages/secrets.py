"""Resolve package-declared credential names to usable files without exposing contents."""
from pathlib import Path
import re


def resolve(names, directory):
    paths = {}
    for name in names:
        if not re.fullmatch(r'[A-Za-z_][A-Za-z0-9_]*', name):
            raise ValueError('capability_secret_name_invalid')
        path = Path(directory) / name
        if not path.is_file() or not path.read_bytes().strip():
            return None
        paths[name] = str(path)
    return paths
