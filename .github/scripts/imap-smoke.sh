#!/usr/bin/env bash
# Artifact smoke for the postern-imap image (#543), ONE script for both publishing modes so they
# cannot drift. The only input is the image reference to run:
#   imap-smoke.sh <image reference> <expected architecture: amd64|arm64>
# imap-image.yml calls it on a locally loaded image (plain push to main) and on `IMAGE@<platform
# image digest>` after a pull (publishing run), so the thing smoked is the thing that was pushed.
# Checks: the image architecture, `import posternimap.server`, and an IMAP `* OK` greeting from a
# running container (stub env, no credentials, no network to a real store).
set -euo pipefail

image="${1-}"
arch="${2:?usage: imap-smoke.sh <image reference> <amd64|arm64>}"
[[ "$arch" =~ ^(amd64|arm64)$ ]] || { echo "smoke: bad architecture: ${arch}" >&2; exit 2; }

# The image argument reaches `docker image inspect` and `docker run`, so it is refused here, before any
# docker call, unless it is a plain image reference: [registry[:port]/]repo[:tag][@sha256:<64 hex>], with a
# lowercase repo path as the OCI distribution grammar requires. A leading `-` would read as a docker flag.
[ -n "$image" ] || { echo "smoke: empty image reference" >&2; exit 2; }
case "$image" in -*) echo "smoke: image reference starts with '-': ${image}" >&2; exit 2 ;; esac
comp='[a-z0-9]+((\.|_|__|-+)[a-z0-9]+)*'
host='[a-z0-9]([a-z0-9.-]*[a-z0-9])?(:[0-9]+)?'
tag='[A-Za-z0-9_][A-Za-z0-9._-]{0,127}'
ref_re="^(${host}/)?${comp}(/${comp})*(:${tag})?(@sha256:[0-9a-f]{64})?\$"
[[ "$image" =~ $ref_re ]] || { echo "smoke: not a plain image reference: ${image}" >&2; exit 2; }

echo "smoke[${arch}]: image=${image}"
got="$(docker image inspect -f '{{.Architecture}}' "$image")"
[ "$got" = "$arch" ] || { echo "smoke[${arch}]: the image is ${got}, not ${arch}" >&2; exit 1; }

echo "smoke[${arch}]: import posternimap.server"
docker run --rm "$image" python -c "import posternimap.server"

name="postern-imap-smoke-${GITHUB_SHA:0:7}-${arch}"
# shellcheck disable=SC2329  # invoked by the EXIT trap
cleanup() { docker rm -f "$name" >/dev/null 2>&1 || true; }
trap cleanup EXIT

# Plain IMAP on an unprivileged port; TLS paths unset. POSTERN_API_URL
# is required by config but is never contacted for the greeting.
docker run -d --name "$name" \
  -e POSTERN_API_URL=http://127.0.0.1:9 \
  -e POSTERN_IMAP_HOST=0.0.0.0 \
  -e POSTERN_IMAP_PORT=1143 \
  -p 127.0.0.1:1143:1143 \
  "$image"

greeting=""
for _ in $(seq 1 30); do
  if greeting=$(timeout 2 bash -c 'exec 3<>/dev/tcp/127.0.0.1/1143; IFS= read -r line <&3; printf %s "$line"' 2>/dev/null); then
    if grep -qE '^\* OK' <<< "$greeting"; then
      echo "smoke[${arch}]: IMAP greeting ok: ${greeting}"
      exit 0
    fi
  fi
  # Still starting, or crashed -- bail early if the container died.
  if [ "$(docker inspect -f '{{.State.Running}}' "$name" 2>/dev/null || true)" != true ]; then
    echo "smoke[${arch}]: container exited before greeting" >&2
    docker logs "$name" >&2 || true
    exit 1
  fi
  sleep 0.5
done
echo "smoke[${arch}]: no IMAP * OK greeting from ${image}" >&2
docker logs "$name" >&2 || true
exit 1
