---
summary: Recall snapshot expiry must block new use echoes without deleting the snapshot, because durable historical attribution and rivalry lineage still need the exact frozen evidence.
---

# Recall snapshot expiry preserves attribution

A frozen recall snapshot's expiry governs **new use attribution**, not its deletion. Removing an expired snapshot would orphan already-durable `RecallUseEcho` and `RivalryCapsule` records, breaking the exact historical lineage that the snapshot was created to preserve.

Keep immutable snapshots in durable state after expiry, reject new echoes/capsules for them, and retain validation that each echo/capsule binds to its original snapshot digest.
