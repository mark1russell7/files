---
"@mark1russell7/files": minor
---

The ignore rules, the globs and the text cache agree with git and with the disk.

- `compileIgnore` reads a rule as git does: one carriage return at the line end, one byte order mark, the spaces at the end, a set with a range in the wrong order, and `**` after a plain start. `isIgnored` compares the bytes of a name in UTF-8, so the field `regex` of a rule now reads the bytes and not the name.
- A group of a glob has the meaning of its alternatives, also with a `/` or a `**` in one: `{src/,test/}**/*.ts` finds the files of both folders. A glob with groups that give more than 4,096 patterns, or patterns with more than 4,096 wildcards, throws a `RangeError`.
- The time of a match of a glob or of an ignore rule grows with the length of the path. A pattern with many wildcards took a time with a power of the length.
- `FileTextCache` gives no old text after two writes of one size in one tick of the clock, and `filesMark` gives no equal mark for them. A file with a change in the last 50 ms is read again, or 2.1 seconds on a file system with whole seconds.
- `matchesGlob` keeps the last 100 globs, so a call in a loop does not make the expression again.
- `findFiles` and `findEntries` read only the folders that can have a match: `*.json` reads the root only. With more than one include pattern, they read each folder one time.
