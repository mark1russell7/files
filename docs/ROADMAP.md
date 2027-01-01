# Roadmap

This file is the plan of files. The Status page of the site reads it, and the tracker of the project mirrors it.

| ID | Item | Status | Summary |
| --- | --- | --- | --- |
| R1 | The first package | done | `@mark1russell7/files` has the path, glob and walk functions of four packages, with their tests as fixtures. |
| R2 | The repository and the first release | done | `0.0.1` is on npm with provenance (2026-11-08). |
| R3 | The glob tester on the site | done | The home page uses `matchesGlob` of the entry `./glob` on a list of paths. |
| R4 | The callers use the package | in progress | `@procedures/fs`, `@procedures/archive`, `@procedures/lib`, `ste-lint`, `conventions` and `release-train` remove their copies. Each move keeps a test of the old behavior. The three `@procedures` packages are in mark1russell7/client#514. |
| R5 | A walk of the matches of a glob | in progress | `findEntries` gives the files, the folders and the links that match a glob. It does not enter an ignored folder below the folder that a pattern names. It ships in `0.0.2`. Then `fs.glob` removes its own walk. |
| R6 | Path checks under the rules of each system | in progress | `isInside` and the new `samePath` take a platform (0.0.8), so a check of Linux paths gives the same result on a Windows host. On Windows, the case, the separator and the long-path prefix are not significant. The copies in other repositories move to these functions. |
| R7 | The list of a tar archive | in progress | `listTarEntries` of the entry `./archive` gives the headers of a tar or tar.gz archive. A test compares it with `tar` (node-tar) on random archives. After the release, `@procedures/archive` removes its own list. |
| R8 | A cache of the text of files | done | `FileTextCache` of the entry `./text-cache` gives an unchanged file from memory. The root entry has `pathKey`, `nameKey` and `pathKeys`. It is on npm, and a site uses it and removed its own cache. |
| R9 | One atomic write of a file | done | The entry `./atomic` has `writeFileAtomic`, `writeFileAtomicSync` and the rename with a retry for Windows. The code and its fault tests come from `@procedures/fs`. `@procedures/fs`, `@mark1russell7/service`, `@mark1russell7/kind` and headroom use this entry and removed their own code. |
| R10 | One type for a path | in progress | The entry `./path` has a path as a list of steps, with one join and a text form for a JSON Pointer, a dot path, a URL path and a POSIX path. The entry `./structure` gives the type and its laws as data. It ships in the next release. |
| R11 | The functions that the copies need | in progress | `pathInside` gives the path of a file below a folder. `retryWhileLocked` tries an operation on a locked file again, and `skipFolder` decides which folders a walk enters. The ZIP codec reads from a file handle, writes as a stream and has ZIP64. After the release, the other repositories remove their copies. |
| R12 | The speed cases and the procedures of the new functions | planned | The shared speed harness does not wait for a promise, so the speed gate has no case for `streamZipEntry`, `streamZipEntryFrom`, `listZipEntriesFrom` and `writeZipChunks`. A test limits the count of reads. The cases come after the harness can time async functions. `@procedures/archive` and `@procedures/fs` get the new functions after the release of R11. |
