# Sourced by build-context.sh and compress-era.sh after MEMORY_DIR is set.
ERA_HELPER="$SCRIPT_DIR/_era-state.mjs"
ERA_DEFAULTS="$SCRIPT_DIR/../../../../templates/live-state.json"
ERA_STAGE=

era_run() {
    node "$ERA_HELPER" "$MEMORY_DIR" "$@"
}

# The lock lives outside generations and is shared with direct compression.
# A child locks the open description inherited on fd 9 from this shell.
era_lock() {
    exec 9>"$MEMORY_DIR/.live-block.lock" || return 2
    if command -v flock >/dev/null 2>&1; then
        flock -n 9
    elif command -v perl >/dev/null 2>&1; then
        perl -e 'use Fcntl qw(:flock); open(my $fh, "<&=", 9) or exit 2;
                 exit(flock($fh, LOCK_EX | LOCK_NB) ? 0 : ($!{EWOULDBLOCK} ? 1 : 3))'
    else
        return 2
    fi
}

era_seed_default_state() {
    cp "$ERA_DEFAULTS" "$ERA_STAGE/live-state.json"
}

era_begin() {
    local old="$1"
    ERA_STAGE="$(mktemp -d "$MEMORY_DIR/.era-stage.XXXXXXXX")" || return
    if [ -f "$old/live-state.json" ]; then
        cp "$old/live-state.json" "$ERA_STAGE/live-state.json" || return
    else
        era_seed_default_state || return
    fi
    if [ -f "$old/era-summary.md" ]; then
        cp "$old/era-summary.md" "$ERA_STAGE/era-summary.md" || return
    else
        : > "$ERA_STAGE/era-summary.md" || return
    fi
    if [ -f "$old/era-summary.meta.json" ]; then
        cp "$old/era-summary.meta.json" "$ERA_STAGE/era-summary.meta.json" || return
    else
        printf '{}\n' > "$ERA_STAGE/era-summary.meta.json" || return
    fi
}

era_discard() {
    if [ -n "$ERA_STAGE" ]; then
        era_run discard "${ERA_STAGE##*/}"
    fi
}
