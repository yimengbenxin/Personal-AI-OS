# AI_NATIVE_SPEC
# role: infra
# responsibility: Define RQ-102's fixed data boundary constants classifying kept owner settings/authorizations versus cleared history stores.
# invariants: Maintains canonical RESET_ID, history epoch/voiceprint paths, KEEP_ROOTS, OWNER_SETTINGS, PAYMENT_KEEP, PG_KEEP, and PG_CLEAR sets.
# forbidden: Do not classify owner authorizations, effect consents, persona zones, or system credentials as clearable history.
# entry_usage: Imported across all data_reset_*.py modules and tests as the single source of truth for RQ-102 retention rules.
"""RQ-102's fixed data boundary: the owner keeps settings, authorizations, training and the system itself."""
import hashlib
import json
import os
from pathlib import Path

RESET_ID = 'RQ-102-N15'
GUARD = 12_000_000_000
EPOCH_KEY = hashlib.sha256(b'"paios.history.epoch.v1"').hexdigest()
EPOCH_PATH = 'central-storage/history-control/' + EPOCH_KEY
VOICE_KEY = hashlib.sha256(b'"paios.voiceprint.registry.v1"').hexdigest()
HISTORICAL_VOICEPRINT = 'central-storage/voiceprints.n-20261018T100722Z'
HISTORICAL_VOICEPRINT_PREFIX = 'central-storage/voiceprints.n-'
KEEP_ROOTS = {'models', 'projections', 'secrets', 'packages', 'archive_settings'}
HOME_SETTINGS = {
    'config.yaml', '.env', '.op.env', 'auth.json', 'credentials.json', '.credentials.json', 'secrets', 'skills', 'plugins', 'tools',
    'toolsets', 'capabilities', 'capability-packages', 'SOUL.md', 'AGENTS.md', 'IDENTITY.md',
    'auth', '.auth', 'credentials', 'oauth', 'auth-pool', 'auth_pool', 'provider-tokens', 'mcp-tokens',
    '.ssh', '.gitconfig', '.netrc', 'workshop-ssh',
    '.claude', '.codex', '.qwen', '.aws', 'model-settings', 'model-projections', 'vault',
    'model-overrides.json', 'model_catalog.json', 'model_overrides.json', 'transport-overrides.json',
    'channel_directory.json', 'channel_aliases.json',
}
# Avatar looks live where the Gateway's PAIOS_APPEARANCE_IMAGE_DIR says (settings()['appearance_images'], the one
# authority, owner-relative); classify keeps that directory in addition to these.
OWNER_SETTINGS = (
    'resources/', 'model-projections/', 'central-storage/model-settings/',
    'central-storage/capability-registry/versions/', 'central-storage/capability-packages/',
    'central-storage/enabled-packages/',
    'central-storage/camera-capture-policy/', 'central-storage/principal-preferences/',
    'central-storage/send-consents-v1/', 'central-storage/send-consent-migrations-v1/',
    # Every effect consent (send, login, delete, external, file_edit, read) is an owner authorization.
    'central-storage/effect-consents/',
    # 依米's persona preference zone (personality/zone.ts) is persona configuration, not history.
    'central-storage/personality-zones/',
)
PAYMENT = 'central-storage/payment/payment.sqlite'
PAYMENT_KEEP = {'policy', 'locks', 'device_keys'}
PG_KEEP = {'public.paired_devices', 'public.glasses_enrollments', 'public.avatar_profiles',
           'public.terminal_enrollments', 'public.apple_physical_canary_bindings', 'paios_migrations.schema_migrations'}
PG_CLEAR = {
    'idempotency_ledger', 'outbox_events', 'outbox_consumer_dedupe', 'realtime_sessions',
    'device_leases', 'realtime_transport_aliases', 'realtime_terminal_facts', 'realtime_handoff_facts',
    'realtime_external_effects', 'memory_authority_clock', 'memory_candidates', 'memory_versions',
    'memory_dream_deltas', 'memory_derived_projections', 'memory_deletion_mutations', 'memory_rebuild_runs',
    'memory_candidate_heads', 'memory_slot_heads', 'apple_physical_canary_bindings',
    'paios_l3_versions', 'paios_l3_heads', 'paios_l3_receipts', 'paios_l3_dependencies',
    'paios_l3_invalidations', 'paios_l3_payloads', 'paios_l3_forgotten', 'mac_pairing_requests',
    'avatar_profile_commands',
}


def encoded(value):
    return json.dumps(value, sort_keys=True, separators=(',', ':'), ensure_ascii=False).encode()


def digest(value):
    return hashlib.sha256(encoded(value)).hexdigest()


def require(condition, code):
    if not condition:
        raise ValueError(code)


def declined(settings):
    """The owner's authorization to delete the cleared data without a cold-storage copy: the release
    config carries his words, their time and their source. None selects the default cold-storage backup."""
    backup = settings.get('backup')
    if backup is None:
        return None
    authorization = backup.get('authorization') if isinstance(backup, dict) else None
    require(backup.get('mode') == 'owner_declined' and isinstance(authorization, dict) and set(authorization) ==
            {'quote', 'at', 'source'} and all(isinstance(v, str) and v.strip() for v in authorization.values()),
            'RESET_BACKUP_AUTHORIZATION_INVALID')
    return authorization


class Unreachable(ConnectionError, ValueError):
    """A store that could not be reached (not a wrong answer): connection-class, and still a fixed RESET_ code."""


def sync_directory(path):
    descriptor=os.open(path,os.O_RDONLY|os.O_DIRECTORY)
    try:
        os.fsync(descriptor)
    finally:
        os.close(descriptor)


def owner_settings(appearance=None):
    return OWNER_SETTINGS + ((appearance,) if appearance else ())


def classify(role, relative, appearance=None):
    """`appearance`: the owner-relative avatar looks directory from the Gateway's configuration, or None."""
    if role in ('release_dumps', 'snapshot_spool'):
        from data_reset_history import selected
        require(selected(role, relative), 'RESET_HISTORY_BACKUP_SCOPE')
        return 'clear'
    if role in KEEP_ROOTS:
        return 'keep'
    if role == 'hermes':
        if relative.startswith('profiles/'):
            parts = relative.split('/', 2)
            if len(parts) == 3 and parts[2] == 'gateway-internal.key':
                return 'keep'
            return classify(role, parts[2], appearance) if len(parts) == 3 else 'clear'
        if relative.startswith('workshop/'):
            return classify('hermes', relative[len('workshop/'):], appearance)
        if relative.startswith(('pairing/', 'platforms/pairing/')):
            return 'keep' if Path(relative).name.endswith('-approved.json') else 'clear'
        return 'keep' if Path(relative).parts[0] in HOME_SETTINGS else 'clear'
    if role == 'release_spool':
        return 'keep' if relative == 'base.json' else 'clear'
    if role in ('errands', 'core', 'desktop_in', 'desktop_out'):
        return 'clear'
    require(role == 'owner', 'RESET_ROOT_ROLE')
    if relative.startswith(HISTORICAL_VOICEPRINT_PREFIX):
        require(relative == HISTORICAL_VOICEPRINT + '/' + VOICE_KEY, 'RESET_HISTORICAL_VOICEPRINT_UNKNOWN')
        return 'voiceprint'
    if relative == 'central-storage/voiceprints/' + VOICE_KEY:
        return 'voiceprint'
    if relative == PAYMENT:
        return 'payment'
    if relative in (PAYMENT + '-wal', PAYMENT + '-shm'):
        return 'companion'  # Part of the payment unit: its projection reads the WAL before publishing one DB.
    if relative == EPOCH_PATH:
        return 'control'
    if relative.startswith(owner_settings(appearance)):
        return 'keep'
    return 'clear'


def tree_kind(role, relative, appearance=None):
    """Only descend across policy boundaries; L5 objects need stat/count, never byte reads."""
    if role in KEEP_ROOTS or role.startswith('baseline'):
        return 'keep'
    if role in ('errands', 'core', 'desktop_in', 'desktop_out'):
        return 'clear'
    if not relative:
        return 'mixed'
    if role == 'hermes':
        if relative == 'profiles' or relative.startswith('profiles/') and relative.count('/') == 1:
            return 'mixed'
        if relative.startswith('profiles/'):
            return tree_kind(role, relative.split('/', 2)[2], appearance)
        if relative == 'workshop':
            return 'mixed'
        if relative.startswith('workshop/'):
            return tree_kind(role, relative[len('workshop/'):], appearance)
        if any(p.startswith(relative.rstrip('/') + '/') or relative.startswith(p) for p in ('pairing/', 'platforms/pairing/')):
            return 'mixed'
        return classify(role, relative, appearance)
    if role == 'owner':
        if relative.startswith(HISTORICAL_VOICEPRINT_PREFIX):
            require(relative in (HISTORICAL_VOICEPRINT, HISTORICAL_VOICEPRINT + '/' + VOICE_KEY),
                    'RESET_HISTORICAL_VOICEPRINT_UNKNOWN')
            return 'mixed' if relative == HISTORICAL_VOICEPRINT else 'voiceprint'
        protected = (*owner_settings(appearance), 'central-storage/voiceprints/', HISTORICAL_VOICEPRINT + '/', 'central-storage/payment/',
                     'central-storage/capability-registry/', EPOCH_PATH)
        if any(p.rstrip('/') == relative or p.startswith(relative.rstrip('/') + '/') for p in protected):
            return 'mixed'
        if relative.startswith(('central-storage/voiceprints/', 'central-storage/payment/', 'central-storage/capability-registry/')):
            return 'mixed'
    return classify(role, relative, appearance)


def appearance_directory(images, gateway_volumes):
    """The owner-relative directory of the Gateway's configured avatar looks (PAIOS_APPEARANCE_IMAGE_DIR), or None when
    unset: the Gateway then stores none. It must lie strictly inside the owner-data mount (/var/lib/paios, its longest
    mount) and must not overlap another policy zone; otherwise refuse rather than clear or widen what is kept."""
    if not images:
        return None
    from pathlib import PurePosixPath
    path = PurePosixPath(images)
    mounts = [m for m in gateway_volumes if path == PurePosixPath(m['target']) or PurePosixPath(m['target']) in path.parents]
    mount = max(mounts, key=lambda m: len(m['target']), default=None)
    require(path.is_absolute() and '..' not in path.parts and mount is not None and mount['target'] == '/var/lib/paios'
            and path != PurePosixPath('/var/lib/paios'), 'RESET_APPEARANCE_IMAGE_DIR_UNMAPPED')
    relative = path.relative_to('/var/lib/paios').as_posix() + '/'
    zones = (*OWNER_SETTINGS, 'central-storage/voiceprints/', HISTORICAL_VOICEPRINT + '/', 'central-storage/payment/', 'central-storage/capability-registry/',
             EPOCH_PATH)
    require(not any(z.startswith(relative) or relative.startswith(z) for z in zones), 'RESET_APPEARANCE_IMAGE_DIR_UNMAPPED')
    return relative


def validate(settings):
    require(settings.get('id') == RESET_ID, 'RESET_ID_REQUIRED')
    roots = {k: Path(v).absolute() for k, v in settings['roots'].items()}
    require({'owner', 'hermes', 'errands', 'secrets'} <= roots.keys(), 'RESET_ROOTS_REQUIRED')
    selective = {'release_dumps', 'snapshot_spool'}
    require(roots.keys() <= {'owner', 'hermes', 'errands', 'core', 'desktop_in', 'desktop_out', 'release_spool'} | KEEP_ROOTS | selective, 'RESET_ROOT_ROLE')
    checkout = Path(__file__).resolve().parents[2]
    for role, root in roots.items():
        require(root.is_dir() and not root.is_symlink() and root == root.resolve(), 'RESET_ROOT_UNSAFE')
        require(root != Path('/') and (role in selective or not root.is_relative_to(checkout) and not checkout.is_relative_to(root)),
                'RESET_SOURCE_TREE_PROTECTED')
        require(all(role in selective or other_role in selective or root == other or not root.is_relative_to(other)
                    for other_role, other in roots.items()), 'RESET_ROOT_OVERLAP')
    require(len(set(roots.values())) == len(roots), 'RESET_ROOT_ALIAS')
    for baseline in settings.get('baselines', []):
        path = Path(baseline).resolve(strict=True)
        require(all(role in selective or not path.is_relative_to(root) and not root.is_relative_to(path) for role, root in roots.items()),
                'RESET_BASELINE_OVERLAP')
    return roots
