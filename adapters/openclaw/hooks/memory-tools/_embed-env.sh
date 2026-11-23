# Read the package-owned parser at shell startup, before any long-running work.
embed_parser="$SCRIPT_DIR/../../../../core/dry-run.mjs"
embed_parser_source=''
if [ -f "$embed_parser" ] && [ ! -L "$embed_parser" ] && [ -r "$embed_parser" ]; then
    embed_parser_source="$(< "$embed_parser")"
fi
readonly embed_parser_source
unset embed_parser

# A missing or non-working parser cannot authorise any mutation.
dry_run_probe() {
    local program result
    [ -n "$embed_parser_source" ] || return 0
    program="$embed_parser_source"$'\n'"if (!$1) console.log('off');"
    result="$(node --input-type=module -e "$program")" || return 0
    [ "$result" != off ]
}

embed_dry_run() {
    dry_run_probe 'isEmbedDryRun(process.env.EMBED_DRY_RUN)'
}

observation_dry_run() {
    dry_run_probe 'observationDryRun()'
}

# Keep a dry-run requested by the caller. Otherwise the last file wins.
load_embed_env() {
    local inherited_dry_run=false _env_file
    if embed_dry_run; then inherited_dry_run=true; fi
    set -a
    for _env_file in ~/io-data/.env ~/.the-brain/.env "${BRAIN_ENV_FILE:-}"; do
        if [ -n "$_env_file" ] && [ -f "$_env_file" ]; then
            . "$_env_file"
        fi
    done
    set +a
    if [ "$inherited_dry_run" = true ]; then
        export EMBED_DRY_RUN=true
    fi
}
