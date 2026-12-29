---
"@mark1russell7/files": patch
---

`globToRegExp` and `matchesGlob` have the new option `slash`. With `true`, the wildcards also match a `/`, as in the package patterns of pnpm: `*` matches `@scope/name`. The default is `false`, so each present pattern gives the same answer.
