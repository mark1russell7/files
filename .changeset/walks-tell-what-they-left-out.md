---
"@mark1russell7/files": minor
---

The walks tell what they leave out. The option `onLeftOut` of `findFiles`, `findEntries` and `walk` gives each path that the walk left out, with the reason: a skipped folder, an ignored path, a link, another kind, a missing path, or a path that the system does not let the walk read. With the option, a folder that is not readable does not end the walk.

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
