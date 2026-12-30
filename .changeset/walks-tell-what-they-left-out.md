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
