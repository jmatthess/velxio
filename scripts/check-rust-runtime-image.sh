#!/usr/bin/env bash
# Verify an already built or pulled image without publishing or exposing ports.
set -euo pipefail

image=${1:?Usage: check-rust-runtime-image.sh IMAGE [--peripherals]}
if (( $# > 2 )) || [[ -n "${2:-}" && "$2" != --peripherals ]]; then
    printf 'Usage: check-rust-runtime-image.sh IMAGE [--peripherals]\n' >&2
    exit 2
fi
script_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
repo_dir=$(dirname -- "$script_dir")
image_id=$(docker image inspect "$image" --format '{{.Id}}')
docker image inspect "$image_id" --format 'Image ID: {{.Id}} ({{.Os}}/{{.Architecture}})'
container=$(docker run -d -e VELXIO_RUST_ENABLE=1 "$image_id")
trap 'docker rm -fv "$container" >/dev/null' EXIT

for attempt in {1..120}; do
    if docker exec "$container" curl -fsS http://127.0.0.1/health 2>/dev/null; then
        printf '\n'
        docker exec -e VELXIO_CHECK_S3="${VELXIO_CHECK_S3:-0}" -i "$container" python - < "$script_dir/check-rust-runtime.py"
        docker rm -fv "$container" >/dev/null
        trap - EXIT
        if [[ "${2:-}" == --peripherals ]]; then
            docker run --rm --entrypoint bash \
                -v "$repo_dir/test/backend:/tmp/backend-tests:ro" \
                -v "$repo_dir/pytest.ini:/tmp/pytest.ini:ro" \
                -e VELXIO_REQUIRE_C6=1 -e VELXIO_REQUIRE_RUST=1 \
                "$image_id" -ec '
                    python -m pip install -q pytest pytest-asyncio
                    python -m pytest -c /tmp/pytest.ini -p no:cacheprovider \
                        /tmp/backend-tests/integration/test_esp32c6_rust_spi.py \
                        /tmp/backend-tests/integration/test_esp32c6_rust_i2c.py
                '
        fi
        exit 0
    fi
    sleep 5
done
docker logs --tail 80 "$container"
exit 1
