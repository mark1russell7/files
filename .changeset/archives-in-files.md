---
"@mark1russell7/files": minor
---

ZIP archives can stay in their files, and the paths, the writes and the walks have the functions that the copies in other packages had. This version has breaking changes.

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
