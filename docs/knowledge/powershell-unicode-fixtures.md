---
summary: Windows PowerShell piping Python source can replace non-ASCII literals with question marks; use direct patches or escaped literals and assert multilingual fixture coverage.
tags: [powershell, unicode, retrieval, testing]
---
# Preserve Unicode when generating fixtures

During retrieval benchmark creation, piping a PowerShell here-string containing
Korean and CJK text into Python replaced those literals with question marks.
Writing the resulting JSON with `encoding="utf8"` could not recover text already
lost on the input pipe. The ranking gate still produced plausible metrics because
ASCII error codes and identifiers remained in those queries.

Direct file patches restored the Unicode. The gate now asserts that every
multilingual query and a relevant document contain the intended scripts. Four
language-only queries additionally exclude ASCII letters/digits and require a
top-ranked relevant answer in hybrid modes. Tokenizer unit tests retain literal
Unicode assertions. This catches both encoding loss and accidental reliance on
ASCII terms instead of assuming an apparently successful UTF-8 write is sufficient.
