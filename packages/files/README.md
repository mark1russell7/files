# @mark1russell7/files

Plain functions for paths, glob patterns, file walks, ZIP and tar archives, file modes, file texts in memory, atomic writes and URL paths. A path as a list of steps has one join for each text form. The package uses only `node:` modules and has no dependencies.

```sh
npm install @mark1russell7/files
```

The functions have one rule for a fault. Input of others, for example an archive or a path in a text form, gives an error as a value. A wrong argument of the caller, for example a limit of `NaN`, throws a `RangeError`. An error of the disk comes to the caller with no change.

## Paths

```ts
import { expandHome, findUp, isInside, pathInside, resolvePath, samePath, toPosix } from "@mark1russell7/files";

expandHome("~/notes");                  // the home folder joined with "notes"
resolvePath("~/a", "/work");            // resolve() after expandHome
isInside("/work", "/work/..x/a");       // true: "..x" is a name, not the parent
isInside("/work", "/work2");            // false
isInside("/srv/A", "/srv/a", "linux");  // false: the rules of Linux, also on a Windows host
pathInside("/work", "/work/src/a.ts");  // "src/a.ts": the path below the folder, with "/" separators
pathInside("/work", "/work");           // "": the folder itself
pathInside("/work", "/other/a.ts");     // undefined: the path is not inside the folder
samePath("C:\\Git\\", "c:\\git", "win32"); // true: on Windows, the case and an end separator are not significant
isInside("/Users/A", "/users/a/x", "darwin"); // true: on macOS, the case is not significant
toPosix("a\\b", "\\");                  // "a/b"
findUp("package.json", process.cwd());  // the nearest file of the name, or null
```

Three functions give keys for a comparison of paths:

```ts
import { nameKey, pathKey, pathKeys } from "@mark1russell7/files";

pathKey("C:\\Git\\A.txt", "win32");     // "c:/git/a.txt": one key for a map or a set
pathKey("/srv/A/", "linux");            // "/srv/A": on Linux, the case is significant
nameKey("DB. ");                        // "db": the name that Windows opens
pathKeys("Products\\Ideas./I1");        // ["products", "ideas", "i1"]
```

`pathKey` removes the separators at the end, and the long-path prefix of Windows. Two paths are the same for `samePath` when their keys are equal after `resolve`. The key function itself does not resolve `.`, `..` or a double separator, so use `resolve` first. On Linux and macOS, a `\` is a part of a name, and the key keeps it.

`isInside` and `pathInside` resolve `.` and `..`, but they read no disk. A link in the folder can go to a place outside. For a path from a user, first take the `realpath` of the folder. Then take the `realpath` of the parent folder of the path.

A guard that refuses a name compares `nameKey` on each platform. The segments `.` and `..` give an empty key. The function does not know the short names and the streams of Windows.

## ZIP archives

The entry `@mark1russell7/files/archive` reads and writes the files of a ZIP archive, with `node:zlib` only.

```ts
import { readZipEntries } from "@mark1russell7/files/archive";

const result = readZipEntries(bytes, { entryBytes: 50_000_000 });
if (result.ok) for (const entry of result.entries) console.log(entry.kind, entry.name, entry.mode, entry.bytes.length, entry.modified);
else console.error(result.error.kind, result.error.message);
```

- The reader copies a stored entry (method 0) and inflates a deflated entry (method 8). It checks the CRC-32 and the size of each entry.
- The reader does not throw on bad input. It gives an error with a kind, for example `truncated`, `crc` or `limit`.
- Limits stop a zip bomb: the size of one entry, the size of the archive and the count of entries. The defaults are 256 MiB, 1 GiB and 65,535, in `DEFAULT_ARCHIVE_LIMITS`.
- The list `ARCHIVE_ERROR_KINDS` has each kind of an error, for a check that each kind has its message.
- ZIP programs do not agree on each archive. The reader refuses an archive that two programs read in two ways. Examples are two entries with one name, and two entries that share bytes. Another example is a local record with a name that is not the central one.
- The reader also refuses bytes before the first entry and after the directory, for example of a program that extracts itself. The error tells their count.
- A `\` in a name stays in the name. Windows reads it as a separator, and `findEscapes` does too.
- The reader reads ZIP64 records. It refuses ZIP64 records that are missing or that do not agree with the other records.
- The reader refuses archives on more than one disk, encrypted entries and the other methods.
- Each entry has a `kind` (`file`, `directory`, `symlink` or `other`) and a `mode`: the permission bits, or `null`. The bytes of a symbolic link are its target, which is also in `linkTarget`.
- The reader gives folder entries only with `{ folders: true }`.
- The reader refuses an archive when its central directory has other bytes than its counted records. Other programs can extract entries from such bytes.
- A name without the UTF-8 flag is UTF-8 when its bytes are valid UTF-8. Other names are in code page 437, the characters of DOS.
- Examine the entries with [`findEscapes`](#the-check-before-an-extraction) before you write a file.
- The time comes from the extended timestamp field. Without it, the reader reads the DOS time as UTC, because a DOS time has no time zone.

`streamZipEntry` gives the bytes of one entry as chunks. Use it for an entry that is too large for memory. `listZipEntries` gives the records of the entries without their bytes.

```ts
import { ArchiveStreamError, listZipEntries, streamZipEntry } from "@mark1russell7/files/archive";

const list = listZipEntries(bytes);
if (list.ok) for (const entry of list.entries) console.log(entry.name, entry.size, entry.compressedSize);

const stream = streamZipEntry(bytes, "stop_times.txt");
if (!stream.ok) console.error(stream.error.kind, stream.error.message);
else {
  try {
    for await (const chunk of stream.chunks) handle(chunk);
  } catch (error) {
    if (error instanceof ArchiveStreamError) console.error(error.error.kind);
    else throw error; // an error of `handle`
  }
}
```

- The function checks the archive and the record of the entry before the stream starts. It gives a typed error, or the kind `missing` for a name that the archive does not have.
- The stream inflates one part at a time. It checks the size and the CRC-32 incrementally. A failed check throws an `ArchiveStreamError` from the loop.
- The loop gets the bytes before the checks end. Use the data only after the loop ends without an error.
- A `break` stops the inflater and releases it. Each loop over `chunks` starts a new stream.
- The limit of the entry stops a zip bomb. The default limits are 2 GiB and 65,535 entries, in `DEFAULT_ZIP_STREAM_LIMITS`.
- The second argument can also be an entry of `listZipEntries`. The function then does not look for the name again.
- An `ArchiveError` and an `ArchiveStreamError` have the error of zlib as their `cause`, when zlib gave one.

An archive that is too large for memory can stay in its file. `zipFileSource` gives the source of an open file. `listZipEntriesFrom` and `streamZipEntryFrom` read only the parts that they need.

```ts
import { open } from "node:fs/promises";
import { listZipEntriesFrom, streamZipEntryFrom, zipFileSource } from "@mark1russell7/files/archive";

const file = await open("feed.zip");
try {
  const source = await zipFileSource(file);
  const list = await listZipEntriesFrom(source);
  const entry = list.ok ? list.entries.find(({ name }) => name === "stops.txt") : undefined;
  const stream = entry && (await streamZipEntryFrom(source, entry));
  if (stream?.ok) for await (const chunk of stream.chunks) handle(chunk);
} finally {
  await file.close();
}
```

- Another source is an object with a `size` and a function `read(offset, length)`. For example, it can read ranges over HTTP.
- `streamZipEntryFrom` takes an entry of the list, so it does not read the central directory again.
- An error of the source, for example `EIO`, comes to the caller with no change. A source that gives too few bytes is the kind `truncated`.
- The source does not close the file. Close it after the last stream ends.

`writeZipEntries` writes a ZIP archive of entries. Each entry has a name, its bytes, an optional time of change and the method 8 (deflate) or 0 (stored). It can also have a kind and a mode.

```ts
import { readZipEntries, writeZipEntries } from "@mark1russell7/files/archive";

const bytes = writeZipEntries([{ name: "notes/a.txt", bytes: new TextEncoder().encode("text"), modified: new Date() }]);
const again = readZipEntries(bytes);
```

- The writer gives the same bytes for the same entries with the same version of zlib.
- The writer writes the time in an extended timestamp field, thus the reader gives it to the second. That field ends in January 2038. A later time is in the DOS field only, to two seconds and to the year 2107.
- The writer throws a `RangeError` for an entry that the reader refuses. Examples are a second entry of one name, a `\` in a name, half of a surrogate pair and a name of more than 65,535 bytes.
- The writer adds ZIP64 records when the archive needs them: 65,535 entries or more, or 4 GiB or more. With `{ zip64: "always" }`, it adds them to each archive.
- The reader has a limit of 65,535 entries by default. Set the limit `entries` to read an archive with more.

`writeZipChunks` gives the archive as chunks. The bytes of an entry can be a stream, so the memory does not hold a full entry or the archive.

```ts
import { createReadStream } from "node:fs";
import { writeZipChunks } from "@mark1russell7/files/archive";
import { writeFileAtomic } from "@mark1russell7/files/atomic";

async function* entries() {
  for (const name of ["data.db", "notes.txt"]) yield { name, bytes: createReadStream(name) };
}
await writeFileAtomic("backup.zip", writeZipChunks(entries()));
```

- The entries can also be an array. A generator opens each file only when the writer gets to it, and an array of read streams opens all the files at once.
- Put streams that are already open in an array. The writer does not see the streams of another iterable, for example of a `Map`, before their turn.
- The bytes of an entry can also be a `Uint8Array`.
- The sizes and the CRC-32 of a stream are in a ZIP64 descriptor after its data, because the writer does not know them before.
- An error of a stream ends the loop with that error, also when a file does not open. The writer then stops the other streams. `writeFileAtomic` then leaves no new file.
- `crc32` gives the CRC-32 of bytes.

## The list of a tar archive

`listTarEntries` gives the header of each entry of a tar or tar.gz archive. A read stream is a source, and `[bytes]` is a source with one chunk.

```ts
import { createReadStream } from "node:fs";
import { listTarEntries } from "@mark1russell7/files/archive";

const signal = AbortSignal.timeout(30_000);
const result = await listTarEntries(createReadStream("release.tgz"), { entries: 10_000, totalBytes: 50_000_000, signal });
if (result.ok) for (const entry of result.entries) console.log(entry.kind, entry.name, entry.size, entry.linkTarget);
else console.error(result.error.kind, result.error.message);
```

- The function reads ustar headers, PAX headers and the long names of GNU tar. The gzip magic selects the inflater.
- It skips the bodies, so memory does not hold the archive. A limit stops the list before the body of the entry. `DEFAULT_TAR_LIMITS` has the defaults, and `TAR_ERROR_KINDS` has each kind of an error.
- It gives a sparse file with the name and the size that GNU tar and Python extract. Its header has other ones.
- It refuses a name that is not UTF-8, and a PAX header with more than 16,384 records.
- An abort of `signal` stops the list and closes the source. The promise rejects with the reason of the signal.
- It does not throw on bad input. It gives an error with a kind, for example `truncated`, `bad-record` or `limit`. Only an error of the source rejects the promise.
- It gives an entry with the kind `other` for each type that it does not know, and for the label of a volume. Some tar programs extract such an entry as a file.
- The limit of the entries also limits the headers that are not entries, for example headers with no body.
- It refuses other bytes after one block of zeros, because tar programs do not agree on the end of such an archive.
- It refuses a header that two tar programs read in two ways, for example a link with a body. A check of the list then holds for the program that extracts.
- An archive with only zero bytes is an archive with no entries.
- The names and the link targets are as the archive has them. Examine the entries with [`findEscapes`](#the-check-before-an-extraction) before you write a file.

## The check before an extraction

`findEscapes` decides if a set of entries stays inside a folder, with the links of the set. It takes the entries of `readZipEntries` or of `listTarEntries`. An empty list tells that the set stays inside.

```ts
import { findEscapes, listTarEntries } from "@mark1russell7/files/archive";

const result = await listTarEntries(source);
if (!result.ok) throw new Error(result.error.message);
const escapes = findEscapes(result.entries);
for (const { entry, reason, message } of escapes) console.error(entry.name, reason, message);
if (escapes.length > 0) throw new Error("The archive writes out of its folder.");
```

- Give all the entries in one call, because a link changes the place of the entries below it. `isInside` knows no links, so it is not sufficient for an archive.
- Each finding has a reason of `ESCAPE_REASONS`: `zero-byte`, `absolute`, `parent`, `base`, `no-target`, `target` or `through-link`.
- The result holds for each order of the entries. It applies the path rules of Windows and of the other systems, and it ignores the case.
- The reason `through-link` is strict: the place of the link depends on a different link, and the set can be harmless.
- The check reads no disk. Extract to an empty folder, because the check does not know the links that a folder already has.
- The records of `listZipEntries` have no link targets, so the check reports each link with `no-target`. Use `readZipEntries` for an archive with links.
- The check does not examine the kind. Do not write an entry with the kind `other` as a file.

## Glob patterns

`globToRegExp` and `matchesGlob` read a pattern against a path with `/` separators.

| Form | Matches |
| --- | --- |
| `*`, `?` | Characters of one segment |
| `**` | Zero or more segments |
| `a/**` | `a` and each path below `a` |
| `**/b` | `b` at each depth, also at the top |
| `{a,b}`, `{a,{b,c}}` | One of the alternatives |
| `[abc]`, `[a-z]`, `[!abc]` | One character of the set, or not of the set. A negated set does not match `/`. |

The functions remove a leading `./` and read `\` as `/`. An unclosed `{` or `[` is a literal character. A `*` that is a full segment needs one character, so `a/*` does not match `a/`. A character outside the basic plane, for example an emoji, is one character. A range in the wrong order, `[z-a]`, has only its first character.

These forms have no special meaning here: `!a`, `@(a|b)`, `{1..3}`, `[[:alpha:]]` and the empty segment of `a//b`.

A group has the meaning of its alternatives, also with a `/` or a `**` in one: `{src/,}**/*.ts` is `src/**/*.ts` or `**/*.ts`. Two groups can multiply the count of the patterns. A glob that gives more than 4,096 patterns, or patterns with more than 4,096 wildcards, throws a `RangeError`. More than 100 groups in groups also throw it.

The time of a match grows with the length of the path, and not with a power of it. Thus a pattern with many wildcards cannot stop a server.

By default the wildcards match a name that starts with a dot. With `{ dot: false }`, a wildcard does not match a leading dot, as in `matchesGlob` of `node:path`.

With `{ slash: true }`, the wildcards also match a `/`, and `**` has the same meaning as `*`. The package patterns of pnpm have this rule.

The entry `@mark1russell7/files/glob` has only the glob functions and imports no `node:` module. A browser can load it.

```ts
import { globBase, isGlob, matchesGlob } from "@mark1russell7/files";

matchesGlob("src/a/b.ts", "src/**/*.{ts,tsx}");          // true
matchesGlob(".env", "*", { dot: false });                // false
matchesGlob("@scope/name", "*", { slash: true });       // true
globBase("packages/*/src/**/*.ts");                      // "packages"
isGlob("README.md");                                     // false
```

## Rules of .gitignore files

`compileIgnore` compiles the rules of one `.gitignore` text, with the syntax of git. Its second argument is the folder of the file, relative to the top of the tree. It gives `null` when a rule is not certain, for example a POSIX class `[[:alpha:]]`.

- `isIgnored` tells if the rules ignore the path itself. The last rule that matches decides. A walk that stops at an ignored folder needs only this function.
- `isIgnoredPath` also examines the folders above the path, as `git check-ignore --no-index` does. A path in an ignored folder is ignored, also after a rule with `!`.

`compileIgnore(text, base, { ignoreCase: true })` gives the rules of a repository with `core.ignoreCase`, the default of git on Windows and macOS. As in git, only the letters A to Z have no case then.

The rules compare the bytes of a name in UTF-8, as git does: a `?` matches one byte, so `??` matches `é`. One carriage return at the end of a line is a part of the line end. Each other one is a character of the rule.

Put the rules of a folder after the rules of the folders above it. A test compares the result with `git check-ignore` on generated rules and paths. The entry `@mark1russell7/files/ignore` imports no `node:` module, so a browser can load it.

```ts
import { compileIgnore, isIgnoredPath } from "@mark1russell7/files/ignore";

const rules = [...(compileIgnore("dist/\n*.log\n", "") ?? []), ...(compileIgnore("!keep.log\n", "sub") ?? [])];
isIgnoredPath("sub/keep.log", false, rules);             // false
isIgnoredPath("dist/keep.log", false, rules);            // true
```

## File modes

`lsMode` and `statMode` give an octal file mode in the forms of `ls -l` and `stat -c %a`. The functions do not access the file system.

A mode is 1 to 4 octal digits, for example `644` or `4755`. The first of 4 digits holds the special bits. `FILE_MODE_FORM` is the expression of this form, for a schema. A mode is also a number, for example the `mode` of `fs.Stats` or of an entry of an archive.

```ts
import { isFileMode, lsMode, statMode } from "@mark1russell7/files/mode";

lsMode("640");    // "-rw-r-----"
lsMode("4755");   // "-rwsr-xr-x": set-user-ID with the x bit
lsMode("2640");   // "-rw-r-S---": set-group-ID without the x bit
lsMode("1777");   // "-rwxrwxrwt": the sticky bit
statMode("0644"); // "644"
statMode(0o100644); // "644": the number of fs.Stats, without the bits of the kind
isFileMode("648"); // false
```

- The set-user-ID and set-group-ID bits give `s` in the place of `x`. The sticky bit gives `t`.
- An upper case `S` or `T` tells that the `x` bit is not set.
- `lsMode` gives the form of a regular file, with `-` at the start.
- `lsMode` and `statMode` throw a `RangeError` for a text or a number that is not a mode. Use `isFileMode` to examine the text first.

The entry `@mark1russell7/files/mode` imports no module. A browser can load it. The root entry also exports these functions.

## A cache of the text of files

The entry `@mark1russell7/files/text-cache` has `FileTextCache`. A server that reads the same files at each request takes an unchanged file from memory.

```ts
import { FileTextCache, filesMark } from "@mark1russell7/files/text-cache";

const cache = new FileTextCache(50_000_000);
cache.read("data/a.json").text;    // two stats and one read
cache.read("data/a.json").text;    // one stat: the text comes from memory
cache.forget("data/a.json");       // the next read reads the file again
cache.counts();                    // { hits: 1, reads: 1, entries: 0, … }

filesMark(["a.json", "b.json"]);   // the same text while no file changes
```

- Each read examines the file with one `stat`. A read from the disk has a second `stat` after it. The cache compares the device, the file id, the size, and the times of the last write and the last change.
- Two writes in one tick of the clock can have the same stats, also with a temporary file and a rename. Thus the cache does not trust the stats of a new change.
- A read in the first 50 ms after a change reads the file again the next time. On a file system with whole seconds, this time is 2.1 seconds.
- `filesMark` has the same rule. While a file has such a new change, each mark is different.
- A network drive can have a clock that differs from the clock of the computer. For a file on such a drive, call `forget` after a write, or from a watch.
- When a file changes during its read, the cache reads it again, at most three times. A file that still changes does not go into memory. Its stats are then from before the read.
- The entry with the oldest read goes first when the cache passes the limit. One character counts as one byte. Each file also counts its path and 250 bytes, so many small files have a limit too.
- With no argument, the limit is 160 MiB (`DEFAULT_CACHE_BYTES`), and one eighth of the heap limit at most.
- `fit` sets the limit from the size of the files. `cacheBytesFor` gives that number: three times the data, inside the same bounds.
- `read` throws the error of `node:fs`, for example for a missing file. The functions block, as `readFileSync` does.

The class writes no telemetry. Give the numbers of `counts` to your own metrics.

## An atomic write of a file

The entry `@mark1russell7/files/atomic` replaces a file in one step. A reader sees the old file or the whole new file. It does not see a part.

```ts
import { removeStaleTemps, renameWithRetry, retryWhileLocked, writeFileAtomic, writeFileAtomicSync } from "@mark1russell7/files/atomic";

await writeFileAtomic("state.json", text);                  // a temporary file, a flush, then a rename
await writeFileAtomic("key.pem", secret, { mode: 0o600 });  // no other user can read the temporary file
await writeFileAtomic("copy.bin", chunks);                  // an async iterable of bytes
writeFileAtomicSync("state.json", text, { fsync: false });  // no flush: faster, but a power loss can lose the write
await renameWithRetry("next.log", "old.log");               // the rename alone, with the same retry
await retryWhileLocked(() => unlink("old.log"));            // another operation, with the same retry
await removeStaleTemps("data", { olderThanMs: 3_600_000 }); // the temporary files that stopped processes left
```

`renameWithRetrySync`, `retryWhileLockedSync` and `removeStaleTempsSync` are the sync forms, for code that cannot wait.

- The temporary file is in the folder of the target, so the rename stays in one file system. The folder must exist.
- On Windows, an operation gives `EPERM`, `EACCES` or `EBUSY` while another program has the file open. The functions try again for 2 seconds (`WINDOWS_RENAME_RETRY_MS`).
- The retry is for each step of a write that such a lock can stop. These steps are the look at the old file, the new temporary file, the rename and the removal. The steps share the 2 seconds.
- `renameRetryMs` sets this time, and `retryMs` sets it for `retryWhileLocked`. The default is 0 on the other platforms.
- After a failure, for example a full disk, the function removes the temporary file and throws the error. The target keeps its old bytes.
- One failure comes after the rename: the flush of the folder on Linux and macOS. The function throws its error, and the target has the new bytes.
- A process that stops in the middle leaves the target whole. Its temporary file `.<name>.<16 hex digits>.tmp` stays in the folder.
- `removeStaleTemps` removes such files and gives their paths. `isAtomicTempName` tells if a name has this form. Give a time that is longer than your longest write, so that the file of a write that runs stays.
- The new file gets the permissions of the old file, or `mode`. It does not get the owner of the old file. With another owner or group, it loses the setuid and the setgid bit.
- A symbolic link stays a link, and its target gets the new bytes. A link with no target becomes the new file.
- Another hard link to the old file keeps the old bytes, because the write makes a new file.
- A FIFO, a socket or a device at the path stays, and the function throws `ENOTSUP`. A path with a separator at its end throws `EISDIR`.
- The async functions take a `signal`. An abort before the rename stops the write and removes the temporary file. The error is the reason of the signal.
- Two writers of one file do not mix. The file gets the data of the last rename.
- The sync form blocks the thread, also during the retry.

The functions write no telemetry. The error has the `code` of `node:fs`, for the log of the caller.

## URL paths

The entry `@mark1russell7/files/url-path` operates on the path of a URL, with `/` as the only separator. It imports no module, so a browser can load it.

```ts
import { isUnderBase, joinUrlPath, withEndSlash, withoutEndSlash } from "@mark1russell7/files/url-path";

withoutEndSlash("/docs//");                    // "/docs"
withoutEndSlash("//");                         // "/"
withEndSlash("/docs");                         // "/docs/"
withEndSlash("");                              // "/"
joinUrlPath("/docs/", "/guide", "start/");     // "/docs/guide/start/"
joinUrlPath("/docs", "", "guide");             // "/docs/guide"
isUnderBase("/docs/x", "/docs/");              // true
isUnderBase("/docs2", "/docs");                // false
isUnderBase("/any/path", "/");                 // true
```

- `withoutEndSlash` removes the slashes at the end. A path of slashes only becomes `/`, and the empty text stays empty.
- `withEndSlash` gives exactly one slash at the end. The empty text becomes `/`.
- `joinUrlPath` puts exactly one slash between two parts. It keeps one slash at the start of the first part and at the end of the last part.
- `joinUrlPath` ignores each empty part, and it keeps the slashes inside a part.
- `joinUrlPath` makes one slash of a run at the start. Before the first name, a `\`, a space and a control character get a percent escape. Thus the result is not a reference to a different host, as `//host/path` and `/\host/path` are.
- The first part can have a scheme, for example `javascript:`. Start it with a slash when a user gives a part.
- `isUnderBase` is true for the base and for each path under it at a slash. It ignores the slashes at the end of the base.
- The empty base and a base of slashes only are the root. Each path is under the root.

The functions read the characters in a loop, with no regular expression. A long run of slashes costs time that grows linearly with its length.

The functions do not read a query, a fragment, a percent escape or the segments `.` and `..`. `isUnderBase` compares the characters exactly, so `/Docs` is not under `/docs`. It examines a path, not a URL: `//host/docs` is not under `/docs`, but each text is under the root `/`. `/docs/../admin` is under `/docs`, so give it `new URL(path, origin).pathname` for a path from a user.

A test reads the module graph of each entry for a browser: `./url-path`, `./glob`, `./ignore`, `./mode`, `./path` and `./structure`. It bundles the entry with esbuild and fails when a file of the graph imports a Node built-in. The root entry also exports the functions of the first four. It does not export the names of `./path` and `./structure`.

## Paths as lists of steps

A place in a document, the path of a URL and a file path are all lists of steps. The entry `@mark1russell7/files/path` has one type for them, with one join. It imports no module, so a browser can load it.

```ts
import { DOT_PATH, isPrefixPath, joinPaths, JSON_POINTER, parentPath, readPath, URL_PATH } from "@mark1russell7/files/path";

const user = joinPaths(["users"], ["0"]);      // ["users", "0"]
parentPath(user);                              // ["users"]
isPrefixPath(["users"], user);                 // true
readPath({ users: [{ name: "Ada" }] }, [...user, "name"]); // "Ada"

JSON_POINTER.format(["users", "a/b"]);         // "/users/a~1b"
DOT_PATH.parse("users.0.name");                // { tag: "ok", value: ["users", "0", "name"] }
URL_PATH.format(["docs", "a b"]);              // "/docs/a%20b"
URL_PATH.parse("/docs/..");                    // { tag: "err", error: … }
```

- `EMPTY_PATH` has no steps, and it changes no path in a join. `parentPath` of the empty path is `undefined`.
- `isPrefixPath` compares full steps, so `["doc"]` is not a prefix of `["docs"]`.
- `readPath` gives `undefined` for a place with no value. It reads only own properties, and an index of a list has no zero at the start.
- A read at the join of two paths gives the same value as two reads, one after the other.

Each text form has `format`, `parse` and `holds`. `parse(format(path))` gives the path again. `format` throws a `RangeError` for a step that the form does not hold. `parse` gives an error as a value, and it does not throw.

| Form | Example | Empty path | Steps with no text |
| --- | --- | --- | --- |
| `JSON_POINTER` | `/users/0/a~1b` | the empty text | none |
| `DOT_PATH` | `users.0.a\.b` | the empty text | the empty step |
| `URL_PATH` | `/docs/a%20b` | `/` | the empty step, `.`, `..` and half of a surrogate pair |
| `POSIX_PATH` | `src/index.ts` | `.` | the steps of `URL_PATH`, and a step with a slash or NUL |
| `ABSOLUTE_POSIX_PATH` | `/etc/hosts` | `/` | the same steps as `POSIX_PATH` |

`parse` of a URL path and of a file path refuses a slash at the end.

The entry `@mark1russell7/files/structure` gives the type as data: the domain, the codecs, the join, the order of the prefixes and the read. The tests give it to the check of `@mark1russell7/structures`, and each law also fails for a wrong operation.

## File walks

`findFiles` gives the sorted absolute paths of the files that match the include patterns and no ignore pattern. By default, it does not enter `node_modules` or `.git` (`SKIPPED_FOLDERS`). It does not follow the links that it finds.

```ts
import { findFiles } from "@mark1russell7/files";

const files = findFiles({
  root: process.cwd(),
  include: ["docs/**/*.md", "packages/*/src/**/*.ts"],
  ignore: ["**/*.test.ts"],
});
```

The patterns have these rules:

- The form of the path does not change the result: `./src//a/../*.ts` is `src/*.ts`. A `..` after a wildcard throws a `RangeError`.
- The pattern `x/*` in `ignore` leaves out the contents of `x`, and not `x` itself. `x/**`, `x/` and `x` also leave out the folder.
- A file that a pattern names is always in the result. The ignore patterns do not apply to it.
- A name can have a bracket or a brace, for example `app/[slug]/page.tsx`. The walk gives that file, and also each file that the pattern matches.
- In a pattern with a wildcard, write `[[]` for the character `[` and `[{]` for `{`. For example, `app/[[]slug]/*.tsx` matches `app/[slug]/page.tsx`.
- The walk always enters the folder that a pattern names, for example `node_modules/a` of `node_modules/a/*.js`. The folder can be a link, a skipped name or an ignored folder.
- The walk does not enter a folder below it when `skip` has its name or when an ignore pattern matches it.

`findEntries` takes the same options. It also gives the folders, the links and the other entries that match. A pattern `x/**` also gives the folder `x`. `findFiles` gives the files of `findEntries`, and each link to a file that a pattern names.

```ts
import { findEntries } from "@mark1russell7/files";

const entries = findEntries({ root: process.cwd(), include: ["src/**"], ignore: ["src/gen/**"], skip: [] });
entries[0]; // { path: "/work/src", kind: "directory" }
```

The walk reads only the folders that a pattern needs. For `*.json` it reads the root and no other folder. With more than one pattern, it reads each folder one time.

The option `skipFolder` decides with the path of a folder, when a name in `skip` is not sufficient. The walk does not enter a folder for which it gives `true`. The function `walk` has this option too.

```ts
import { existsSync } from "node:fs";
import { join } from "node:path";
import { findFiles } from "@mark1russell7/files";

// The files of a repository without the repositories inside it
findFiles({ root: "/work", include: ["**/*.ts"], skipFolder: (path) => existsSync(join(path, ".git")) });
```

`findFilesAsync` and `findEntriesAsync` give the same results with `node:fs/promises`. Use them in a server: the walk does not block the event loop. They read up to 16 folders at one time. The option `signal` stops them, and it also stops `walk`.

```ts
import { findEntriesAsync } from "@mark1russell7/files";

const entries = await findEntriesAsync({ root: process.cwd(), include: ["src/**"] });
```

A walk leaves out some paths. The option `onLeftOut` tells each one, with the reason. Use it when a gap is a fault, for example in a backup.

```ts
import { findFiles, type LeftOut } from "@mark1russell7/files";

const leftOut: LeftOut[] = [];
const all = findFiles({ root: "/work", include: ["**/*"], skip: [], onLeftOut: (one) => leftOut.push(one) });
leftOut; // [{ path: "/work/current", reason: "link", kind: "symlink" }, { path: "/work/key", reason: "unreadable", kind: "directory", code: "EACCES" }]
```

The list `LEFT_OUT_REASONS` has each reason:

| Reason | The path |
| --- | --- |
| `skipped` | A folder whose name is in `skip`, or for which `skipFolder` gives `true` |
| `ignored` | A path that an ignore pattern matches, or that `exclude` of `walk` has |
| `link` | A link that `findFiles` does not give, or a link to a folder that the pattern does not match |
| `kind` | A socket, a device, a folder that a pattern of `findFiles` names, or a file in the place of a folder |
| `missing` | A path that a pattern names and that does not exist, or a folder that went away during the walk |
| `unreadable` | A path that the system does not let the walk read. The field `code` has the code of the error. |

- A folder that the walk did not enter is one entry of the list. The paths below it are not in the list.
- An entry that no include pattern matches is not in the list.
- With two patterns, one can enter a folder that the other skipped. The folder is then in the list, because the result can miss files of the other pattern.
- With `onLeftOut`, a folder that is not readable does not end the walk. Without it, the walk throws the error, because nothing else tells the gap.
- A folder that goes away during the walk has no entries, with the option and without it.

`walk` gives an entry for each name and for each file and folder below it. It gives a folder before its contents and the contents in the order of their names. The form of a name does not matter: `./src` and `src/` are `src`. It does not follow a link. It has the option `onLeftOut` too.

```ts
import { walk } from "@mark1russell7/files";

for await (const entry of walk("/work", ["src", "README.md"], { exclude: new Set(["/work/src/gen"]) })) {
  entry.kind;  // "file", "directory", "symlink" or "other"
  entry.name;  // the path relative to the base, with "/" separators
  entry.stats; // the result of lstat
}
```

## License

MIT
