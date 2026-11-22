#!/usr/bin/env bash
# Compatibility entry for the full index. The normal CLI owns mode selection
# and all runtime configuration.
set -euo pipefail

ROOT="$(cd -P "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
if [[ "${WORKSPACE_ROOT:-}" =~ [^[:space:]] ]]; then
    exec "$ROOT/bin/the-brain" reindex --plan
fi
exec "$ROOT/bin/the-brain" index
