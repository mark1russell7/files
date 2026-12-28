---
"@mark1russell7/files": patch
---

The entry `./atomic`: `writeFileAtomic` and `writeFileAtomicSync` replace a file in one step, with a temporary file, a flush and a rename. On Windows, they try the rename again while another program has the target open. `renameWithRetry` and `renameWithRetrySync` do the rename alone. A failed close does not close the same descriptor a second time.
