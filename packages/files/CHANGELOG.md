# @mark1russell7/files

## 0.0.18

### Patch Changes

- 81b2c96: The entry `./atomic`: `writeFileAtomic` and `writeFileAtomicSync` replace a file in one step, with a temporary file, a flush and a rename. On Windows, they try the rename again while another program has the target open. `renameWithRetry` and `renameWithRetrySync` do the rename alone. A failed close does not close the same descriptor a second time.

## 0.0.17

### Patch Changes

- ebfd4b3: `globToRegExp` and `matchesGlob` have the new option `slash`. With `true`, the wildcards also match a `/`, as in the package patterns of pnpm: `*` matches `@scope/name`. The default is `false`, so each present pattern gives the same answer.

## 0.0.16

### Patch Changes

- Release the files that the current dependencies build. The shipped files differed from npm at the same version, and no code of the package changed (a dependency or tool update).

## 0.0.15

### Patch Changes

- f62a56f: The entry `./text-cache`: `FileTextCache` gives the text of an unchanged file from memory, with a `stat` at each read and a limit of its size. `filesMark` tells if some files changed. The root entry has `pathKey`, `nameKey` and `pathKeys`, the keys for a comparison of paths.

## 0.0.14

### Patch Changes

- a386a0f: The entry `./archive` has `listTarEntries`: the headers of a tar or tar.gz archive from a stream, with limits of entries and bytes. It refuses a header that tar programs read in different ways.

## 0.0.13

### Patch Changes

- a640e5a: The entry `./ignore`: the rules of `.gitignore` files. `compileIgnore` compiles the rules of one text, `isIgnored` tests a path and `isIgnoredPath` also tests the folders above the path, as `git check-ignore --no-index` does.
