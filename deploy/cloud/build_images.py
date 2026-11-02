"""Serial buildx image builds; optional exact, checked parent images retain release layers."""
import argparse
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import tarfile
import tempfile
import time

from release_build import ensure_builder

ROOT = Path(__file__).resolve().parents[2]
CLOUD = ROOT / 'deploy/cloud'
ROLES = ('gateway', 'hermes', 'front', 'workshop', 'watchdog')
INTEGRATION = '01-product-half-finished/backend/services/personal-aios-integration'


def run(command, **kwargs):
    return subprocess.run(command, check=True, **kwargs)


def output(command):
    return run(command, capture_output=True, text=True).stdout.strip()


def instructions(text):
    """Join Dockerfile continuations without changing their shell or JSON arguments."""
    return [line for line in text.replace('\\\n', ' ').splitlines() if line and not line.startswith('#')]


def blob(path):
    return output(['git', 'hash-object', str(ROOT / path)])


def parent_contract(path):
    parents = json.loads(Path(path).read_text())
    if parents['schema'] != 'paios.build-parents.v1' or set(parents['images']) != set(ROLES):
        raise ValueError('BUILD_PARENT_CONTRACT')
    for name, expected in parents['inputs'].items():
        if blob(name) != expected:
            raise ValueError('BUILD_PARENT_INPUT_CHANGED: ' + name)
    lock = json.loads((ROOT / 'integrations/hermes/personal_aios/producer.lock.json').read_text())
    if {key: lock[key] for key in parents['producer']} != parents['producer']:
        raise ValueError('BUILD_PARENT_NATIVE_DEPENDENCIES_CHANGED')
    for image in parents['images'].values():
        if not re.fullmatch(r'sha256:[a-f0-9]{64}', image):
            raise ValueError('BUILD_PARENT_NOT_IMMUTABLE')
        if output(['docker', 'image', 'inspect', '--format', '{{.Id}}', image]) != image:
            raise ValueError('BUILD_PARENT_ID_MISMATCH')
    return parents


def layout(image, directory):
    """Export the local containerd image store as OCI, without a registry resolution."""
    directory.mkdir()
    process = subprocess.Popen(['docker', 'image', 'save', image], stdout=subprocess.PIPE)
    try:
        with tarfile.open(fileobj=process.stdout, mode='r|') as archive:
            archive.extractall(directory, filter='data')
    finally:
        process.stdout.close()
        code = process.wait()
    if code:
        raise subprocess.CalledProcessError(code, process.args)
    if not (directory / 'oci-layout').is_file():
        raise ValueError('BUILD_REQUIRES_OCI_IMAGE_STORE')
    return 'oci-layout://' + str(directory) + '@' + image


def native_removals(parent, source):
    """Tracked paths of the parent's locked native tree that the new locked tree no longer has."""
    old = output(['docker', 'run', '--rm', '--network', 'none', '--entrypoint', 'git', parent,
                  '-c', 'safe.directory=/opt/hermes', '-C', '/opt/hermes', 'ls-tree', '-r', '-z', '--name-only', 'HEAD'])
    new = output(['git', '-C', str(source), 'ls-tree', '-r', '-z', '--name-only', 'HEAD'])
    return sorted(set(old.split('\0')) - set(new.split('\0')) - {''})


def overlay(role, refresh, native_remove=()):
    source = instructions((CLOUD / ('Dockerfile.' + role)).read_text())
    if role == 'hermes':
        source = source[source.index('FROM paios-hermes-base:locked') + 1:]
    copies = [line for line in source if line.startswith('COPY ') and '--from=' not in line]
    lines = ['FROM source_parent', 'USER root', 'ARG PAIOS_BUILD_MAINLAND_MIRRORS=0']
    if role == 'gateway':
        lines += ['WORKDIR /opt/paios']
    lines += copies
    if role == 'hermes':
        if any(Path(name).is_absolute() or '..' in Path(name).parts for name in native_remove):
            raise ValueError('BUILD_PARENT_NATIVE_PATH')
        if native_remove:
            lines += ['RUN ' + json.dumps(['rm', *['/opt/hermes/' + name for name in native_remove]])]
        lines += ['COPY --from=hermes_native /hermes/ /opt/hermes/',
                  'RUN node /opt/paios/integrations/hermes/verify-producer.mjs --check-running /opt/hermes']
    if refresh and role == 'gateway':
        lines += [line for line in source if line.startswith('RUN ') and 'pnpm install' in line]
    if refresh and role == 'workshop':
        lines += [line for line in source if line.startswith('COPY --from=gateway_runtime ') and 'node_modules' in line]
    # Runtime metadata is owned by the official Dockerfile, including newly added ENV values.
    lines += [line for line in source if line.startswith(('ENV ', 'CMD ', 'ENTRYPOINT '))]
    if role == 'gateway':
        lines += ['USER paios']
    return '\n'.join(lines) + '\n'


def build(builder, dockerfile, tag, contexts=(), context=ROOT, mirror='0'):
    command = ['docker', 'buildx', 'build', '--builder', builder, '--progress=plain',
               '--provenance=false', '--load', '--network=host', '--build-arg',
               'PAIOS_BUILD_MAINLAND_MIRRORS=' + mirror]
    for name in ('HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'no_proxy'):
        command += ['--build-arg', name]
    for name, value in contexts:
        command += ['--build-context', name + '=' + value]
    started = time.monotonic()
    run([*command, '-f', str(dockerfile), '-t', tag, str(context)])
    image = json.loads(output(['docker', 'image', 'inspect', tag]))[0]
    seconds = round(time.monotonic() - started, 3)
    print('build_wall_seconds image=%s seconds=%s' % (tag, seconds), flush=True)
    return dict(tag=tag, id=image['Id'], size_bytes=image['Size'], seconds=seconds)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--parents')
    parser.add_argument('--builder', default=os.environ.get('PAIOS_BUILD_BUILDER', 'paios-build'))
    args = parser.parse_args()
    tags = {role: os.environ['PAIOS_' + role.upper() + '_IMAGE'] for role in ROLES
            if 'PAIOS_' + role.upper() + '_IMAGE' in os.environ}
    for tag in tags.values():
        if not re.fullmatch(r'[a-zA-Z0-9_./-]+:[a-zA-Z0-9_.-]+', tag):
            raise ValueError('BUILD_REQUIRES_EXPLICIT_MUTABLE_TAG')
    parents = parent_contract(args.parents) if args.parents else None
    ensure_builder(args.builder)
    commit = os.environ.get('PAIOS_BUILD_COMMIT') or output(['git', '-C', str(ROOT), 'rev-parse', 'HEAD'])
    result = dict(schema='paios.image-build.v1', commit=commit, builder=args.builder,
                  parents=parents['images'] if parents else {}, started_at=datetime.now(timezone.utc).isoformat(), images={})
    mirror = os.environ.get('PAIOS_BUILD_MAINLAND_MIRRORS', '0')
    with tempfile.TemporaryDirectory(prefix='image-contexts-', dir=CLOUD / '.build') as temporary, \
            tempfile.TemporaryDirectory(prefix='hermes-context-') as native_context:
        work = Path(temporary)
        refresh = parents and blob(INTEGRATION + '/package-lock.json') != parents['integration_lock']
        base_tag = 'paios-hermes-base:' + tags['hermes'].rsplit(':', 1)[1]
        if not parents:
            result['hermes_base'] = build(args.builder, CLOUD / '.build/hermes-base.Dockerfile', base_tag,
                                          context=(CLOUD / '.build/hermes').resolve(), mirror=mirror)
        for role in ROLES:
            if role not in tags:
                continue
            dockerfile = CLOUD / ('Dockerfile.' + role)
            contexts = []
            if parents:
                contexts.append(('source_parent', layout(parents['images'][role], work / role)))
                dockerfile = work / (role + '.Dockerfile')
                removals = native_removals(parents['images'][role], CLOUD / '.build/hermes') if role == 'hermes' else ()
                dockerfile.write_text(overlay(role, refresh, removals))
                if role == 'hermes':
                    # A wrapper root keeps upstream .dockerignore unchanged while including all tracked files and .git.
                    shutil.copytree((CLOUD / '.build/hermes').resolve(), Path(native_context) / 'hermes', symlinks=True)
                    contexts.append(('hermes_native', native_context))
            elif role == 'hermes':
                contexts.append(('paios-hermes-base:locked', layout(result['hermes_base']['id'], work / 'base')))
            if role == 'workshop' and (not parents or refresh):
                contexts.append(('gateway_runtime', layout(result['images']['gateway']['id'], work / 'gateway-runtime')))
            result['images'][role] = build(args.builder, dockerfile, tags[role], contexts,
                                           mirror='0' if role == 'hermes' else mirror)
    result['finished_at'] = datetime.now(timezone.utc).isoformat()
    if os.environ.get('PAIOS_BUILD_RECEIPT'):
        Path(os.environ['PAIOS_BUILD_RECEIPT']).write_text(json.dumps(result, indent=2) + '\n')
    return result


if __name__ == '__main__':
    main()
