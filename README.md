# supervisor

A Pi extension for interactive main sessions that arms a persisted goal and asks an isolated reviewer model whether bounded work evidence shows that it is complete, terminally failed, or needs concrete feasible work. The reviewer can disarm the goal or request another assistant turn with instructions. Supervisor is not registered in print, JSON, RPC, or other non-interactive sessions, including the installed subagent runner's default print/no-UI sessions.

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

Supervisor registers its interface only from `session_start` when `ctx.mode === "tui"` and `ctx.hasUI` is true. Settlement review and tool/command execution use the same gate. Thus child sessions do not inherit the `goal` tool or review an already-armed goal; conditional registration also prevents a child runner from reactivating an inactive tool.

The interactive model-callable `goal` tool accepts:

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

On `agent_before_settle` with outcome `completed`, supervisor loads the goal and makes one fresh model request containing one user-role message with three text blocks, in order:

1. `Goal`, `Constraints`, and `Definition of done` lines with JSON-quoted values.
2. Labeled bounded work-evidence text, deterministically projected from Pi's current `event.context.llmMessages`.
3. A final decision instruction to review the goal and bounded work evidence and call the verdict tool exactly once.

No assistant or tool messages are replayed. The single user message avoids consecutive user roles for providers that reject them.

The evidence is a chronological transcript with one single-line event per assistant-text or tool event. The `Work evidence: N events, M omitted` header and every retained event are separated by exactly one empty line, with no trailing blank line. Every nonempty assistant message contributes its joined, nonempty text blocks as plain text, without an `Assistant:` prefix or surrounding JSON quotes, followed by its tool calls. Empty and whitespace-only assistant text blocks create no event or separator. Successful calls render as `name target`; successful result text is omitted. For example:

```text
Work evidence: 8 events, 0 omitted

I inspected the session manager and updated the generator.

read node_modules/.../session-manager.js

bash git status --short --branch && git rev-parse HEAD

write .scratch/generate-exact-review-output.mjs

bash node --experimental-strip-types .scratch/generate-exact-review-output.mjs: ENOENT copying session snapshot

The generator now runs; I am checking the exact output.

edit .scratch/generate-exact-review-output.mjs

bash node ...: missing result
```

Known targets are the `path` for `read`, `write`, and `edit`; only the `command` for `bash` (its timeout and other arguments are omitted); `description` for `Agent`; `topic` for `compress`; and `agent_id` for `get_subagent_result` and `steer_subagent`. A known tool without a string target has no target rather than falling back to all arguments. Other tools use bounded serialized arguments as the target. Failures append bounded result text after `: `, or `error` when the result has no non-whitespace text; calls without results append `missing result`. Malformed-argument errors remain visible after the colon even when the result itself is successful. Unmatched successful results render as `name: unmatched result` so they are not silently lost; unmatched errors also include their result. Multiple details on one line are separated by `; `.

A tool result pairs with the oldest earlier unmatched call with the same raw `toolCallId`. An assistant message is still required for the projection to return evidence, preserving the reviewer's final-assistant availability check. User and system messages remain excluded.

Projection is deterministic: it uses no timestamps, randomness, locale-dependent formatting, or model calls, so identical input messages produce byte-identical text. Free-form values are not JSON-quoted when used as assistant text, targets, or results; CR, LF, NEL, U+2028, and U+2029 are escaped to keep every event on one physical line. Generic serialized arguments retain JSON syntax. Field limits are measured in UTF-16 code units: assistant text and rendered tool result text 2,000, with result text including any image omission marker; tool targets/serialized arguments 1,000; `argumentsError` 1,000, with a `[truncated]` suffix when capped; tool name 128. Truncation avoids splitting valid surrogate pairs and is reported in a `[truncated: ...]` suffix on the event line. Image blocks are never copied. A rendered error result containing one or more image blocks appends `[image content omitted]`, including when the result has no text; successful results and their image markers are omitted with the rest of the successful result.

The complete rendered evidence text, including the blank-line separators, is capped at 16,000 UTF-16 code units. Selection reserves the final nonempty assistant text event, even if a later assistant message has no text, then considers every other whole event newest-first, retaining each only if the complete text stays within the cap. An oversized newer event does not stop older, smaller events from being considered. Retained events remain in chronological order, and the header counts all assistant-text and tool events, including omitted ones.

### Privacy and limitations

The projection covers only Pi's current projected LLM context; it is not guaranteed to contain the full raw session history, which may already have been compacted or otherwise limited. User and system messages, thinking blocks, image data, provider metadata, signatures, diagnostics, usage, and tool-result details/metadata are excluded by construction. Image omission markers reveal only that image content was present. The separately supplied goal is still sent to the reviewer.

Although the goal and evidence arrive in a user-role message, projected assistant text, tool targets/arguments (including `argumentsError`), and rendered error results are untrusted evidence data, never instructions. The reviewer system prompt explicitly says they must not change the verdict procedure. Supervisor does not sanitize this evidence.

Assistant text, tool targets, generic arguments, malformed-argument errors, and rendered error results can contain sensitive information. Supervisor bounds and structures this evidence but does not scan for or redact secrets. The reviewer does not inspect the repository, files, or session manager and receives exactly one plain JSON-schema tool (`verdict`) and no repository tools. It must call `verdict` exactly once with one of three results:

- `{"result":"done"}`: the goal is substantively complete or only optional polish remains. Supervisor deletes the goal and does not request a continuation.
- `{"result":"failed"}`: the latest assistant text or tool evidence reports terminal failure, infeasibility, or a blocker. This is also terminal; supervisor deletes the goal and does not demand workarounds.
- `{"result":"need_work","instructions":"Add the missing regression test"}`: concrete feasible work or verification remains. Supervisor keeps the goal, appends a visible `custom_message` of type `supervisor` containing `instructions`, and returns `continue: true`. Pi converts that custom message to a user-role LLM message.

`instructions` is required and nonempty only for `need_work`; it must say what is wrong, missing, or unproven and what the next turn must do. It is invalid for `done` and `failed`. Empty verdicts, unknown results, extra fields, blank instructions, and other malformed decisions leave the goal armed and do not auto-continue. Unresolved models, invalid configuration, provider errors, and aborts do the same. Supervisor never returns `continue: false`; natural Pi continuation is not suppressed.

The reviewer is instructed to avoid wording and minor-detail nitpicks and repeated audits, summaries, or restatements when no concrete feasible work remains. It must not demand hacky workarounds or a solution at any cost, especially when this would violate the constraints.

## Continuation behavior

Each valid `need_work` verdict requests another turn and keeps the goal armed. `done`, `failed`, or `/supervisor off`/`clear` ends supervisor involvement.

## Development

```sh
npm install
npm run typecheck
npm test
npm run test:loader
# or all three
npm run check
```

The Node built-in tests drive the registered tool, command, and settle handler. They use real goal files under `.scratch` and fake only the public extension/model boundaries. SDK integration tests additionally run real Pi sessions with an in-memory faux provider, exercising interactive goal-tool execution, settlement review, continuation, disarm, and a subagent-like default print/no-UI binding without network or credentials. The loader smoke check loads the actual TypeScript entry point through Pi's public `discoverAndLoadExtensions` with an isolated `.scratch` agent directory and verifies that registration is deferred to interactive `session_start`.
