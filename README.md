# files

Plain functions for paths, glob patterns, file walks, archives and atomic writes on Node.js. They use only `node:` modules.

| Package | Description |
| --- | --- |
| [`@mark1russell7/files`](packages/files) | Functions for paths and files, in ten entries |

| Entry | What it has | In a browser |
| --- | --- | --- |
| `@mark1russell7/files` | The home folder, a path inside a folder, find-up, keys of paths and file walks with excludes | no |
| `./archive` | The reader and the writer of ZIP archives, and the list of a tar archive | no |
| `./atomic` | The atomic write of a file, and the retry while another program has a file open | no |
| `./glob` | The match of a path with a glob pattern | yes |
| `./ignore` | The rules of a `.gitignore` file | yes |
| `./mode` | The mode of a file as text | yes |
| `./path` | A path as a list of steps, with its text forms | yes |
| `./structure` | The type of a path and its laws as data | yes |
| `./text-cache` | A cache of the text of files | no |
| `./url-path` | The path of a URL | yes |

The [README of the package](packages/files/README.md) tells how to use each entry.

The site has a glob tester: <https://mark1russell7.github.io/files/>.

## Work on the repository

```sh
pnpm install
pnpm test
pnpm typecheck
```

`docs/ROADMAP.md` has the plan. `RELEASING.md` tells how a release works.

## License

MIT
