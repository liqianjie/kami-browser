# KamiBrowser MCP server

`kami/mcp/server.mjs` is a stdio [Model Context Protocol](https://modelcontextprotocol.io) server. It lets an agent client operate websites in a KamiBrowser Space through typed tools. It connects to the running browser through the local `kami-agent/1` broker (the same private Unix socket as `npm run agent`), so it needs no remote debugging port and no extra dependencies.

## Tools

| Tool | Purpose |
| --- | --- |
| `environments_list` | Environments (accounts): name, open state, identity template, fingerprint summary (timezone, languages, hardware, screen) and proxy |
| `environment_templates`, `environment_create`, `environment_open` | Identity templates; create an environment (template and an optional proxy without credentials); open one |
| `task_start`, `task_list`, `task_status`, `task_finish`, `task_stop` | Task lifecycle. A session can run several tasks, one per account; `task_start` takes an optional `environment` (opens it if closed) and reuses unoccupied background Spaces by default (`reuse: false` to force a new Space) |
| `task_handoff`, `task_wait_for_user` | Give control to the user and wait until they hand it back |
| `page_snapshot` | URL, title, interactive elements with refs (`e1`, `e2`, …) and page text |
| `page_click`, `page_type`, `page_press_key`, `page_scroll` | Real mouse and keyboard input by ref, paced like a person (see below) |
| `page_navigate`, `page_wait`, `page_read_text`, `page_screenshot` | Navigation, waiting for a condition, reading and PNG capture |
| `otp_totp_list`, `otp_totp_code`, `otp_email_fetch`, `otp_sms_fetch` | 2FA / OTP retrieval (encrypted TOTP, Email OTP, SMS OTP) and optional page autofill (`fill: true`). Secrets stay encrypted natively via `os_crypt_async` and are never returned |

The server deliberately has no tool for arbitrary page or local JavaScript, raw CDP, cookies or local files. URLs must be http or https. Model-supplied text is embedded into page scripts as JSON data, never as code.

Task and page tools take an optional `spaceId` (from `task_start` or `task_list`) and otherwise act on the selected task: the one started or addressed last.

Snapshot refs are bound to the document that produced them (`documentEpoch`). After navigation, or when the element at a ref no longer has the same role and name, actions fail with `STALE_REF`; take a new snapshot. While the user has control, actions fail with `USER_IN_CONTROL` until `task_wait_for_user` returns.

## Human-like input

By default `page_click`, `page_type`, `page_press_key` and `page_scroll` pace their events like a person ([humanize.mjs](humanize.mjs)). Every event is still a real `Input.dispatchMouseEvent` / `Input.dispatchKeyEvent`, so pages see `isTrusted` events:

- **Click:** the pointer moves from where it last was along a curved path with small jitter and an occasional overshoot. It aims briefly, then presses and holds for 55–120 ms at a random point in the middle of the element, not its exact centre. Elements outside the viewport are brought in with mouse-wheel ticks, not `scrollIntoView`. Right before pressing, the element is hit-tested under the cursor; if layout moved, the pointer re-aims.
- **Type:** click into the field, select its text with ⌘A / Ctrl+A, then one keyDown/keyUp per character with uneven spacing. Shift is held for capitals and shifted symbols. Characters outside a US keyboard (CJK, accents, emoji) and newlines go through `insertText`, as an IME commit would. Text longer than 300 characters is entered at once, like a paste.
- **Scroll:** wheel ticks that ramp up and slow down, instead of `scrollBy`.

Mouse moves and wheel ticks are paced by the server's clock rather than by acks. Chromium acks a move on the next rendered frame, which is about one second in an occluded window. The server waits for all of them before pressing a button.

`KAMI_HUMANIZE=default|careful|off` selects the pace (`careful` is slower; `off` restores direct centre clicks and `insertText`). `KAMI_HUMANIZE_SEED=<integer>` replays the same random choices, for tests.

Element reads (snapshot, locate, hit test) still run as `Runtime.evaluate` in the page's main world. Moving them to an isolated world needs a host change in `kami_agent_host.cc`.

## Environments (multiple accounts)

Each KamiBrowser environment is a separate Chromium profile: its own cookies and sign-ins, its own fingerprint (timezone, languages, hardware, screen, Canvas/WebGL/audio noise, optional fonts) and its own proxy. Use one environment per account. Each open environment runs its own broker (`<user data>/<profile>/KamiAgentEndpoint.json`).

`environments_list` asks the browser (`binding.listProfiles`) for every environment and its summary, and falls back to `Local State` when no environment is open. `task_start` with `environment` connects to that environment's broker, opening the environment first when it is closed. Only ids the browser lists are accepted, so a model cannot point the server at another path. Tasks in one environment share its sign-ins with each other and with the user's own tabs. Proxy credentials are never returned and cannot be set through MCP; the user sets them in KamiBrowser (菜单 → 环境 → 环境管理) or with `npm run env`.

## Use it from an agent client

Open KamiBrowser first. Then register the server with the absolute path of this checkout:

```bash
claude mcp add kamibrowser -- node /absolute/path/to/kamibrowser/kami/mcp/server.mjs
```

```bash
codex mcp add kamibrowser -- node /absolute/path/to/kamibrowser/kami/mcp/server.mjs
```

Other clients use the same command in their MCP configuration (`"command": "node", "args": ["/absolute/path/to/kamibrowser/kami/mcp/server.mjs"]`). `KAMI_AGENT_ENDPOINT` selects a non-default broker endpoint file.

## Tests

- `npm test` runs the protocol tests in `kami/mcp/tests/mcp.test.mjs` against a broker double, and the humanize unit tests in `kami/mcp/tests/humanize.test.mjs`.
- `node kami/mcp/tests/real-environments.mjs` creates two accounts in an isolated background QA instance and drives both at once with `spaceId`.
- `npm run mcp:e2e` runs the full flow against the running KamiBrowser development app with a local fixture page. It refuses to run unless the verified native build belongs to this checkout.
