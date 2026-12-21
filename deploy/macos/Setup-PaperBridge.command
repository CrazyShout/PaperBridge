#!/bin/sh
set -eu
cd "$(dirname "$0")"
if ! python3 -E -s -B -c 'import sys; sys.exit(sys.version_info < (3,9))' 2>/dev/null; then
  echo '需要 Python 3.9 或更高版本，请先安装并重试。'
  exit 1
fi
exec python3 -E -s -B scripts/setup_macos.py "$@"
