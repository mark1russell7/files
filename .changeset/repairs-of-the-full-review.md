---
"@mark1russell7/files": minor
---

A review of the full package: safe answers for rare inputs, one rule for each path of a system, a faster walk and a signal for the long operations. This version has breaking changes.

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
