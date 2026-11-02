#!/bin/sh
# Run as root: install.sh <allowed IPv4> <existing fullchain> <existing key>
set -eu
test "$(id -u)" = 0
test "$#" = 3
python3 -c 'import ipaddress,re,sys; ipaddress.IPv4Address(sys.argv[1]); assert all(re.fullmatch(r"/[A-Za-z0-9_./:-]+", p) for p in sys.argv[2:])' "$@"
test -s "$2"
test -s "$3"
openssl x509 -checkend 86400 -noout -in "$2"
if ! systemctl is-active --quiet paios-openai-connect.service; then
    if ss -H -ltn 'sport = :18443' | grep -q .; then
        echo 'Port 18443 already occupied' >&2
        exit 1
    fi
fi
install -d -m 755 /opt/paios-openai-connect
install -m 644 relay.py /opt/paios-openai-connect/relay.py
install -m 644 paios-openai-connect.service /etc/systemd/system/
install -m 644 paios-openai-connect-certificates.path paios-openai-connect-certificates.service /etc/systemd/system/
install -d -m 755 /etc/systemd/system/paios-openai-connect.service.d
printf '[Service]\nEnvironment=RELAY_SOURCE_IPV4=%s\nLoadCredential=certificate:%s\nLoadCredential=private-key:%s\n' "$1" "$2" "$3" > /etc/systemd/system/paios-openai-connect.service.d/site.conf
install -d -m 755 /etc/systemd/system/paios-openai-connect-certificates.path.d
printf '[Path]\nPathChanged=%s\nPathChanged=%s\n' "$2" "$3" > /etc/systemd/system/paios-openai-connect-certificates.path.d/site.conf
systemctl daemon-reload
systemctl enable --now paios-openai-connect.service
systemctl restart paios-openai-connect.service
systemctl is-active --quiet paios-openai-connect.service
systemctl enable paios-openai-connect-certificates.path
systemctl restart paios-openai-connect-certificates.path
