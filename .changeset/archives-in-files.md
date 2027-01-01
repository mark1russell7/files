---
"@mark1russell7/files": minor
---

ZIP archives can stay in their files, and the paths, the writes and the walks have the functions that the copies in other packages had.

- `listZipEntriesFrom` and `streamZipEntryFrom` read an archive from a source, for example an open file through `zipFileSource`. They read only the parts that they need.
- `writeZipChunks` gives an archive as chunks, and the bytes of an entry can be a stream. `crc32` gives the CRC-32 of bytes.
- The reader and the writer have ZIP64. `writeZipEntries` writes ZIP64 records for 65,535 entries or more and for 4 GiB or more, where it threw a `RangeError`. The option `zip64: "always"` writes them in each archive.
- `pathInside` gives the path of a file below a folder with `/` separators, `""` for the folder itself, and `undefined` for a path outside.
- `pathKey` removes the separators at the end and the long-path prefix of Windows, so two paths that `samePath` calls the same have one key. A key that a program saved can change.
- `retryWhileLocked` and `retryWhileLockedSync` try an operation again while another program has the file open. `writeFileAtomic` does this for each step of a write, and not only for the rename.
- `findFiles`, `findEntries` and `walk` have the option `skipFolder`, which decides with the path of a folder.
