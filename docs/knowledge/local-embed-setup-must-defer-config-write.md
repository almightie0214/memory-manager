---
summary: Consent-gated local model setup must use an injected downloader seam and persist settings only after a finite smoke embedding succeeds.
---

# Local embedding setup ordering

`enable_local_embedding` and `setup:local-embed` must share the same setup sequence rather than each writing `settings.json` directly. The sequence is: return guidance unless consent is explicit; create/download through the setup-only pipeline factory; run a finite mean-pooled normalized smoke embedding; only then atomically merge `embedProvider: "local"` and `embedModel` into settings.

The runtime pipeline must keep `allowRemoteModels=false`, while only the consented setup factory enables remote models. Tests should inject the factory so offline validation can prove the consent gate, saved model/cache location, smoke dimension handling, and that failed download/inference leaves an existing settings document byte-for-byte unchanged.
