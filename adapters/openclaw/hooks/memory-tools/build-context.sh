#!/bin/bash
# build-context.sh - Publish a generated legacy memory block as a bounded three-zone view.
#
# Three zones, oldest → newest, top → bottom:
#   1. Era Summary       - fused narrative of reflections older than the hot zone
#                          (compressed by compress-era.sh at level 0-3 under
#                          budget pressure). Selected by memory/.era-current.
#   2. Recent Reflections - last K reflections verbatim. K = hotReflectionCount.
#   3. Unprocessed Observations - bullets from observation files newer than
#                          the latest reflection's mtime.
#
# The authored MEMORY.md is independent. This script publishes memory/.brain-live.md.
#
# Atomic against concurrent invocations of itself via an flock(2) lock on
# memory/.live-block.lock (taken with flock(1) or perl; see the lock block).
#
# Called automatically by observe.sh and reflect.sh; can also be invoked manually.

set -euo pipefail
export LC_ALL=C.UTF-8
set +a
unset ERA_SNAPSHOT BLOCK block obs_block obs_body obs_entry obs_trunc full gist_content

# --- --emit mode (used by the agy adapter) ---
# With --emit the assembled three-zone block is printed to stdout and the
# script exits. Pure read of the memory state: no generated block publication, no era
# rebuild, no live-state writes. PreInvocation fires per MODEL CALL, so any
# mutation here would run many times a turn; era/budget maintenance stays with
# the publication path (observe.sh / reflect.sh).
#
# --- --cached mode (observation cache-split) ---
# --cached is --emit (pure read, no publication / no era rebuild / no live-state
# write) PLUS one suppression that makes the block belong in the CACHED
# SessionStart prefix rather than the per-turn fresh zone: no "Current time:"
# wall-clock stamp, because NOW, the per-turn dynamic line, is the single
# source of current time and a frozen stamp here only invites the staleness
# misread. Implies EMIT_MODE so it rides the --emit dispatch.
#
# In --cached mode, Zone 2 (Recent Reflections) is assembled as budget-capped
# GISTs (first ~500 chars of each reflection, newest-first) rather than
# verbatim bodies. The total --cached output target is < 9,500 chars. Full
# reflection bodies remain on disk and are reachable via semantic recall.
# Budget priority: era (full) > unprocessed obs (full) > reflection gists.
EMIT_MODE=false
CACHED_MODE=false
for arg in "$@"; do
    case "$arg" in
        --emit) EMIT_MODE=true ;;
        --cached) EMIT_MODE=true; CACHED_MODE=true ;;
    esac
done

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
# shellcheck source=_log.sh
source "$SCRIPT_DIR/_log.sh" 2>/dev/null || true

# Override any inherited BRAIN_COMPONENT (e.g. from observe.sh parent) so
# our log entries are correctly tagged.
export BRAIN_COMPONENT="build-context.sh"

MEMORY_DIR="${MEMORY_DIR:-$(dirname "$SCRIPT_DIR")}"
source "$SCRIPT_DIR/_era-state.sh"

log info "enter" "{\"memoryDir\":\"$MEMORY_DIR\"}"
OBS_DIR="$MEMORY_DIR/observations"
REF_DIR="$MEMORY_DIR/reflections"
COMPRESS_ERA="$SCRIPT_DIR/compress-era.sh"
run_compressor() {
    "$COMPRESS_ERA" "$@"
}

ANCHOR_START="<!-- IO_LIVE_START -->"
ANCHOR_END="<!-- IO_LIVE_END -->"

# Read-only callers capture one generation without acquiring the writer lock.
if [ "$EMIT_MODE" != "true" ]; then
    lock_rc=0
    era_lock || lock_rc=$?
    if [ "$lock_rc" -eq 1 ]; then
        echo "build-context.sh: another instance is running, skipping" >&2
        exit 0
    elif [ "$lock_rc" -ne 0 ]; then
        echo "build-context.sh: no usable era writer lock" >&2
        exit 1
    fi
    era_selected="$(era_run selected)"
    ERA_FILE="$era_selected/era-summary.md"
    LIVE_STATE_FILE="$era_selected/live-state.json"
else
    ERA_SNAPSHOT="$(era_run snapshot)"
fi
BLOCK_PENDING=
ABSORB_DIR=

cleanup() {
    if [ -n "$BLOCK_PENDING" ]; then rm -f -- "$BLOCK_PENDING" || true; fi
    era_discard
}

# Detect the stat flavour once. GNU stat takes -c %Y; BSD stat takes -f %m.
# Probing per call would be unsafe: on GNU stat -f means filesystem status and
# %m is read as a file name. file_mtime prints the mtime in epoch seconds, or
# fails with no output; callers default a missing mtime to 0 (see mtime_of).
if stat -c %Y . >/dev/null 2>&1; then
    file_mtime() { stat -c %Y "$1" 2>/dev/null; }
elif stat -f %m . >/dev/null 2>&1; then
    file_mtime() { stat -f %m "$1" 2>/dev/null; }
else
    file_mtime() { return 1; }
fi

# mtime of $1 as an integer, 0 if it cannot be read (e.g. the file vanished
# between listing and stat), so numeric comparisons never see an empty string.
mtime_of() {
    local mt
    mt="$(file_mtime "$1" || true)"
    case "$mt" in ''|*[!0-9]*) mt=0 ;; esac
    echo "$mt"
}

if [ "$EMIT_MODE" != "true" ]; then
    trap cleanup EXIT
    era_begin "$era_selected"
    ERA_FILE="$ERA_STAGE/era-summary.md"
    LIVE_STATE_FILE="$ERA_STAGE/live-state.json"
    ERA_COVERED="$(jq -c '
        .eraCoveredReflections |
        if . == null or (type == "array" and all(.[]; type == "string")) then .
        else error("invalid exact era coverage") end' "$LIVE_STATE_FILE")"
fi

# --- Read live-state.json ---

read_state() {
    if [ "$EMIT_MODE" = "true" ]; then
        jq -r ".state.$1" <<< "$ERA_SNAPSHOT"
    else
        jq -r ".$1" "$LIVE_STATE_FILE"
    fi
}

read_summary() {
    if [ "$EMIT_MODE" = "true" ]; then
        jq -r '.summary' <<< "$ERA_SNAPSHOT"
    elif [ -s "$ERA_FILE" ]; then
        cat "$ERA_FILE"
    fi
}

HOT_K=$(read_state hotReflectionCount)
ERA_LEVEL=$(read_state eraCompressionLevel)
SOFT_BUDGET=$(read_state softBudgetChars)
HARD_BUDGET=$(read_state hardBudgetChars)
MIN_HOT=$(read_state minHotReflectionCount)
MAX_LEVEL=$(read_state maxEraCompressionLevel)

reflection_names() {
    local file
    for file in "$@"; do printf '%s\0' "${file##*/}"; done |
        jq -Rsc 'split("\u0000") | map(select(length > 0))'
}

rebuild_era() {
    local level="$1" mode="$2" reflection included
    shift 2
    [ "$#" -gt 0 ] || return 0
    ABSORB_DIR="$(mktemp -d "$ERA_STAGE/inputs.XXXXXXXX")" || return
    for reflection in "$@"; do
        ln -s "$reflection" "$ABSORB_DIR/${reflection##*/}" || return
    done
    included="$(reflection_names "$@")" || return
    printf '%s\n' "$included" > "$ABSORB_DIR/.expected-reflections.json" || return
    run_compressor "$level" "$ABSORB_DIR" --stage-output "$ERA_STAGE" ${mode:+"$mode"} || return
    [ -s "$ERA_FILE" ] && [ -s "$ERA_STAGE/era-summary.meta.json" ] || return 1
    if [ "$mode" = "--fresh" ]; then
        ERA_COVERED="$included"
    else
        ERA_COVERED="$(jq -cn --argjson old "$ERA_COVERED" --argjson included "$included" '
            (($old // []) + $included) | unique')" || return
    fi
    rm -rf -- "$ABSORB_DIR" || return
    ABSORB_DIR=
}


# --- Gather reflections ---

REFLECTIONS=()
for reflection in "$REF_DIR"/*.md; do
    if [ -f "$reflection" ] && [ ! -L "$reflection" ]; then REFLECTIONS+=("$reflection"); fi
done

REFL_COUNT=${#REFLECTIONS[@]}

# Slice into HOT (last K) and ELDER (everything older)
ELDER=()
HOT=()
if [ "$REFL_COUNT" -le "$HOT_K" ]; then
    HOT=(${REFLECTIONS[@]+"${REFLECTIONS[@]}"})
else
    ELDER_COUNT=$((REFL_COUNT - HOT_K))
    ELDER=("${REFLECTIONS[@]:0:ELDER_COUNT}")
    HOT=("${REFLECTIONS[@]:ELDER_COUNT}")
fi

ELDER_COUNT=${#ELDER[@]}
HOT_COUNT=${#HOT[@]}

# --- Fold elders missing from exact coverage ---
if [ "$EMIT_MODE" != "true" ] && [ "$ELDER_COUNT" -gt 0 ]; then
    NEW_ABSORB=()
    if [ "$ERA_COVERED" = "null" ] || [ ! -s "$ERA_FILE" ]; then
        NEW_ABSORB=("${ELDER[@]}")
        MODE=--fresh
    else
        ELDER_NAMES="$(reflection_names "${ELDER[@]}")"
        UNCOVERED="$(jq -cn --argjson names "$ELDER_NAMES" --argjson covered "$ERA_COVERED" '$names - $covered')"
        while IFS= read -r -d '' name; do
            NEW_ABSORB+=("$REF_DIR/$name")
        done < <(jq -j '.[] | . + "\u0000"' <<< "$UNCOVERED")
        MODE=
    fi
    if [ "${#NEW_ABSORB[@]}" -gt 0 ]; then
        echo "🗜️  Rebuilding era summary from ${#NEW_ABSORB[@]} elder reflection(s)" >&2
        if ! rebuild_era "$ERA_LEVEL" "$MODE" "${NEW_ABSORB[@]}"; then
            echo "Error: initial or incremental era rebuild failed" >&2
            exit 1
        fi
    fi
fi

# --- Gather unprocessed observations (mtime > latest reflection mtime) ---

LATEST_REFL_MTIME=0
if [ "$REFL_COUNT" -gt 0 ]; then
    LATEST_REFL_MTIME=$(mtime_of "${REFLECTIONS[$((REFL_COUNT - 1))]}")
fi

UNPROCESSED_FILES=()
while IFS= read -r f; do
    UNPROCESSED_FILES+=("$f")
done < <(find "$OBS_DIR" -maxdepth 1 -type f -name '*.md' 2>/dev/null | sort)

UNPROCESSED_NEW=()
for f in ${UNPROCESSED_FILES[@]+"${UNPROCESSED_FILES[@]}"}; do
    F_MTIME=$(mtime_of "$f")
    if [ "$F_MTIME" -gt "$LATEST_REFL_MTIME" ]; then
        UNPROCESSED_NEW+=("$f")
    fi
done

UNPROCESSED_COUNT=${#UNPROCESSED_NEW[@]}

# --- Assemble the three-zone block ---
#
# In --cached mode, Zone 2 (Recent Reflections) is assembled as
# budget-capped gists instead of verbatim bodies. Budget priority:
#   1. Era Summary (full)
#   2. Unprocessed Observations (full)
#   3. Most-recent reflection gists, newest-first, until budget exhausted
# Target output < 9,500 chars. Full bodies remain on disk for recall.
#
# Helper: emit a gist (first GIST_MAX chars) of a reflection file.
# Args: $1=file $2=max_chars
reflection_gist() {
    local f="$1"
    local max_chars="$2"
    local full
    full="$(cat "$f")"
    local flen=${#full}
    if [ "$flen" -le "$max_chars" ]; then
        printf '%s' "$full"
    else
        printf '%s' "${full:0:$max_chars}"
        printf '\n[...gist truncated, full body via recall]'
    fi
}

CACHED_BUDGET="${CACHED_BUDGET:-9500}"
CACHED_GIST_MAX="${CACHED_GIST_MAX:-500}"
# Per-zone sub-budget for Unprocessed Observations. The zone
# is kept most-recent-first (newest obs entries retained, oldest dropped) up to
# this many chars; if anything is dropped a recall pointer is appended. Era +
# full unprocessed alone breached the total budget on busy days, so the zone is
# bounded here and the HARD total-cap (Layer 2, post-assembly) is the backstop.
CACHED_UNPROC_MAX="${CACHED_UNPROC_MAX:-2000}"

assemble_block() {
    local block=""
    block+="$ANCHOR_START"$'\n'
    block+="## 🧠 Live Observation Context"$'\n'
    block+=$'\n'
    block+="> Auto-generated by build-context.sh. Do not hand-edit this section. Edits are clobbered on the next observation. Edit the source reflections under memory/reflections instead."$'\n'
    if [ "$CACHED_MODE" != "true" ]; then
        block+="> **Current time: $(date +"%A %Y-%m-%d %H:%M %Z") ($(date -u +"%H:%M UTC"))**. Treat dates in reflections below as historical unless they match this. (Live NOW above is fresher; trust it when in doubt.)"$'\n'
    fi
    block+="> era level=${ERA_LEVEL} · hot K=${HOT_K} · elders=${ELDER_COUNT} · unprocessed=${UNPROCESSED_COUNT}"$'\n'
    block+=$'\n'

    # Zone 1 - Era Summary (always full, highest budget priority)
    block+="### Era Summary (compressed, level ${ERA_LEVEL})"$'\n'
    block+="<!-- Covers reflections older than the hot zone. Regenerated by compress-era.sh. -->"$'\n'
    block+=$'\n'
    local summary
    summary="$(read_summary)"
    if [ -n "$summary" ]; then
        block+="$summary"$'\n'
    elif [ "$ELDER_COUNT" -eq 0 ]; then
        block+="_No elder reflections yet; all reflections are in the hot zone below._"$'\n'
    else
        block+="_Era summary not yet built._"$'\n'
    fi
    block+=$'\n'

    if [ "$CACHED_MODE" = "true" ]; then
        # --cached mode: budget-capped gist assembly
        #
        # Zone order in --cached is era > unprocessed > reflections (highest to
        # lowest priority). That ordering is deliberate: the Layer-2 hard cap
        # (post-assembly, below) tail-truncates, so the lowest-priority content
        # (reflection gists) sits at the tail and is dropped first, then
        # unprocessed, with era (the head) preserved longest.
        #
        # Layer 1 - per-zone caps:
        #   - Era Summary: full (already appended above).
        #   - Unprocessed Observations: bounded to CACHED_UNPROC_MAX, MOST-
        #     RECENT-FIRST (newest entries kept, oldest dropped + recall pointer).
        #   - Recent Reflections: gists fill the budget remaining after era +
        #     capped-unprocessed.
        #
        # Step 1: build the CAPPED unprocessed-obs block (priority 2) so we can
        # measure it and reserve budget before adding reflections.
        if [ "$REFL_COUNT" -gt 0 ]; then
            LATEST_REFL_BN="$(basename "${REFLECTIONS[$((REFL_COUNT - 1))]}" .md)"
        else
            LATEST_REFL_BN="(none)"
        fi

        local obs_block=""
        obs_block+="### Unprocessed Observations (since ${LATEST_REFL_BN})"$'\n'
        obs_block+=$'\n'
        if [ "$UNPROCESSED_COUNT" -eq 0 ]; then
            obs_block+="_No new observations since the last reflection._"$'\n'
        else
            # Most-recent-first, char-bounded to CACHED_UNPROC_MAX: walk newest
            # -> oldest, keep whole entries while the sub-budget holds. When the
            # next entry would overflow, truncate THAT entry to the remaining
            # room (if the remainder is usefully large) and stop; the rest
            # (older) are dropped. Prepend each kept entry so the emitted order
            # stays oldest -> newest (chronological) among the survivors. A
            # single fat observation file is genuinely bounded here (not left
            # for the Layer-2 backstop to crudely chop). Truncated bodies remain
            # on disk and are reachable via recall.
            local obs_used=0
            local obs_dropped=0
            local obs_kept=()
            local obs_body obs_entry obs_entry_len obs_remaining obs_head_keep obs_trunc
            for (( j=UNPROCESSED_COUNT-1; j>=0; j-- )); do
                f="${UNPROCESSED_NEW[$j]}"
                OBS_BN="$(basename "$f" .md)"
                obs_body="$(cat "$f")"
                obs_entry="#### ${OBS_BN}"$'\n'$'\n'"${obs_body}"$'\n'$'\n'
                obs_entry_len=${#obs_entry}
                obs_remaining=$(( CACHED_UNPROC_MAX - obs_used ))
                if [ "$obs_remaining" -le 0 ]; then
                    obs_dropped=1
                    break
                fi
                if [ "$obs_entry_len" -le "$obs_remaining" ]; then
                    obs_kept=("$obs_entry" ${obs_kept[@]+"${obs_kept[@]}"})
                    obs_used=$(( obs_used + obs_entry_len ))
                else
                    # Entry overflows the sub-budget. Keep its head if there is
                    # usefully-large room (>= 200 chars), reserving ~120 for the
                    # heading + truncation marker; otherwise drop it whole.
                    if [ "$obs_remaining" -ge 200 ]; then
                        obs_head_keep=$(( obs_remaining - 120 ))
                        [ "$obs_head_keep" -lt 0 ] && obs_head_keep=0
                        obs_trunc="#### ${OBS_BN}"$'\n'$'\n'"${obs_body:0:$obs_head_keep}"$'\n'"> (observation truncated; full text via recall)"$'\n'$'\n'
                        obs_kept=("$obs_trunc" ${obs_kept[@]+"${obs_kept[@]}"})
                        obs_used=$(( obs_used + ${#obs_trunc} ))
                    fi
                    obs_dropped=1
                    break
                fi
            done
            local e
            for e in ${obs_kept[@]+"${obs_kept[@]}"}; do
                obs_block+="$e"
            done
            if [ "$obs_dropped" -eq 1 ]; then
                obs_block+="> older unprocessed observations available via recall (remembering)"$'\n'
                obs_block+=$'\n'
            fi
        fi

        # Step 2: append Zone 2 - Unprocessed Observations (capped block).
        block+="${obs_block}"

        # Step 3: compute remaining budget for Zone 3 (reflection gists), now
        # accounting for the CAPPED unprocessed size already in $block.
        local RECALL_POINTER="> deeper reflections available via recall (remembering)"
        local anchor_overhead=${#ANCHOR_END}
        local pointer_overhead=$((${#RECALL_POINTER} + 5))
        local zone3_header_overhead=60  # "### Recent Reflections (gist, newest first)\n\n"
        local headroom=400  # covers multi-byte UTF-8 chars (emoji) + the per-reflection accounting drift; keeps byte-size under budget too

        local refl_budget=$(( CACHED_BUDGET - ${#block} - anchor_overhead - pointer_overhead - zone3_header_overhead - headroom ))

        # Step 4: Zone 3 - reflection gists, newest-first, budget-capped.
        # If era + capped-unprocessed have already consumed the budget
        # (refl_budget too small for even one useful gist), skip the zone
        # entirely rather than emit an empty header+pointer that would tip the
        # total over CACHED_BUDGET and force a Layer-2 trim. Reflections are
        # fully reachable via recall, so dropping them here loses nothing.
        if [ "$HOT_COUNT" -gt 0 ] && [ "$refl_budget" -lt 120 ]; then
            block+="### Recent Reflections"$'\n'
            block+=$'\n'
            block+="${RECALL_POINTER}"$'\n'
            block+=$'\n'
        elif [ "$HOT_COUNT" -eq 0 ]; then
            block+="### Recent Reflections (gist, newest first)"$'\n'
            block+=$'\n'
            block+="_No reflections yet._"$'\n'
            block+=$'\n'
        else
            block+="### Recent Reflections (gist, newest first)"$'\n'
            block+=$'\n'
            local gist_used=0
            for (( i=HOT_COUNT-1; i>=0; i-- )); do
                f="${HOT[$i]}"
                BN="$(basename "$f" .md)"

                # Per-reflection budget: min(GIST_MAX, remaining)
                local remaining=$(( refl_budget - gist_used ))
                [ "$remaining" -le 50 ] && break

                local take="$CACHED_GIST_MAX"
                [ "$take" -gt "$remaining" ] && take="$remaining"

                local gist_content
                gist_content="$(reflection_gist "$f" "$take")"

                block+="#### Reflection (${BN})"$'\n'
                block+=$'\n'
                block+="${gist_content}"$'\n'
                block+=$'\n'

                gist_used=$(( gist_used + ${#gist_content} + ${#BN} + 20 ))
            done

            block+="${RECALL_POINTER}"$'\n'
            block+=$'\n'
        fi

    else
        # Non-cached mode: original verbatim behaviour

        # Zone 2 - Recent Reflections (verbatim, oldest → newest within the hot zone)
        block+="### Recent Reflections (last ${HOT_COUNT} verbatim, oldest first)"$'\n'
        block+=$'\n'
        if [ "$HOT_COUNT" -eq 0 ]; then
            block+="_No reflections yet._"$'\n'
            block+=$'\n'
        else
            for f in ${HOT[@]+"${HOT[@]}"}; do
                BN="$(basename "$f" .md)"
                block+="## Reflection (${BN})"$'\n'
                block+=$'\n'
                block+="$(cat "$f")"$'\n'
                block+=$'\n'
            done
        fi

        # Zone 3 - Unprocessed Observations
        if [ "$REFL_COUNT" -gt 0 ]; then
            LATEST_REFL_BN="$(basename "${REFLECTIONS[$((REFL_COUNT - 1))]}" .md)"
        else
            LATEST_REFL_BN="(none)"
        fi
        block+="### Unprocessed Observations (since ${LATEST_REFL_BN})"$'\n'
        block+=$'\n'
        if [ "$UNPROCESSED_COUNT" -eq 0 ]; then
            block+="_No new observations since the last reflection._"$'\n'
        else
            for f in ${UNPROCESSED_NEW[@]+"${UNPROCESSED_NEW[@]}"}; do
                OBS_BN="$(basename "$f" .md)"
                block+="#### ${OBS_BN}"$'\n'
                block+=$'\n'
                block+="$(cat "$f")"$'\n'
                block+=$'\n'
            done
        fi

    fi  # end if CACHED_MODE

    block+="$ANCHOR_END"

    printf '%s' "$block"
}

BLOCK="$(assemble_block)"

# --- Layer 2: HARD total-cap (--cached only, the load-bearing guarantee) ---
#
# Bulletproof backstop: no matter how large any single zone grows (even Era
# alone), the emitted --cached block is ALWAYS < CACHED_BUDGET. Layer 1's
# per-zone caps keep the normal/fat-unprocessed cases comfortably under budget;
# this guard catches the fat-era case (era alone near/over budget) that no
# per-zone cap can bound. We tail-truncate: the cached block is ordered
# era > unprocessed > reflections, so truncation sheds reflection gists first,
# then unprocessed, preserving the highest-priority head (era) longest.
if [ "$CACHED_MODE" = "true" ] && [ "${#BLOCK}" -ge "$CACHED_BUDGET" ]; then
    HARDCAP_POINTER="> content truncated to budget; full memory via recall (remembering)"
    # Slack (150) covers the anchor/pointer re-add plus a multi-byte margin so the
    # emitted block lands clearly under CACHED_BUDGET in BYTES too (not just chars).
    HARDCAP_RESERVE=$(( ${#ANCHOR_END} + ${#HARDCAP_POINTER} + 150 ))
    HARDCAP_KEEP=$(( CACHED_BUDGET - HARDCAP_RESERVE ))
    [ "$HARDCAP_KEEP" -lt 0 ] && HARDCAP_KEEP=0
    BLOCK="${BLOCK:0:$HARDCAP_KEEP}"$'\n'"${HARDCAP_POINTER}"$'\n'"$ANCHOR_END"
fi

BLOCK_INNER_CHARS=$(( ${#BLOCK} - ${#ANCHOR_START} - ${#ANCHOR_END} - 1 ))  # rough; for budget gating

# --- --emit dispatch: print the block and stop before any mutation ---
# Budget escalation is skipped too (it writes era + state); the consumer
# (agy PreInvocation handler) applies its own injection-size cap.
# In --cached mode we also log the char count so obs-inject.sh can surface it.

if [ "$EMIT_MODE" = "true" ]; then
    printf '%s\n' "$BLOCK"
    log info "emit-block" "{\"chars\":${BLOCK_INNER_CHARS},\"eraLevel\":${ERA_LEVEL},\"hot\":${HOT_COUNT},\"unprocessed\":${UNPROCESSED_COUNT},\"cached\":${CACHED_MODE}}"
    if [ "$CACHED_MODE" = "true" ] && [ "$BLOCK_INNER_CHARS" -ge 9500 ]; then
        log warn "cached-budget-breach" "{\"chars\":${BLOCK_INNER_CHARS},\"budget\":9500}"
    fi
    exit 0
fi

# --- Budget escalation state machine (§2A.5) ---
#
# 1. If block_chars <= softBudget: ok
# 2. If over soft and level < max: escalate level, regenerate era, re-assemble, retry
# 3. If at max level and over hard: decrement hot count (>=minHot), absorb the
#    newly-bumped reflection into the era at max level, retry
# 4. If at min hot and max level and still over hard: accept and warn

ESCALATIONS=0
MAX_ESCALATIONS=8  # safety upper bound - level 0→3 + 3 hot decrements + slack

while true; do
    if [ "$BLOCK_INNER_CHARS" -le "$SOFT_BUDGET" ]; then
        break
    fi

    ESCALATIONS=$((ESCALATIONS + 1))
    if [ "$ESCALATIONS" -gt "$MAX_ESCALATIONS" ]; then
        echo "Warning: budget escalation hit safety bound at $ESCALATIONS attempts; accepting overage" >&2
        break
    fi

    if [ "$ERA_LEVEL" -lt "$MAX_LEVEL" ]; then
        next_level=$((ERA_LEVEL + 1))
        echo "💥 Block ${BLOCK_INNER_CHARS} > soft ${SOFT_BUDGET}; escalating era compression to level $next_level" >&2
        if ! rebuild_era "$next_level" --fresh "${ELDER[@]}"; then
            echo "Error: era rebuild failed during escalation" >&2
            exit 1
        fi
        ERA_LEVEL="$next_level"
        BLOCK="$(assemble_block)"
        BLOCK_INNER_CHARS=$(( ${#BLOCK} - ${#ANCHOR_START} - ${#ANCHOR_END} - 1 ))
        continue
    fi

    # At max level - only escalate further by reducing hot zone
    if [ "$BLOCK_INNER_CHARS" -gt "$HARD_BUDGET" ] && [ "$HOT_K" -gt "$MIN_HOT" ]; then
        next_hot=$((HOT_K - 1))
        echo "💥 Block ${BLOCK_INNER_CHARS} > hard ${HARD_BUDGET}; reducing hot K to $next_hot" >&2
        next_elder=$(( REFL_COUNT > next_hot ? REFL_COUNT - next_hot : 0 ))
        if ! rebuild_era "$ERA_LEVEL" --fresh "${REFLECTIONS[@]:0:next_elder}"; then
            echo "Error: era rebuild failed during hot decrement" >&2
            exit 1
        fi
        HOT_K="$next_hot"
        ELDER=("${REFLECTIONS[@]:0:next_elder}")
        HOT=("${REFLECTIONS[@]:next_elder}")
        ELDER_COUNT=${#ELDER[@]}
        HOT_COUNT=${#HOT[@]}
        BLOCK="$(assemble_block)"
        BLOCK_INNER_CHARS=$(( ${#BLOCK} - ${#ANCHOR_START} - ${#ANCHOR_END} - 1 ))
        continue
    fi

    echo "Warning: live block ${BLOCK_INNER_CHARS} chars exceeds hard budget ${HARD_BUDGET} at minimum hot=${HOT_K} level=${ERA_LEVEL}; accepting overage" >&2
    break
done

# Prepare the generated block independently of the authored projection.
BLOCK_PENDING="$(mktemp "$MEMORY_DIR/.era-block.XXXXXXXX")"
printf '%s\n' "$BLOCK" > "$BLOCK_PENDING"

# Publish state first, then replace the generated projection.
LAST_REBUILD="$(date -u +"%Y-%m-%dT%H:%M:%SZ")"
jq --argjson level "$ERA_LEVEL" --argjson hot "$HOT_K" --argjson covered "$ERA_COVERED" \
    --argjson chars "$BLOCK_INNER_CHARS" --arg rebuilt "$LAST_REBUILD" \
    '.eraCompressionLevel=$level | .hotReflectionCount=$hot |
     .eraCoveredReflections=$covered |
     .eraCoverageThroughReflectionDate=(if $covered == null then .eraCoverageThroughReflectionDate
        else ($covered | map(select(test("^[0-9]{4}-[0-9]{2}-[0-9]{2}")) | .[:10]) | max) end) |
     .lastBlockCharCount=$chars | .lastRebuildAt=$rebuilt' \
    "$LIVE_STATE_FILE" > "$LIVE_STATE_FILE.pending"
mv "$LIVE_STATE_FILE.pending" "$LIVE_STATE_FILE"
era_run publish "${ERA_STAGE##*/}" "${BLOCK_PENDING##*/}"
era_run render "${BLOCK_PENDING##*/}"

echo "✅ Generated live block rebuilt: ${BLOCK_INNER_CHARS} chars · era level=${ERA_LEVEL} · hot=${HOT_COUNT}/${HOT_K} · unprocessed=${UNPROCESSED_COUNT}" >&2
log info "block-rebuilt" "{\"chars\":${BLOCK_INNER_CHARS},\"eraLevel\":${ERA_LEVEL},\"hot\":${HOT_COUNT},\"hotK\":${HOT_K},\"elders\":${ELDER_COUNT},\"unprocessed\":${UNPROCESSED_COUNT}}"
log info "exit" "{\"status\":\"ok\"}"
