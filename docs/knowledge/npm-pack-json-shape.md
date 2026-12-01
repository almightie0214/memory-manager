---
summary: npm 12 pack --dry-run --json returns a package-keyed object; npm 11 and earlier return an array, so packaging checks must normalize the envelope before validating contents.
tags: [npm, verification, packaging]
---
# npm pack JSON envelope

The store/retrieval refactor's offline gate stopped before its native tests on
npm 12.0.2: destructuring `JSON.parse(output)` as an array threw "object is not
iterable". A local `npm pack --dry-run --json` returned an object keyed by the
package name; the contained package record still had the same `files` array.

`scripts/verify/offline/contracts-config.mjs` now normalizes either envelope into
an array and requires exactly one package. All existing bin, inclusion, exclusion,
and private-package assertions still run. This is a verification-harness fix;
it does not change the package contents or require changing npm globally.
