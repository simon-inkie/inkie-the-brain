# replay-transcript leaves transcript chunks readable in /tmp

- Issue: none yet; filed on the public tracker before release, then this folder is renamed <n>-replay-chunks-stdin
- Started: 2026-11-28

## TL;DR

`scripts/replay-transcript.ts` wrote each formatted transcript chunk to
`/tmp/tb-replay-<time>-<n>.txt` at the default file mode and never removed it.
Under the usual umask (022) that left private conversation text readable by
other local users. Each chunk is now passed to `observe.sh` on stdin, so no
file is created.

## Scope

- `scripts/replay-transcript.ts`: pass the chunk as the child's stdin instead of
  writing a file and passing `--file`.
- No change to `observe.sh`, which already reads stdin when given no file.

## Test plan

- `test/scripts/replay-transcript-stdin.test.ts`: replay two chunks with the
  process launcher mocked, assert no file write happens and each chunk is passed
  as the launcher's stdin input. It does not run the real observer, so it proves
  the hand-off, not what `observe.sh` does with it. It fails on the parent
  commit at the chunk-file writes and passes here.
- Existing replay tests pass (first-run silo creation, alias refusal).

## Follow-ups

None.

## Log

### 2026-11-28: stdin instead of a temp file

- What changed: replay chunks go to `observe.sh` on stdin; no file is created.
- Why: chunks were left in /tmp at the default mode. stdin leaves nothing to
  clean up, and `observe.sh` already reads stdin when given no file. A 0600 file
  in a private temp dir was the alternative.
- Supersedes: nothing, additive.
- Commits: squashed into this commit

### 2026-11-28: review fixes

- What changed: documented the replay fix and clarified the test coverage.
- Why: the test uses a mocked launcher and verifies that chunks are passed on stdin.
- Supersedes: nothing, additive.
- Commits: squashed into this commit
