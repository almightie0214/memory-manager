---
summary: Learning peer state schema upgrades must validate legacy receipt records and migrate them in-memory before replay; otherwise a lifecycle-only version bump turns acknowledged bundles into fail-closed read errors.
---

`learning-peer-ingest.json` was version 2 before persistent lesson lifecycle fields existed. A strict version 3 reader would reject every valid prior state even though its signed bundle receipt remains verifiable, breaking at-least-once delivery replay.

When evolving this durable state, keep a narrowly validated legacy shape that reuses the current signed record/nonce validators, convert it to the current in-memory state with empty new collections, and let the next state-mutating operation atomically write the new version. Do not accept a loosely shaped old file: validation must remain fail-closed. Test a v2 file replay through a restarted peer.
