# LLM shell-command review

River Pilot can ask the acting thread's current model to inspect each shell
command **before its normal approval or execution**. This is an opt-in check,
not a new permission. A model can never grant itself or the agent the ability
to run a command, change the command, or bypass a hard refusal.

Turn it on with **Settings → Hosts → Permissions → Review shell commands with
the current thread model**. The setting belongs to the host where the thread
runs, not to a model or reviewer preference. An existing installation remains
unchanged until this setting is explicitly enabled.

## What is reviewed

Every ordinary `bash` invocation is checked, including shell commands issued by
Code Mode's nested tools. Existing path checks, credential-path hard refusals,
unavailable-tool checks, shell policy, and human approval remain in force. The
usual approval path still runs after a model allows a command.

The review is one independent inference request with no tools, no web search,
no previous-response linkage, and no transcript history. Its input contains
the exact tool name and serialized arguments, working directory, and effective
safety class. Those command details are sent to the acting thread's configured
model provider; enabling review may therefore disclose commands, paths, and
any sensitive text embedded in arguments to that provider. Do not put secrets
in commands or arguments.

The request uses the thread's current model, provider route, and selected
context-window tier, including a tier's model alias. It never uses the code
reviewer's model setting or silently falls back to another model or provider.
Automatic provider overflow is disabled.

## When a command can run

- **`allow`**: execution is *not* automatically permitted. The existing human
  shell policy and any other authority checks still decide.
- **`ask` or an invalid model response**: no execution occurs without a fresh
  human approval. A stored or standing command grant and a delegate acting for
  the user cannot satisfy this escalation, and it cannot be saved as a new
  standing grant.
- **Unavailable model, provider error, incomplete or oversized response, or
  timeout**: the review fails closed and waits for a fresh human approval. Like
  an ordinary model `ask`, this is neither a denial nor permission to execute.
- **User cancellation or stopping the thread**: the pending review and its
  visible progress end. Cancellation never becomes model denial or permission.

Model judgment is fallible. Read the command and reason yourself before
allowing it, especially for writes, deletions, credentials, privileges,
networks, and mutable external systems.

## Host configuration

The setting lives in `shell-review.toml` beside `config.toml`, separately from
the strict legacy configuration file so older versions still read the latter:

```toml
enabled = true
timeoutSeconds = 20
```

The default is `enabled = false`. `timeoutSeconds` is from 1 through 300 and
defaults to 20 seconds. It bounds the entire model call, including its stream.
Partially patched settings preserve unrelated fields. Invalid settings do not
enable review. The host watches this file like the other side files.

The serialized review input is capped at 32 KiB, the completed text answer at
16 KiB, and an accepted reason at 256 characters. A verdict must be exactly one
JSON object with only `decision` (`allow` or `ask`) and a nonempty, single-line
`reason`; malformed or additional content cannot allow a command. Review
progress appears in the thread without inserting reviewer output into the
acting model's history. Provider failures are reported through River Pilot's
usual error-reporting path, not presented as model decisions.
