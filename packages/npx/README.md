# TraceDojo

A booking succeeds. Its confirmation times out. Your agent retries and books twice.

TraceDojo makes that failure happen on purpose, shows what actually changed, and checks the fix.

```sh
npx tracedojo@0.11.0 demo
npx tracedojo@0.11.0 init
npx tracedojo@0.11.0 test
```

Use Node.js 22.23.1 or later. The demo is scripted and requires no model key.
It saves the failed and fixed reports and prints an `explain` command that shows
what the agent saw and what changed, in the terminal, with no account.

This package is the Apache-2.0 command-line launcher for
[@tracedojo/sdk](https://www.npmjs.com/package/@tracedojo/sdk).

[Setup guide](https://tracedojo.com/docs)
· [Security](https://tracedojo.com/docs/security)
· [Limitations](https://tracedojo.com/docs/limitations)
· [Dashboard](https://tracedojo.com)
