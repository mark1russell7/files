# Patches of the atomic write

The entry `./atomic` of `@mark1russell7/files` is the one home of the atomic write. These patches put the other copies on it. The patches of systems, client and headroom wait for the first version on npm that has the entry. Without that version, their install fails. The version 0.0.17 does not have the entry. The patches name `^0.0.18`, the next version. A caret range of a `0.0.z` version accepts that one version only, so write the version of the release when it is a different one.

| Patch | Repository | What it does |
| --- | --- | --- |
| `atomic-write-systems.patch` | `mark1russell7/systems` | The host of `@mark1russell7/service` writes with `writeFileAtomic` and renames with `renameWithRetry`. The tool cache of `@mark1russell7/kind` writes with `writeFileAtomicSync`. |
| `atomic-write-client.patch` | `mark1russell7/client` | `@procedures/fs/files` exports the functions of this entry, and its own copy goes. The writers in `store`, `geo`, `archive`, `s3`, `browser` and `sqlite` use the entry too. |
| `atomic-write-headroom.patch` | `mark1russell7/headroom` | Eight writers of whole files use the entry. The download of a result uses its rename. |
| `home-map-template.patch` | `mark1russell7/template` | The map of homes gives the atomic write to the area `files`. |
| `ci-windows.patch` | this repository | The job `ci` also starts on Windows. Only there does a program that reads a file block the rename. |

To apply a patch, do these steps in a clone of its repository:

1. Start `git apply --3way <patch>`. When `main` is newer than the commit below, `--3way` merges the patch.
2. Start `pnpm install`. The patches do not have the lockfile.
3. Start the tests and the type check of the changed packages.

The patches apply to these commits of `main`: `00d6468e` (systems), `33939a39e` (client), `1011256` (headroom) and `b664f41` (template). The changed packages passed their type check and the tests of the changed files on Linux, with a packed build of this branch.

## The map of homes comes first

The rule `home-package` of `conventions check` refuses `writeFileAtomic` in this repository, because the map still gives the name to `@procedures/fs`. The rule does not accept an exception for a file that the change adds. Thus `check:conventions` fails on this branch until these steps are done:

1. Merge `home-map-template.patch` and release `@mark1russell7/conventions`.
2. Raise `@mark1russell7/conventions` in this repository.

With the patch, the rule passes on this branch. This patch does not wait for a version of `@mark1russell7/files`.

## Tests of the patches

- **systems:** `packages/service/src/host/node.test.ts` gives `EPERM`, `EACCES` and `EBUSY` on the first rename. The write ends with the new content. With the plain rename of before, the three tests fail.
- **client:** `packages/client-fs/src/files/atomic.home.test.ts` compares the exports with the functions of this entry. It fails when the package has a copy.

## Renames that stay

These renames in the three repositories do not use `writeFileAtomic`. Each one has its reason.

| File | Reason |
| --- | --- |
| client `packages/client-fs/src/procedures/fs/move.ts` | The rename is the work of the procedure. It writes no temporary file. |
| client `packages/client-node/src/fresh-bundle.ts` | It renames a folder. An error tells that the same build exists, so a second try has no use. |
| client `packages/client-snapshot/src/procedures/snapshot/restore.ts` | An entry can be a folder, and its destination does not exist at that point. |
| client `packages/server/src/procedures/server.start.ts`, `packages/mark/src/lockfile.ts` | It moves an old log. It writes no file. |
| systems `packages/service/src/file-log.ts`, `packages/service/src/host/logs.ts` | It moves an old log. A log in one process does not wait for a reader. The second file renames through the host, thus with the retry. |
| systems `packages/harness/image/native/src/bin/inject.rs` | It is a Rust program in a container of a lab. It measures the time of the rename itself. |
| systems `packages/kind/src/lab.ts` | It is a shell command in a pod with Linux. |
| systems `packages/prober/image/compare.sh` | It makes the input of a test in a container with Linux. |
| headroom `packages/daemon/src/deploy.ts` (`pointLink`) | It moves a link and not a file. |
| headroom `packages/daemon/src/serve-parts.ts` | It moves an old log, and the daemon does not wait. |

Five writers make the temporary file themselves, because a different program or a stream writes it. They are `archive`, `s3`, `browser` and `sqlite` of client, and `remote-run.ts` of headroom. Only their last rename comes from this entry, as `renameWithRetry`.
