#!/usr/bin/env bash
# Starts an image, waits until it answers and checks the version it reports.
# Usage: try-image.sh <image> <version> [port]
set -euo pipefail

image=$1
version=$2
port=${3:-3000}

container=$(docker run --detach --publish "127.0.0.1:$port:3000" "$image")
trap 'docker rm --force --volumes "$container" > /dev/null' EXIT

for _ in {1..30}; do
  if health=$(curl --fail --silent "http://127.0.0.1:$port/health"); then
    echo "$health"
    jq --exit-status --arg version "$version" '.ok and .db and .version == $version' <<<"$health" >/dev/null
    curl --fail --silent --output /dev/null "http://127.0.0.1:$port/setup"
    exit 0
  fi
  sleep 1
done

echo "No answer after 30 seconds" >&2
docker logs "$container" >&2
exit 1
