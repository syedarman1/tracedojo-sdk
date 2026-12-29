<!-- SPDX-License-Identifier: Apache-2.0 -->

# Your first TraceDojo workflow

This folder holds a booking test (`workflow.json`) and a file with a simulated tool
and an example agent (`adapter.py`). Run it from the folder above this one:

```sh
tracedojo test --config dojo/workflow.json --adapter dojo/adapter.py --out .tracedojo/first-report.json
```

## Connect your agent

Replace `create_agent` in `adapter.py` with your agent. Route every tool call
through `await context.call(name, args)` and keep conversation state inside the
agent each trial creates. Replace the simulated tools and the checks in
`workflow.json` with ones for your app.

## No model key yet

To see an OpenAI-client agent run with no key, try
`tracedojo init --template scripted-model --out dojo-scripted`. You can run
this suite without a model key too: add
`"model": { "script": "model-script.json" }` to `workflow.json` and write a
scripted plan. See https://tracedojo.com/docs#run-without-a-model-key.

## Learn more

The full guide is at https://tracedojo.com/docs. Add `.tracedojo/` to
`.gitignore`; reports can contain application data.
