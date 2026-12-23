#!/bin/sh
set -eu
if [ "$#" != 4 ]; then
    echo 'Usage: run.sh <mihomo-binary> <binary-sha256> <config.yaml> <provider.yaml>' >&2
    exit 2
fi
config=$(realpath "$3")
provider=$(realpath "$4")
for file in "$config" "$provider"; do
    if [ ! -f "$file" ] || [ "$(stat -c '%u:%a' "$file")" != 10000:600 ]; then
        echo 'Config and provider files must be regular files owned by UID 10000 with mode 0600.' >&2
        exit 2
    fi
done

docker image inspect alpine:3.22 >/dev/null
python3 - "$1" "$2" <<'PY'
import hashlib
import io
from pathlib import Path
import subprocess
import sys
import tarfile

binary = Path(sys.argv[1]).read_bytes()
if hashlib.sha256(binary).hexdigest() != sys.argv[2].lower():
    sys.exit("mihomo binary SHA-256 mismatch")

dockerfile = b"""FROM alpine:3.22
COPY mihomo /usr/local/bin/mihomo
ENTRYPOINT ["/usr/local/bin/mihomo", "-d", "/state", "-f", "/state/config.yaml"]
"""
context = io.BytesIO()
with tarfile.open(fileobj=context, mode="w") as archive:
    for name, data, mode in (("Dockerfile", dockerfile, 0o644), ("mihomo", binary, 0o555)):
        entry = tarfile.TarInfo(name)
        entry.size, entry.mode = len(data), mode
        archive.addfile(entry, io.BytesIO(data))
subprocess.run(["docker", "build", "--pull=false", "--network=none", "-t", "paios-egress", "-"],
               input=context.getbuffer(), check=True)
PY

docker run -d --pull=never --name paios-egress --network paios_default --network-alias paios-egress \
    --user 10000:10000 --memory 128m --restart unless-stopped --read-only --log-driver none \
    --tmpfs /state:rw,nosuid,nodev,noexec,size=8m,uid=10000,gid=10000,mode=0700 \
    --mount "type=bind,src=$config,dst=/state/config.yaml,readonly" \
    --mount "type=bind,src=$provider,dst=/state/provider.yaml,readonly" paios-egress
