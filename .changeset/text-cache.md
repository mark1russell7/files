---
"@mark1russell7/files": patch
---

The entry `./text-cache`: `FileTextCache` gives the text of an unchanged file from memory, with a `stat` at each read and a limit of its size. `filesMark` tells if some files changed. The root entry has `pathKey`, `nameKey` and `pathKeys`, the keys for a comparison of paths.
