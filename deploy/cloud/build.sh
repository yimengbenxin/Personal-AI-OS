#!/bin/sh
# Build locally from source. --up creates a managed release and starts the single-host profile from current.
set -eu
cd "$(dirname "$0")"
cd "$(pwd -P)"
up=0
env_file=.env
parents=${PAIOS_BUILD_PARENTS:-}
builder=${PAIOS_BUILD_BUILDER:-paios-build}
release_config=${PAIOS_RELEASE_CONFIG:-/etc/paios/release.json}
docker_build() {
    docker build --build-arg HTTP_PROXY --build-arg HTTPS_PROXY --build-arg NO_PROXY \
        --build-arg http_proxy --build-arg https_proxy --build-arg no_proxy "$@"
}
while [ "$#" -gt 0 ]; do
    case "$1" in
        --up) up=1; shift ;;
        --env-file) env_file=$2; shift 2 ;;
        --parents) parents=$(realpath "$2"); shift 2 ;;
        --builder) builder=$2; shift 2 ;;
        *) echo "Usage: build.sh [--up [--env-file PATH]] [--parents PATH] [--builder NAME]" >&2; exit 2 ;;
    esac
done
if [ "$up" = 1 ]; then
    env_file=$(realpath "$env_file")
    set -a
    . "$env_file"
    set +a
    export PAIOS_DEPLOYMENT=single-host
    case "${PAIOS_ENABLE_PHONE:-0}" in
        0) export PAIOS_PHONE_PROVIDER=off ;;
        1) [ "${PAIOS_PHONE_PROVIDER:-off}" != off ] || { echo 'PAIOS_PHONE_PROVIDER is required with PAIOS_ENABLE_PHONE=1' >&2; exit 2; } ;;
        *) echo 'PAIOS_ENABLE_PHONE must be 0 or 1' >&2; exit 2 ;;
    esac
    COMPOSE_PROFILES=single-host
    for component in OWNER_MAC EDGE COLD_STORAGE AVATAR AMAP MIHOME WECHAT SELF_REPAIR; do
        eval "enabled=\${PAIOS_ENABLE_$component:-0}"
        case "$enabled" in 0|1) ;; *) echo "PAIOS_ENABLE_$component must be 0 or 1" >&2; exit 2 ;; esac
        if [ "$enabled" = 1 ]; then
            case "$component" in
                OWNER_MAC) COMPOSE_PROFILES=$COMPOSE_PROFILES,owner-mac; export PAIOS_SINGLE_HOST_MAC_ROOT=/run/owner-mac ;;
                EDGE) COMPOSE_PROFILES=$COMPOSE_PROFILES,edge-forward ;;
                COLD_STORAGE) COMPOSE_PROFILES=$COMPOSE_PROFILES,cold-storage ;;
                SELF_REPAIR) echo "Self-repair needs an isolated staging host and configured release runner; see docs/first-run.md" >&2; exit 2 ;;
            esac
        fi
    done
    if [ "${PAIOS_ENABLE_WECHAT:-0}" = 1 ] && [ "${PAIOS_ENABLE_OWNER_MAC:-0}" != 1 ]; then
        echo 'PAIOS_ENABLE_WECHAT=1 requires PAIOS_ENABLE_OWNER_MAC=1' >&2
        exit 2
    fi
    export COMPOSE_PROFILES
    : "${PAIOS_RELEASE_ROOT:?Set PAIOS_RELEASE_ROOT to an absolute path in .env}"
    : "${PAIOS_PROJECT:?Set PAIOS_PROJECT in .env}"
    for required_dir in "$PAIOS_RELEASE_ROOT" "${PAIOS_SECRETS_DIR:-}" "${PAIOS_TLS_DIR:-}"; do
        case "$required_dir" in /*) ;; *) echo "Managed single-host paths must be absolute: $required_dir" >&2; exit 2 ;; esac
    done
    repo_root=$(cd ../.. && pwd -P)
    current_link="$PAIOS_RELEASE_ROOT/current"
    if [ -e "$current_link" ] || [ -L "$current_link" ]; then
        current_real=$(realpath "$current_link")
        if [ "$repo_root" != "$current_real" ]; then
            echo "ALREADY_MANAGED: $current_link already points to $current_real" >&2
            echo "Upgrade with: python3 $current_link/deploy/cloud/release.py --config $release_config source/build/suites/accept/switch" >&2
            echo "Resume initial start: sh $current_link/deploy/cloud/build.sh --up --env-file $current_link/.release/env" >&2
            exit 2
        fi
    else
        python3 - "$repo_root" "$env_file" "$PAIOS_RELEASE_ROOT" "$release_config" <<'PY'
import os, shutil, subprocess, sys
from pathlib import Path
sys.path.insert(0, str(Path.cwd()))
import release, release_source
from watchdog_platform import atomic_json

checkout, env_path, root, config_path = map(Path, sys.argv[1:5])
commit = subprocess.run(['git', '-c', f'safe.directory={checkout}', '-C', str(checkout), 'rev-parse', 'HEAD'],
                        check=True, capture_output=True, text=True).stdout.strip()
root.mkdir(parents=True, mode=0o755, exist_ok=True)
repo = root / 'repo'
if not repo.exists():
    subprocess.run(['git', 'init', '--bare', str(repo)], check=True, capture_output=True)
subprocess.run(['git', '-C', str(repo), '-c', f'safe.directory={checkout}', 'fetch', '--no-tags', '--update-shallow',
                str(checkout), '+HEAD:refs/paios/initial'], check=True, capture_output=True)
target = root / 'releases' / commit[:8]
release_source.verify(repo, target) if target.exists() else release_source.materialize(repo, commit, root / 'releases')
runtime = {'PAIOS_RELEASE_ROOT': str(root), 'PAIOS_DEPLOYMENT': os.environ['PAIOS_DEPLOYMENT'],
           'PAIOS_PHONE_PROVIDER': os.environ['PAIOS_PHONE_PROVIDER'], 'COMPOSE_PROFILES': os.environ['COMPOSE_PROFILES'],
           'PAIOS_FRONT_LIVE_DIR': str(root / 'front-live')}
if os.environ.get('PAIOS_SINGLE_HOST_MAC_ROOT'):
    runtime['PAIOS_SINGLE_HOST_MAC_ROOT'] = os.environ['PAIOS_SINGLE_HOST_MAC_ROOT']
release_env = target / '.release/env'
release.write_env(release_env, release.read_env(env_path), runtime)
timing = root / 'watchdog-timing.json'
if not timing.is_file():
    shutil.copyfile(target / 'deploy/cloud/watchdog-timing.single-host.json', timing)
    timing.chmod(0o600)
public_env = {k: v for k, v in release.parse_env(release.read_env(release_env)).items() if not k.endswith('_API_KEY')}
config_path.parent.mkdir(parents=True, exist_ok=True)
atomic_json(config_path, {'root': str(root), 'stage': 'production', 'project': os.environ['PAIOS_PROJECT'],
    'profiles': [p for p in os.environ['COMPOSE_PROFILES'].split(',') if p], 'repo': str(repo),
    'build_public_env': public_env, 'native_root': str(root / 'hermes-native'), 'timing': str(timing)})
subprocess.run([sys.executable, str(target / 'deploy/cloud/release.py'), '--config', str(config_path),
                'adopt', str(target), '--env', str(release_env), '--commit', commit], check=True)
PY
        set -- --up --env-file "$current_link/.release/env" --builder "$builder"
        [ -z "$parents" ] || set -- "$@" --parents "$parents"
        exec sh "$current_link/deploy/cloud/build.sh" "$@"
    fi
    PAIOS_HERMES_NATIVE_ROOT=$(python3 -c 'import json,os,sys; p=sys.argv[1]; print(json.loads(open(p).read()).get("native_root") or os.path.join(sys.argv[2],"hermes-native") if os.path.isfile(p) else os.path.join(sys.argv[2],"hermes-native"))' "$release_config" "$PAIOS_RELEASE_ROOT")
    export PAIOS_HERMES_NATIVE_ROOT PAIOS_FRONT_LIVE_DIR="${PAIOS_FRONT_LIVE_DIR:-$PAIOS_RELEASE_ROOT/front-live}"
fi
# All official callers share the product guard; the internal child inherits admission.
if [ "${PAIOS_BUILD_DISK_GUARDED:-0}" != 1 ]; then
    set -- --builder "$builder"
    [ -z "$parents" ] || set -- "$@" --parents "$parents"
    [ "$up" = 0 ] || set -- "$@" --up --env-file "$env_file"
    exec python3 release_build.py "$(pwd)/build.sh" "$@"
fi
mirror=${PAIOS_BUILD_MAINLAND_MIRRORS:-0}
case "$mirror" in 0|1) ;; *) echo "PAIOS_BUILD_MAINLAND_MIRRORS must be 0 or 1" >&2; exit 1 ;; esac
if [ "$up" = 1 ]; then
    root=$(cd ../.. && pwd -P)
    mkdir -p "$PAIOS_HERMES_NATIVE_ROOT"
    prepare_mounts=$(python3 - "$root" "$PAIOS_HERMES_NATIVE_ROOT" "$PAIOS_SECRETS_DIR" "$PAIOS_TLS_DIR" "${HERMES_SOURCE:-}" <<'PY'
import shlex, sys
from pathlib import Path
root, native, secrets, tls = map(Path, sys.argv[1:5])
hermes_src = Path(sys.argv[5]) if sys.argv[5] and Path(sys.argv[5]).is_dir() else None
targets = [root, native]
for path, cap in ((secrets, True), (tls, False)):
    if str(path.parent) == '/':
        for p in (path, *([Path(f'{path}-capability')] if cap else [])):
            p.mkdir(mode=0o700, exist_ok=True); targets.append(p)
    else:
        path.parent.mkdir(parents=True, exist_ok=True); targets.append(path.parent)
chosen = []
for target in sorted(set(targets), key=lambda p: len(p.parts)):
    if not any(target == c or target.is_relative_to(c) for c in chosen):
        chosen.append(target)
flags = [f'-v {shlex.quote(f"{c}:{c}")}' for c in chosen]
if hermes_src and not any(hermes_src == c or hermes_src.is_relative_to(c) for c in chosen):
    flags.append(f'-v {shlex.quote(f"{hermes_src}:{hermes_src}:ro")}')
print(' '.join(flags))
PY
    )
    docker_build --build-arg PAIOS_BUILD_MAINLAND_MIRRORS="$mirror" -f Dockerfile.prepare -t paios-prepare:local ../..
    prepare() {
        eval "set -- $prepare_mounts \"\$@\""
        docker run --rm --env-file "$env_file" -e PAIOS_DEPLOYMENT=single-host -e PAIOS_PHONE_PROVIDER \
            -e HTTP_PROXY -e HTTPS_PROXY -e NO_PROXY -e http_proxy -e https_proxy -e no_proxy \
            -e PAIOS_HERMES_NATIVE_ROOT -e HERMES_SOURCE -w "$root/deploy/cloud" "$@"
    }
    prepare_run() { prepare paios-prepare:local "$@"; }
    prepare_run python3 prepare-secrets.py --bootstrap --uid 10000 --secrets-dir "$PAIOS_SECRETS_DIR" \
        --tls-dir "$PAIOS_TLS_DIR" --public-host "$PAIOS_PUBLIC_HOST" --public-ipv4 "$PAIOS_PUBLIC_IPV4"
fi
: "${PAIOS_GATEWAY_IMAGE:?Set an explicit candidate image tag}"
: "${PAIOS_HERMES_IMAGE:?Set an explicit candidate image tag}"
: "${PAIOS_FRONT_IMAGE:?Set an explicit candidate image tag}"
: "${PAIOS_WORKSHOP_IMAGE:?Set an explicit candidate image tag}"
check_images="$PAIOS_GATEWAY_IMAGE $PAIOS_HERMES_IMAGE $PAIOS_FRONT_IMAGE $PAIOS_WORKSHOP_IMAGE"
if [ "$up" = 1 ]; then
    : "${PAIOS_WATCHDOG_IMAGE:?Set an explicit candidate image tag}"
    check_images="$check_images $PAIOS_WATCHDOG_IMAGE"
elif [ -n "${PAIOS_WATCHDOG_IMAGE:-}" ]; then
    check_images="$check_images $PAIOS_WATCHDOG_IMAGE"
fi
images_ready=0
if [ "$up" = 1 ]; then
    images_ready=1
    for image in $check_images; do
        case "$image" in
            sha256:????????????????????????????????????????????????????????????????)
                [ "$(docker image inspect --format '{{.Id}}' "$image" 2>/dev/null || true)" = "$image" ] || images_ready=0 ;;
            *) images_ready=0 ;;
        esac
    done
fi
if [ "$images_ready" = 0 ]; then
    for image in $check_images; do
        case "$image" in *@*|*[!a-zA-Z0-9_./:-]*) echo "Build requires mutable image tags" >&2; exit 1 ;; esac
        case "${image##*/}" in *:*) ;; *) echo "Build requires explicit image tags" >&2; exit 1 ;; esac
    done
fi
if [ "$up" = 1 ]; then
    if [ "$images_ready" = 1 ]; then prepare_run python3 prepare-build.py --config-only; else prepare_run python3 prepare-build.py; fi
    old_ifs=$IFS; IFS=,; set -- $COMPOSE_PROFILES; IFS=$old_ifs
    profile_args=; for p in "$@"; do [ -z "$p" ] || profile_args="$profile_args --profile $p"; done
    # The host owns the persistent loop mount; the unprivileged prepare container cannot create it.
    python3 migrate.py prepare-workshop --compose compose.yaml --env-file "$env_file" $profile_args
elif command -v node >/dev/null 2>&1; then
    python3 prepare-build.py
else
    docker_build --build-arg PAIOS_BUILD_MAINLAND_MIRRORS="$mirror" -f Dockerfile.prepare -t paios-prepare:local ../..
    python3 - "$(cd ../.. && pwd -P)" "${PAIOS_HERMES_NATIVE_ROOT:-/srv/paios/hermes-native}" "${HERMES_SOURCE:-}" <<'PY'
import os, subprocess, sys
from pathlib import Path
root, native = Path(sys.argv[1]), Path(sys.argv[2])
native.mkdir(parents=True, exist_ok=True)
hermes_src = Path(sys.argv[3]) if sys.argv[3] and Path(sys.argv[3]).is_dir() else None
chosen = []
for target in sorted({root, native}, key=lambda p: len(p.parts)):
    if not any(target == c or target.is_relative_to(c) for c in chosen):
        chosen.append(target)
cmd = ['docker', 'run', '--rm', *(a for c in chosen for a in ('-v', f'{c}:{c}'))]
if hermes_src and not any(hermes_src == c or hermes_src.is_relative_to(c) for c in chosen):
    cmd += ['-v', f'{hermes_src}:{hermes_src}:ro']
for key in sorted(os.environ):
    if key.startswith('PAIOS_') or key in ('HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'no_proxy', 'HERMES_SOURCE', 'TZ'):
        cmd += ['-e', key]
cmd += ['-w', str(root / 'deploy/cloud'), 'paios-prepare:local', 'python3', 'prepare-build.py']
subprocess.run(cmd, check=True)
PY
fi
if [ "$images_ready" = 0 ]; then
    if [ -n "$parents" ]; then python3 build_images.py --builder "$builder" --parents "$parents"; else python3 build_images.py --builder "$builder"; fi
    if [ "$up" = 1 ]; then
        eval "$(python3 - "$env_file" <<'PY'
import os, shlex, subprocess, sys
from pathlib import Path
sys.path.insert(0, str(Path.cwd()))
import release
updates = {f'PAIOS_{r.upper()}_IMAGE': subprocess.run(['docker', 'image', 'inspect', '--format', '{{.Id}}',
           os.environ[f'PAIOS_{r.upper()}_IMAGE']], check=True, capture_output=True, text=True).stdout.strip()
           for r in ('gateway', 'hermes', 'front', 'workshop', 'watchdog')}
release.write_env(sys.argv[1], release.read_env(sys.argv[1]), updates)
print('\n'.join(f'export {k}={shlex.quote(v)}' for k, v in updates.items()))
PY
        )"
    fi
fi
typescript=$(docker run --rm --entrypoint node "$PAIOS_GATEWAY_IMAGE" -p 'require("/opt/paios/01-product-half-finished/backend/phase0/gateway/package.json").devDependencies.typescript')
docker run --rm --network none --read-only --user 10001:10001 --memory 512m --memory-swap 512m --cpus 1 \
    --tmpfs /workshop:rw,noexec,nosuid,nodev,size=64m,uid=10001,gid=10001,mode=0700 \
    --mount "type=bind,source=$(cd ../.. && pwd -P)/tests/hermes/workshop_typescript_probe.py,target=/probe.py,readonly" \
    --entrypoint python3 "$PAIOS_WORKSHOP_IMAGE" /probe.py --expected-version "$typescript"

if [ "$up" = 1 ]; then
    compose_file_args=$(python3 - "$PAIOS_FRONT_LIVE_DIR" "$env_file" <<'PY'
import shlex, sys
from pathlib import Path
sys.path.insert(0, str(Path.cwd()))
import watchdog_platform
from release_watchdog import compose_files
live = Path(sys.argv[1])
live.mkdir(parents=True, mode=0o755, exist_ok=True)
for name in ('front.conf', 'paios_roaming_guard.js'):
    src, dst = Path('.build') / name, live / name
    watchdog_platform.write_front(dst, src.read_bytes()) if dst.exists() else (dst.write_bytes(src.read_bytes()), dst.chmod(0o644))
print(' '.join(shlex.quote(arg) for arg in compose_files('compose.yaml', sys.argv[2])))
PY
    )
    mkdir -p -m 700 "${PAIOS_WATCHDOG_STATE_DIR:-/var/lib/paios/$PAIOS_PROJECT/release-watchdog}"
    compose() {
        eval "set -- $compose_file_args \"\$@\""
        docker compose -p "$PAIOS_PROJECT" --env-file "$env_file" --env-file .build/production.public.env "$@"
    }
    enabled_services=$(compose config --services)
    enabled_services=" $(printf '%s\n' "$enabled_services" | tr '\n' ' ') "
    all_services=$(compose --profile '*' config --services)
    disabled_services=
    for service in $all_services; do
        case "$enabled_services" in
            *" $service "*) ;;
            *) disabled_services="$disabled_services $service" ;;
        esac
    done
    if [ -n "$disabled_services" ]; then
        compose --profile '*' stop $disabled_services
    fi
    compose up -d --wait front postgres livekit
    prepare_run python3 single_host_models.py --keys "$PAIOS_SECRETS_DIR" | \
        compose run -T --rm --no-deps gateway node deploy/cloud/model-settings-project.ts \
            --directory /var/lib/paios/central-storage/model-settings \
            --master /run/secrets/model-settings-master.key --environment production \
            --output /var/lib/paios/model-projections --profile owner --revision current --group brain \
            --import /etc/paios/model-settings-import.json --bootstrap --keys-stdin --publish
    compose run -T --rm --no-deps gateway node deploy/cloud/model-settings-project.ts \
        --directory /var/lib/paios/central-storage/model-settings \
        --master /run/secrets/model-settings-master.key --environment production \
        --output /var/lib/paios/model-projections --profile workshop --revision current --group build --publish
    compose run --rm --no-deps gateway node \
        01-product-half-finished/backend/phase0/gateway/tools/mac-product-provision.ts init \
        --root /var/lib/paios --config /etc/paios/cloud.json
    compose run --rm --no-deps -T task-watchdog-token
    compose up -d --force-recreate --wait --wait-timeout 240
    # Gateway needs the API to initialize; Hermes discovers Gateway's MCP at process startup.
    # Complete that second phase only after the shared Gateway host is healthy.
    compose up -d --no-deps --force-recreate --wait --wait-timeout 240 hermes
    echo "Single-host services are ready. Pair a client as described in docs/first-run.md."
fi
