#!/bin/sh
# Run from the allowed source: health.sh https://<certificate-hostname>:18443
set -eu
test "$#" = 1
curl --noproxy '' --proxy "$1" \
    --connect-timeout 10 --max-time 30 --silent --show-error \
    --output /dev/null --write-out '%{http_code} %{time_connect} %{time_appconnect} %{time_total}\n' \
    https://api.openai.com/v1/models | awk '$1 != 401 {exit 1} {print}'
