# supervisor

A Pi extension for interactive sessions that reviews work against a persisted goal and either disarms the goal or requests another turn.

## Install

Requires Node.js 22.19+ and Pi 1.11.0+.

```sh
pi install ./
```

## Configure

Set the reviewer model in your Pi settings:

```json
{
  "supervisor": "provider/model-id"
}
```

Replace the placeholder with your registered provider and model ID. The first `/` separates the provider from the model ID. Pi must already be authenticated to use that model.

## Use

Ask Pi to arm a goal with the `goal` tool, providing:

- `goal`: the desired outcome.
- `constraints`: any restrictions; may be empty.
- `definitionOfDone`: observable completion conditions.

When a turn finishes, supervisor reviews the goal and either disarms it or sends instructions for more work.

```text
/supervisor         Show whether a goal is armed.
/supervisor off     Delete the goal and disarm.
/supervisor clear   Same as off.
```
