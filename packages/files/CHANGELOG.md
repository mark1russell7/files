# @mark1russell7/files

## 0.0.14

### Patch Changes

- a386a0f: The entry `./archive` has `listTarEntries`: the headers of a tar or tar.gz archive from a stream, with limits of entries and bytes. It refuses a header that tar programs read in different ways.

## 0.0.13

### Patch Changes

- a640e5a: The entry `./ignore`: the rules of `.gitignore` files. `compileIgnore` compiles the rules of one text, `isIgnored` tests a path and `isIgnoredPath` also tests the folders above the path, as `git check-ignore --no-index` does.
