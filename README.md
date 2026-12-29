# supervisor

A Pi extension that arms a persisted goal and asks an isolated reviewer model whether the final assistant message substantively completes it or reports a terminal failure. The reviewer can disarm the goal or request one more assistant turn with concrete feasible unfinished work.

## Install

Requires Node 22.19 or newer and Pi 1.11.0 or a compatible host.

```sh
pi install ./
```

For development, load the entry point directly:

```sh
pi -e ./src/index.ts
```

The package manifest declares `pi.extensions` as an array containing `./src/index.ts`.

## Configuration

Set the dedicated reviewer model as a top-level Pi setting in `~/.pi/agent/settings.json` or the project settings file:

```json
{
  "supervisor": "routerai/mistralai/mistral-5-nano"
}
```

The value is `provider/modelId`. The extension splits at the **first** slash, so the example resolves provider `routerai` and model id `mistralai/mistral-5-nano`. The model must already be registered and authenticated in Pi. Supervisor does not read or configure credentials.

Review calls use public `ctx.modelRegistry.streamSimple(...).result()` with `reasoning: "low"`. RouterAI accepts the configured model at thinking level `low` but rejects `off`; explicitly requesting `low` also avoids Pi's default of `off` when the option is omitted. Review calls omit `thinkingBudgets` and `toolChoice`. Pi's provider-neutral `toolChoice` supports only `auto` and `none`, so supervisor does not force a tool call. A response without one valid decision is treated as malformed and leaves the goal armed.

## Arm and disarm

The model-callable `goal` tool accepts:

- `goal`: the substantive outcome.
- `constraints`: restrictions on the work; may be an empty string.
- `definitionOfDone`: observable completion conditions.

The tool instructs the main agent to report failure, infeasibility, or a hard blocker honestly within the constraints rather than use hacky workarounds or pursue a solution at any cost.

It writes `.pi/supervisor/goal.json` beneath the current project. `.pi` comes from Pi's exported `CONFIG_DIR_NAME`. Writes use an adjacent temporary file followed by rename.

```json
{
  "version": 1,
  "goal": "Ship the feature",
  "constraints": "Keep the change small",
  "definitionOfDone": "Behavior tests and typechecking pass"
}
```

This is the only persisted goal shape. Extra fields, wrong types, a different version, blank `goal` or `definitionOfDone`, and malformed JSON are invalid. Automatic paths warn and leave an invalid file untouched. A missing file means disarmed and causes no reviewer call.

Use the slash command:

```text
/supervisor         Show armed or disarmed status.
/supervisor off     Delete the goal and disarm.
/supervisor clear   Same as off.
```

## Review behavior

On `agent_before_settle` with outcome `completed`, supervisor loads the goal and makes one fresh model request containing only:

1. The supplied goal, constraints, and definition of done.
2. Text from the last assistant message.
3. A final user instruction to review that answer and call exactly one decision tool. Ending with a user message keeps the request valid for providers that reject assistant-final prompts.

It does not inspect the repository, files, session manager, earlier conversation, thinking blocks, or tool outputs. The reviewer receives exactly one plain JSON-schema tool and no repository tools:

- `verdict` with no arguments (`{}`). Supervisor deletes the goal and does not request a continuation. This is used both when the goal is substantively complete and when the final message reports a terminal failure, infeasibility, or hard blocker.
- `verdict` with one nonempty `unfinishedWork` string (`{"unfinishedWork":"Add the missing test"}`). Supervisor keeps the goal, appends a visible `custom_message` of type `supervisor`, and returns `continue: true`. Pi converts that custom message to a user-role LLM message.

Pi tool arguments must be JSON objects, so the continuation string is carried by the optional `unfinishedWork` field rather than as a literal root-string argument.

Blank or malformed decisions, unresolved models, invalid configuration, provider errors, and aborts leave the goal armed and do not auto-continue. Supervisor never returns `continue: false`; natural Pi continuation is not suppressed.

The reviewer is instructed to avoid wording and minor-detail nitpicks, call `verdict` with no arguments when only optional polish remains, and treat a final report of failure, infeasibility, or a hard blocker as terminal rather than demanding a solution. Feasible but incomplete work can still continue. It must not demand hacky workarounds or a solution at any cost, especially when this would violate the constraints. `unfinishedWork` is reserved for concrete, feasible substantive work.

## Continuation limit

The cap is an in-memory count of at most **3 valid supervisor-requested continuations per armed goal**. After three valid `verdict` continuations, the next completed settle deletes the valid goal, notifies the user, and performs no review or continuation. This bounds automatic loops without adding a persisted state machine.

The count resets after a successful new `goal` call, `/supervisor off` or `clear`, `session_start`, and a successful empty-`verdict` disarm. Because it is intentionally in memory, reloading or starting a session also resets it.

## Development

```sh
npm install
npm run typecheck
npm test
npm run test:loader
# or all three
npm run check
```

The Node built-in tests drive the registered tool, command, and settle handler. They use real goal files under `.scratch` and fake only the public extension/model boundaries. SDK integration tests additionally run real Pi sessions with an in-memory faux provider, exercising goal-tool execution, settlement review, continuation, and disarm without network or credentials. The loader smoke check loads the actual TypeScript entry point through Pi's public `discoverAndLoadExtensions` with an isolated `.scratch` agent directory.
