---
summary: On Windows, two concurrent atomic rename-to-same-target operations can transiently fail with EPERM/EACCES even when each writer has a unique temp file; keep the retry at the rename boundary, not by unlinking the target.
tags: [windows, fs, crash-safety]
---
# Windows concurrent rename needs retry

> 출처: A2-T02 (`docs/plans/2026-07-04-audit-milestones.md` §A2). 결론: unique tmp names remove tmp-file collisions, but Windows can still transiently reject competing same-target renames.

## TL;DR

When testing concurrent `atomicWrite()` calls on Windows, `rename(tmp, target)` can throw `EPERM` while another writer is landing the same target. Retry `EPERM`/`EACCES` briefly around `rename`; do not `rm(target)` first, because that would create a non-atomic missing-target window.

## 본문

A2-T02 first added a concurrent writer regression for `memories.jsonl`. After switching from the fixed `.tmp` name to per-write UUID temp files, the test still hit Windows-only `EPERM` at `rename(tmp, memories.jsonl)`. Existing single-writer rewrites already proved Windows can replace the target normally, so this was a same-target rename race, not a need to delete the destination.

The durable fix is local and boring: retry only transient `EPERM`/`EACCES` around the final `rename`. Keeping the retry at that boundary preserves same-directory rename atomicity and avoids weakening crash-safety with a delete-then-rename sequence.
