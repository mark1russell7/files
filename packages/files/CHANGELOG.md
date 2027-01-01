# @mark1russell7/files

## 0.3.0

### Minor Changes

- 5c9772c: A review of the full package: safe answers for rare inputs, one rule for each path of a system, a faster walk and a signal for the long operations. This version has breaking changes.
  
  - `readZipEntries`, `listZipEntries` and the streams see archives that two programs read in two ways. `listTarEntries` refuses a PAX header with more than 16,384 records (`limit`). Before, a small archive with many records could hold the main thread for about two minutes.
  - `findFilesAsync` and `findEntriesAsync` read at most 16 folders at the same time. Before, they read one folder after the other.
  - `listTarEntries`, `writeFileAtomic`, `renameWithRetry`, `retryWhileLocked`, `removeStaleTemps`, `findFilesAsync`, `findEntriesAsync` and `walk` have the option `signal`.
  - `isAtomicTempName`, `removeStaleTemps` and `removeStaleTempsSync` of the entry `./atomic` find and remove the temporary files of a process that stopped.
  - `compileIgnore` has the option `ignoreCase`, for a repository with `core.ignoreCase`.
  - `lsMode`, `statMode` and `isFileMode` read a mode of 1 to 4 digits. `lsMode` and `statMode` also take a number, for example the `mode` of `fs.Stats`.
  - The join of two URL paths gives no path that a browser reads as another host.
  
  ### Breaking
  
  - `pathKey` keeps a `\` of a Linux or macOS path, because it is a character of a name there. Make each saved key again.
  - On macOS, `isInside`, `pathInside` and `samePath` compare with no case, as `pathKey` did before.
  - `nameKey` removes only the dots and the spaces at the end of a name, as Windows does. It keeps a tab or a line break.
  - The segment `*` of a glob matches a name with one character or more, and not an empty name.
  - The ignore pattern `a/*` of a walk leaves out the contents of `a`, and not the folder `a`.
  - A pattern of a walk with a `..` after a glob character gives a `RangeError`. Write the path of the folder. A glob with more than 100 levels of groups also gives this error.
  - An include pattern of a walk with a `/` at its end gives only a folder: `src/a.ts/` does not give the file `src/a.ts`.
  - An ignore pattern of a walk also matches the dot entries when `dot` is `false`.
  - The names from `walk` have no `.` and no empty segment: the name `./src` gives `src/a.ts`, where it gave `./src/a.ts`.
  - `listTarEntries` gives a sparse file with the name and the size that GNU tar extracts. It gives `bad-record` for more headers that tar programs read in different ways.
  - The ZIP reader gives the error `bad-record` for two files of one name, for entries that share bytes and for a local header with another name.
  - `writeZipEntries` and `writeZipChunks` throw a `RangeError` for a name that a reader does not give back, and for two entries of one name.
  - Each limit and each time that is `NaN` or less than 0 gives a `RangeError`. Before, `NaN` stopped nothing.
  - `writeFileAtomic` removes the setuid and the setgid bit when the new file has another owner or group. It refuses a path with a separator at its end (`EISDIR`), and a FIFO, a socket or a device (`ENOTSUP`).
  - The limit of `FileTextCache` also counts the path of each file and 250 more for each file. `filesMark` has a new form, so a saved mark is not equal to a new one.

## 0.2.0

### Minor Changes

- 8403b95: ZIP archives can stay in their files, and the paths, the writes and the walks have the functions that the copies in other packages had. This version has breaking changes.
  
  - `listZipEntriesFrom` and `streamZipEntryFrom` read an archive from a source, for example an open file through `zipFileSource`. They read only the parts that they need.
  - `writeZipChunks` gives an archive as chunks, and the bytes of an entry can be a stream. `crc32` gives the CRC-32 of bytes.
  - The reader and the writer have ZIP64. `writeZipEntries` writes ZIP64 records for 65,535 entries or more and for 4 GiB or more, where it threw a `RangeError`. The option `zip64: "always"` writes them in each archive.
  - `pathInside` gives the path of a file below a folder with `/` separators, `""` for the folder itself, and `undefined` for a path outside.
  - `retryWhileLocked` and `retryWhileLockedSync` try an operation again while another program has the file open. `writeFileAtomic` does this for the look at the old file, the new temporary file, the rename and the removal, and not only for the rename.
  - `writeFileAtomic` gives the open error of a read stream to its caller. Before, such an error ended the process.
  - `findFiles`, `findEntries` and `walk` have the option `skipFolder`, which decides with the path of a folder.
  
  ### Breaking
  
  - `pathKey` removes the separators at the end and the long-path prefix of Windows, so two normal absolute paths that `samePath` calls the same have one key. Make each saved key again.
  - The reader gives the entries of a ZIP64 archive, where it gave the error `zip64`. This kind now tells that the ZIP64 records are missing or not valid.
  - `writeZipEntries` does not throw a `RangeError` for an archive that needs ZIP64. A caller that wants the old limit counts the entries and the bytes itself.
  - On Windows, these steps of `writeFileAtomic` can wait, and not only the rename. All of them share the time of `renameRetryMs`. Set it to 0 for no wait.

## 0.1.1

### Patch Changes

- 5bdde82: The new entry `./path` has a path as a list of steps: `joinPaths`, `EMPTY_PATH`, `parentPath`, `isPrefixPath` and `readPath`, which reads a document at a path. The forms `JSON_POINTER`, `DOT_PATH`, `URL_PATH`, `POSIX_PATH` and `ABSOLUTE_POSIX_PATH` go from a path to text and back.
  
  The new entry `./structure` gives the type and its laws as data, in the form of a type library.

## 0.1.0

### Minor Changes

- 94e6aaf: The ignore rules, the globs and the text cache agree with git and with the disk.
  
  - `compileIgnore` reads a rule as git does: one carriage return at the line end, one byte order mark, the spaces at the end, and a set with a range in the wrong order. `isIgnored` compares the bytes of a name in UTF-8, so the field `regex` of a rule now reads the bytes and not the name.
  - A group of a glob has the meaning of its alternatives, also with a `/` or a `**` in one: `{src/,test/}**/*.ts` finds the files of both folders. A glob with groups that give more than 4,096 patterns, or patterns with more than 4,096 wildcards, throws a `RangeError`.
  - The time of a match of a glob or of an ignore rule grows with the length of the path. A pattern with many wildcards took a time with a power of the length.
  - `FileTextCache` gives no old text after two writes of one size in one tick of the clock, and `filesMark` gives no equal mark for them. A file with a change in the last 50 ms is read again, or 2.1 seconds on a file system with whole seconds.
  - `matchesGlob` keeps the last 100 globs, so a call in a loop does not make the expression again.
  - `findFiles` and `findEntries` read only the folders that can have a match: `*.json` reads the root only. With more than one include pattern, they read each folder one time.
- 7827605: The walks tell what they leave out. The option `onLeftOut` of `findFiles`, `findEntries` and `walk` gives each path that the walk left out, with the reason: a skipped folder, an ignored path, a link, another kind, a missing path, or a path that the system does not let the walk read. With the option, a folder that is not readable does not end the walk.
  
  These results change with no new option:
  
  - `findEntries` enters the folder that a pattern names, as `findFiles` does: a skipped name such as `node_modules/**`, an ignored folder, and a link. A root that is a link has its entries.
  - `findFiles` gives no files for a pattern below a file, for example `README.md/**`. Before, it threw `ENOTDIR`.
  - `findFiles` throws the error of a named path that the system does not let it read, as `findEntries` does. Before, it gave no file and no error.
  - A pattern with a bracket or a brace, for example `app/[slug]/page.tsx`, also gives the file of that name.
  - A folder that goes away during a walk has no entries. Before, the walk threw `ENOENT`.
  
  The archive readers show each entry that other programs extract, or refuse the archive. The new function `findEscapes` of the entry `/archive` decides if a set of entries stays inside a folder, with its links. Each ZIP entry has a `kind`, a `mode` and a `linkTarget`, the option `folders` gives the folder entries, and `writeZipEntries` takes a `kind` and a `mode`.
  
  These results change with no new option:
  
  - The ZIP functions refuse an archive whose central directory has other bytes than its counted records (`bad-record`).
  - `readZipEntries` and `listZipEntries` leave out a folder entry with no `/` at the end of its name, as each other folder entry. Before, it was a file with no bytes.
  - A ZIP name with no UTF-8 flag is UTF-8 when its bytes are valid UTF-8, else code page 437. Before, it was Latin-1.
  - `listTarEntries` gives an entry with the kind `other` for each type that it does not know, and for the label of a volume. Before, it left them out.
  - `listTarEntries` refuses other bytes after one block of zeros (`bad-record`). Before, it stopped there with no error.
  - `listTarEntries` refuses an archive with more header blocks than four for each permitted entry and 1,024 more (`limit`).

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
