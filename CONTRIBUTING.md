# Contributing to TraceDojo

## Before any release: `npm run journey`

Unit tests prove the code works. They do not prove that a newcomer who follows the
docs gets what the docs promise. Before you publish `@tracedojo/sdk`, `tracedojo`
on npm, or `tracedojo` on PyPI, run this from the repository root and make sure it
passes:

```sh
npm ci
npm run journey
```

It needs Node (see `.nvmrc`), Python 3.10 or later, and [uv](https://docs.astral.sh/uv/).
It takes about 10 to 20 seconds, makes no paid model calls, and publishes nothing.
CI runs it as the `journey` job on every push and pull request.

What it does, in `scripts/journey.mjs`:

1. **Installs the real artifacts.** It runs `npm pack` for `@tracedojo/sdk` and
   `tracedojo`, and `uv build` for the Python wheel, then installs them into new
   empty folders the way a user would. It never runs the workspace source.
2. **Checks the docs against the CLIs.** It reads the fenced shell blocks and
   inline commands in `docs/WORKFLOWS.md`, `README.md`, `packages/sdk/README.md`,
   and `packages/python/README.md`. Every `tracedojo <subcommand>` must exist in
   the CLI it is shown for, JavaScript or Python, and every `tracedojo@X` and
   `@tracedojo/sdk@X` pin must match the current `package.json` versions. A
   failure names the doc, the line, and the missing command. All packages must
   share one version number: `packages/sdk`, `packages/npx` and its exact
   `@tracedojo/sdk` dependency, and Python's `pyproject.toml` and `__version__`.
3. **Checks the claims about Python.** Where the docs list what the Python CLI has,
   it must have it. Where they say Python has the same commands or flags as the
   JavaScript CLI, Python must cover the newcomer commands (`demo`, `init`, `test`,
   `explain`, `compare`, `upload`, `model-stub`).
4. **Walks the newcomer path for both CLIs.** `demo` (its output must match the
   README), `explain` on the demo reports, `init`, `test` (exit 0), the documented
   break step (exit 1, two double bookings), restore (exit 0), `compare` (exit 0,
   two improvements; a missing report exits 3), and `--version` (exit 0).

If you change a command, a flag, an exit code, or the starter, update the docs in
the same pull request, or the journey fails.

### Known failures

`KNOWN_FAILURES` at the top of `scripts/journey.mjs` lists product bugs or
pending decisions that are being handled elsewhere, each tied to its finding. Their
checks are reported as `xfail` and do not fail the run. An entry that no check hits
in a run is stale: the journey fails and tells you to remove it. So each known
failure goes strict the moment its fix lands, and a later regression fails the
gate. Today the only entry is `versions-aligned`: all packages move to one shared
version at 0.8.0. `JOURNEY_STRICT=1 npm run journey` fails on known failures too;
use it to check a release candidate.

`JOURNEY_KEEP=1` keeps the temporary folders so you can inspect the installed
packages and reports.

## Python SDK

See [`packages/python/CONTRIBUTING.md`](packages/python/CONTRIBUTING.md) for how
Python and JavaScript parity is tested.
