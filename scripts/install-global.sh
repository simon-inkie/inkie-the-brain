#!/usr/bin/env bash
# Link the built CLI into a user prefix (default: ~/.local).
# Usage: scripts/install-global.sh [--prefix DIR]

set -euo pipefail

SCRIPT_DIR="$(cd -P "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd -P "$SCRIPT_DIR/.." && pwd)"
APP_ROOT="$ROOT/dist"
PREFIX="$HOME/.local"
case "$#" in
    0) ;;
    2) [ "$1" = "--prefix" ] && [ -n "$2" ] || { echo "usage: $0 [--prefix DIR]" >&2; exit 1; }; PREFIX="$2" ;;
    *) echo "usage: $0 [--prefix DIR]" >&2; exit 1 ;;
esac
SOURCE="$APP_ROOT/bin/the-brain"
TARGET_DIR="$PREFIX/bin"
TARGET="$TARGET_DIR/the-brain"

if [ ! -x "$SOURCE" ] || [ -L "$SOURCE" ]; then
    echo "install-global: built launcher missing or invalid at $SOURCE. Build or reinstall the package." >&2
    exit 2
fi

mkdir -p "$TARGET_DIR"

# If target already exists and points at us, we're done.
if [ -L "$TARGET" ]; then
    CURRENT="$(readlink "$TARGET")"
    if [ "$CURRENT" = "$SOURCE" ]; then
        echo "install-global: $TARGET → $SOURCE already current"
    else
        echo "install-global: replacing $TARGET (was → $CURRENT)"
        ln -sfn "$SOURCE" "$TARGET"
    fi
elif [ -e "$TARGET" ]; then
    echo "install-global: $TARGET exists and is not a symlink — refusing to overwrite. Remove it and re-run." >&2
    exit 1
else
    ln -s "$SOURCE" "$TARGET"
    echo "install-global: linked $TARGET → $SOURCE"
fi

# Report the link directory if it is missing from PATH.
case ":$PATH:" in
    *":$TARGET_DIR:"*)
        ;;
    *)
        echo
        echo "⚠️  $TARGET_DIR is not on your PATH."
        echo "   Add this to your shell rc file (~/.bashrc / ~/.zshrc):"
        echo
        printf '      export PATH=%q:$PATH\n' "$TARGET_DIR"
        echo
        echo "   Then source the rc file or open a new shell. Until then, invoke"
        echo "   the CLI with the full path: $TARGET agent init <name>"
        ;;
esac

echo
echo "Try it:  the-brain --help"
