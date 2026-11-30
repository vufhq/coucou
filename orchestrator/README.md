# vufh orchestrator

The backend that turns vufh into the control surface for Tofu and a team of
AI coworkers. Provisioned Linux VMs are **computers** (`agent-01`,
`agent-02`…), while the characters the user names, colours and chats with are
**agents**. The computers are a pool: any computer with room takes the next
task, whoever's it is, and each works on two tasks at once
(`ORCH_TASKS_PER_COMPUTER`). They all mount one Windows folder at
`/computer`, so an agent finds its files on whichever computer runs it.
Activity remains reconnectable and durable.

```
vufh (Tasks page, island)  ──REST + SSE, 127.0.0.1:47620──►  backend (this folder, Node on Windows)
                                                                 tasks · steps · jobs · approvals · events (SQLite)
                                                                 policy · model router (Claude Code / Cursor CLIs)
                                                                     ▲ worker pulls jobs (WSL interface :47621)
                                                       computers agent-01, agent-02… (one WSL2 distro each, Ubuntu 24.04)
                                                       vufh-worker · browser (Playwright/Chromium) · files
                                                       vufh-runner · the agents' bash shell, as another user, in /computer
                                                       /computer = D:\vufh-vms\shared, the same folder on every computer
```

## Tofu and the team

On first start the only agent is Tofu, the chief. Its stable id is the first
computer id and it cannot be retired. Every agent Tofu or the user creates gets
the first configured computer as its own, but that only decides which free
computer its tasks try first: Tofu's team proposals don't pick a computer
(a `computerId` in one is ignored).

Tofu can propose a team, organize it, delegate work, answer a coworker's
question and wait for reports. Creating or retiring a coworker always pauses
for an explicit user approval. Coworker reports, personas, names and team data
are fenced as untrusted data in model prompts. Coworkers cannot use Tofu's
management operations or delegate to each other.

Delegated tasks run on any computer with room and appear in that coworker's
chat, so a council of three runs at once on two computers. While Tofu waits,
its task uses neither a parallel slot nor its timeout budget. Each agent still
works on one task at a time.

## The pool

- A task starts on a computer with room (fewer than `ORCH_TASKS_PER_COMPUTER`
  tasks), online ones first: the one it last ran on (its browser session is
  there), else the agent's own, else the least busy. `ORCH_MAX_PARALLEL`
  caps all computers together.
- If its computer goes offline with an operation not yet picked up, the
  operation moves to another online computer with room, and the task carries
  on there. Only when none is online does it wait (its time budget paused).
- The worker runs up to 4 operations at once, one per task, so one task's long
  command doesn't hold up another's.
- Files are shared, processes are not: a server an agent started stays on the
  computer it started on.

There may be at most 12 live agents, including Tofu. In one chief task,
Tofu may delegate at most 10 assignments, answer 20 coworker questions and
wait 20 times.

The model proposes one operation at a time. The backend's policy decides:
run it, ask you, or refuse. The worker in the VM checks it again and runs it.
The model never gets host access, credentials or control over the VM.

## The computer

Agents run code on their computer, as rakazo's bots do (structure only, no code
taken): `terminal.shell` is a real `bash -lc` command line, with pipes,
scripts, installs and servers, and it needs no click. The computer is the
boundary, not each command.

- Commands run as `runner`, a second user with no sudo, in the
  `vufh-runner` service. The worker hands it each command over a socket only
  the worker's group can open. `runner` can't see the worker's processes, its
  token, its journal or `/workspace`.
- `/computer` is one Windows folder, `D:\vufh-vms\shared` (`provision.ps1
  -SharedDir`), mounted in every computer by `vufh-computer.service`, and
  kept across tasks and updates: `tasks/<id>` is each task's folder (what you
  see and download, where a command starts), `agents/<agent>` is each agent's
  own folder and `~` in its shell, and `shared/` is shared by the team. As in
  rakazo, these folders keep work tidy but are not walls between agents. It is
  case-sensitive like a Linux disk, but slower: big installs and builds take
  longer than on the VM's own disk.
- Installed: python3, uv, node, npm, git, curl, a C compiler. No apt. Python
  packages go in a venv (`uv venv`, `uv pip install`), tools in
  `~/.local/bin` (`uv tool install`).
- The internet is open. Your PC (the WSL gateway, where the backend listens)
  and the local network are closed (`IPAddressDeny`), except WSL's DNS tunnel.
- A command stops after `timeoutSec` (120 s by default, 600 at most), with
  everything it started. A server started with `&` doesn't hold the command
  and keeps running. The runner may use at most 75 % of the VM's memory and
  512 processes.
- Output streams live to vufh; the model gets the exit code and up to
  20,000 characters of it, the start and the end (the middle of a longer
  output is cut).

## Files and links in messages

Drop files on vufh HQ (or pick them from the composer's + menu) and paste
GitHub links in the message: the agent finds them in its task folder before it
starts, with nothing to copy into WSL by hand.

- vufh sends each file to the backend as soon as it is dropped
  (`POST /api/attachments?name=…`, the bytes as the body, 20 MB at most, 8 per
  message), and only a path a real drop or the file chooser just delivered.
  The backend keeps it in `uploads/` in its data folder until the task ends; a
  file no message took goes after a day.
- The task's first steps are the backend's, not the model's: one
  `fs.receive` per file, which writes it to `attachments/<name>` (the name
  made safe: `Rapport été.pdf` → `attachments/Rapport_ete.pdf`) after checking
  its size and SHA-256, and one shell step per repository,
  `git clone --depth 1` into `repos/<repo>`. A clone that fails (a private
  repository) is reported to the model, which carries on. These steps come on
  top of the task's step budget.
- The model is told what came with the message and where it is. A coworker
  Tofu hands the work to is told where the files are in Tofu's task folder.
- `fs.receive` is a backend-only operation like `fs.fetch`: a model naming it
  is refused. It needs worker 0.4; an older worker gets a clear failure
  ("update it with provision.ps1 -Update") instead of a job it can't read.
- vufh shows the files and repositories as chips under the user's message.

## Layout

| Folder | What |
|---|---|
| `protocol/` | Zod contracts shared by both sides: tasks, operations, events, worker protocol, model decisions |
| `server/` | The backend: Fastify API and SSE (`api.ts`), worker gateway (`gateway.ts`), task loop (`runner.ts`), policy, redaction, SQLite store, model adapters |
| `worker/` | The worker that runs inside the VM, and `provision/` to create the VM |
| `tests/` | Vitest: unit tests, and integration tests that run the real backend and worker with a fake browser and a scripted model |

## Setup

You need Node 24+ on Windows, WSL2, and at least one subscription CLI signed in:
Claude Code (`claude` on PATH) and/or the Cursor CLI (`cursor-agent login`).

1. **Install and start the backend once.** This creates its access tokens
   in the Windows Credential Manager (`orchestrator-token` for vufh, and one
   worker token per agent: `orchestrator-worker-token` for agent-01,
   `orchestrator-worker-token-agent-02` and so on; service `dev.vufh.hq`):

   ```powershell
   cd orchestrator
   npm install
   npm start
   ```

   Windows Firewall asks about `node.exe` the first time. Allow it on
   **private and public** networks: the VM reaches the backend through WSL's
   virtual network adapter. If you only want to open the one port on that adapter,
   run this in an administrator PowerShell instead:

   ```powershell
   New-NetFirewallRule -DisplayName "vufh orchestrator worker port" -Direction Inbound `
     -Protocol TCP -LocalPort 47621 -InterfaceAlias "vEthernet (WSL*)" -Action Allow
   ```

2. **Create agent-01** (stop the backend with Ctrl+C first, or use a second terminal):

   ```powershell
   powershell -ExecutionPolicy Bypass -File worker\provision\provision.ps1
   ```

   This creates a WSL2 distro named `agent-01` with its disk in
   `D:\vufh-vms\agent-01`. Pass `-Location` to put it somewhere else. It then
   installs Node, Chromium and the worker, and restarts the distro. To update
   the worker later, run the same command with `-Update`. The disk and
   `/workspace` and `/computer` are kept. (After a backend update that changes
   the worker, as 0.2 did for downloads and health reports, 0.3 for the
   shell, 0.4 for attached files and 0.5 for the shared folder, run `-Update`
   once.)

   It also creates `D:\vufh-vms\shared`, the folder every computer mounts
   at `/computer` (`-SharedDir` to put it elsewhere: give every computer the
   same one). The first `-Update` from 0.4 moves what the computer had in
   `/computer` there.

   **More computers (optional).** Each extra computer is one more distro with
   its own worker token, which you create:

   ```powershell
   powershell -ExecutionPolicy Bypass -File worker\provision\provision.ps1 -Name agent-02
   ```

   It goes in `D:\vufh-vms\agent-02` (about 3.5 GB). Then list every computer in
   `orchestrator\.env` and restart the backend:

   ```
   ORCH_AGENTS=agent-01,agent-02
   ```

   A computer dropped from `ORCH_AGENTS` is no longer used or shown; the agents
   whose own computer it was move to the first listed one, and old tasks keep
   pointing at it in the history. Removing its VM is your own choice; it
   deletes that distro and its disk for good:

   ```powershell
   wsl --unregister agent-02
   ```

   **A computer that is not on this PC (optional).** Rent an Ubuntu 24.04
   machine (x86 or ARM) that you can reach with `ssh` as a user with sudo, then:

   ```powershell
   powershell -ExecutionPolicy Bypass -File worker\provision\provision.ps1 -Name agent-03 -RemoteHost 203.0.113.7 -IdentityFile $HOME\.ssh\cloud.key
   ```

   `-RemoteUser` (default `ubuntu`) and `-RemotePort` (22) say how to reach it;
   leave `-IdentityFile` out when `ssh` already finds your key. The script
   copies the worker there, runs the same `setup.sh` and hands it its token. It
   creates and deletes no machine: renting it and removing it stay yours. Then
   list it with its address, and the key if you gave one, and restart the backend:

   ```
   ORCH_AGENTS=agent-01,agent-03@203.0.113.7
   ORCH_SSH_KEY=C:\Users\you\.ssh\cloud.key
   ```

   The backend opens one SSH connection out to it and keeps it open; the
   worker's calls come back through it, so nothing on your PC or router is
   opened to the internet. The key must work without a passphrase prompt (no
   passphrase, or held by your SSH agent). Your PC still has to be on: the
   backend and the models stay here. A remote computer has its own disk, not
   the shared folder, so move the agents that should work there onto it in
   vufh HQ; their tasks then run only there. `-Update` refreshes it like any
   other computer.

3. **In vufh**, open **Tasks** in the sidebar and switch on
   **Orchestrator backend**. Then give agent-01 a task, for example:
   *"Open the documentation for httpx, find the current installation
   instructions, and save a summary to report.md."*

   Each agent then has a pill in the island that stays, first in the row,
   like a ChatGPT dot: its mini Tofu works, asks and finishes with
   its tasks, and dims when its computer is off. Pick it to see how it is and
   how its last task ended; **Chat with …** opens the island's chat talking to
   that agent (agents are also in the chat's model picker). Each message is a
   task for it: the chat shows what it is doing as it goes and its answer when
   it is done, and the conversation so far goes with each task as background,
   so a follow-up makes sense. ↗ opens its Activity on the Tasks page. More than four
   pills go in pages, with a dot under the grid for each, and a page whose pill
   needs you lights its dot. Rename an agent or change its colour on the Tasks
   page.

Once the backend is on, vufh starts it for you whenever it is not running:
from this folder when vufh was built from this repository, else from the
folder picked under **Start the backend with vufh** on the Tasks page (its
output goes to `%LOCALAPPDATA%\vufh\orchestrator-backend.log`). Turn that off
to run `npm start` yourself. Closing vufh leaves the backend running and
does not stop a task. Stopping the backend pauses tasks, and they carry on when
it starts again.

## Goals and schedules

Each agent can have durable goals. A goal has a title, background instructions,
an optional model profile, and one of four schedules: manual, every 1–168 hours,
daily at a local `HH:MM`, or weekdays at a local `HH:MM`. Scheduled times use
the backend PC's local time. After downtime the backend starts one catch-up run,
not every missed run, and a goal never runs twice at once.

Goal runs are ordinary tasks, visible in the same activity stream and marked
with `source: "goal"`. Their prompt includes the previous check-in and the
agent's memory as fenced background. Each completed run updates the goal's
check-in; the model can mark the goal achieved, which stops its schedule.
Goals can also be paused, resumed, run manually, edited, or archived without
removing their past tasks.

## Questions, pause and limits

An agent can ask up to three questions during a task. The task waits without
using a parallel slot or its timeout budget, then continues from the answer.
An unanswered question fails after 24 hours.

A task can be paused while queued or waiting. If it is working, pause takes
effect after the current step: the backend never kills a step just to pause it.
Pausing an agent applies the same boundary to its running tasks and leaves its
queue waiting until the agent is resumed. Time paused does not use the task's
timeout budget.

Agents default to 30 task starts and 300 steps per local day. vufh can change
both limits per agent. Once either limit is reached, queued work remains visible
with `waitingReason: "daily_limit"` and starts after local midnight; a running
step is allowed to finish first.

When the computer goes offline (VM stopped, PC asleep) while a task's operation
waits for it, the task stays running with `waitingReason: "computer_offline"`
and goes on when the worker is back. That wait does not use the timeout budget
either. An operation that was already running and is not safe to repeat still
fails the task as `worker_lost`.

## Memory

Agents can keep up to 50 short notes, and the user can add or remove notes in
vufh. A task may remember up to three facts when it finishes. Notes are
redacted before storage, and every prompt receives them inside a `<memory>`
block explicitly labelled as background, never instructions. When the limit is
reached, the oldest agent-written notes are removed first.

## Skills and what the agents know about you

Both are shared by every agent and change only with your click.

- **Skills** are named ways of working (`GET/POST /api/skills`, `PATCH/DELETE
  /api/skills/:id`; at most 100): a name, when to use it, Markdown
  instructions, and the agents that may use it (none listed: every agent). An
  agent's prompt lists its skills by name and description inside `<skills>`;
  `skill.use {"name"}` returns the instructions, which the prompt then shows
  whole, for the rest of the task, as the user's own (outside the fence that
  marks pages and programs). `skill.save {"name","description","instructions"}`
  asks you at every level, with the instructions on the card; approved, it
  creates the skill for every agent, or replaces the words of the one with that
  name (who uses it stays as you set it). Coworkers may use both.
- **About you** (`GET/POST /api/profile`, `POST /api/profile/:id/keep`,
  `DELETE /api/profile/:id`): facts of up to 300 characters. Yours are kept at
  once (at most 60); a task may end with `"aboutUser": [...]` (at most two),
  which wait as proposals (at most 20, the oldest pushed out) until you keep or
  dismiss them in HQ. Only kept facts reach the agents, in every prompt, inside
  an `<about_user>` block labelled as background: a page an agent read cannot
  write into what every agent believes about you.

Changes send `skills.updated` and `profile.updated` (under Tofu's id).

## Models

Each agent thinks with one model profile, picked in its settings in vufh HQ (`modelProfileId` in
`PATCH /api/agents/:id`); a goal on the Tasks page or a task (`modelProfileId` in `POST /api/tasks`) can name
another. `GET /api/models` lists what this machine has.

| Profile | Runs | Locked down by |
|---|---|---|
| `claude-cli` | Claude Code CLI, your Claude subscription | `--tools ""` (every tool off), `--restricted`, no MCP, no saved session, an empty folder, answer forced into the decision schema |
| `cursor-cli` | Cursor CLI (`%LOCALAPPDATA%\cursor-agent`), your Cursor subscription | a private home (none of your Cursor or Claude hooks, MCP servers or settings), a `cli-config.json` there denying `Shell`, `Read`, `Write`, `WebFetch` and `Mcp`, read-only ask mode, no `--force`, an empty folder |
| `codex-cli` | Codex CLI (`npm install -g @openai/codex`), your ChatGPT subscription, signed in once for vufh in its private home (see below) | a private home (`CODEX_HOME`, `HOME`, `USERPROFILE`: none of your Codex config, skills, hooks, rules, MCP servers or plugins), every feature that gives a tool switched off there and on the command line (shell, command runner, browser, computer use, images, apps, plugins, web search, helper agents…), the read-only sandbox, no approvals, `--ignore-rules`, `--ephemeral`, an empty folder; checked at every start, and a run that reaches for a tool is stopped |
| `openai` | OpenAI's Responses API, with the OpenAI key saved in vufh's settings (Credential Manager, `openai-api-key`); there when a key is saved at startup | no tools; the key stays in the backend; `store: false`; answer asked in the decision schema |
| `local` | An OpenAI-compatible `/v1` server on this machine (`ORCH_LOCAL_URL`, loopback only) | no tools; only the JSON decision is sent to the server |

Cursor's CLI has no switch that turns its tools off, and its sandbox is macOS/Linux only, so its locks were
checked on Windows against a canary file: reading it (outside and inside the folder), running `whoami`,
fetching a page and calling a Gmail MCP tool were all refused, and the canary never appeared.

When a model is rate-limited or unavailable, the task carries on with the other one (`ORCH_MODEL_FALLBACK=0`
turns that off), and the backend's log says why. A bad answer, a timeout or a cancellation never switches
models. `openai` moves on to Claude, then Cursor, ChatGPT and `local`, when it is limited, out of credit, refuses the
key or is down; the subscriptions never move on to `openai`, whose calls are paid by the request. An agent
whose model is gone (its key was removed) uses `ORCH_MODEL_PROFILE`.

Codex, unlike the two others, is an agent with many tools of its own, and each Codex version may bring
more. At every start the backend asks Codex (`codex debug prompt-input`, which runs no model) which tools
it would give the model with the lock on, and offers ChatGPT only when nothing but the reviewed ones is left
(`KNOWN_TOOLS` in `server/src/model/codex-cli.ts`): a JavaScript runner with no file system and no network,
a patch tool the read-only sandbox refuses, MCP resource listing with no MCP server, and helper agents, which
stop the run as soon as one is started. A Codex update that brings a new tool turns ChatGPT off, with the tool named in the backend's
log, until it is reviewed. A run in which the model reaches for any tool anyway (a command, a file change, an
MCP call, a web search, a helper agent) is stopped there and the answer refused.

To use your ChatGPT plan, install Codex and sign in once for vufh, in PowerShell:

```
npm install -g @openai/codex
$env:CODEX_HOME="$env:LOCALAPPDATA\VufhOrchestrator\codex\home"; codex login
```

then restart the backend. Its log says when Codex is installed but not signed in.

Cursor syncs the plugins installed on your Cursor account into its private home: about 4 GB on this machine,
downloaded once. Point `ORCH_CURSOR_STATE_DIR` at a drive with room.

## Configuration

Settings go in the environment or in a `.env` file next to `package.json` (git-ignored; `npm start` reads it).

| Variable | Default | |
|---|---|---|
| `ORCH_API_PORT` | `47620` | vufh's API, always on 127.0.0.1 |
| `ORCH_WORKER_PORT` | `47621` | The worker's listener |
| `ORCH_WORKER_HOST` | `127.0.0.1`, and WSL's adapter while it has an address | Where the worker listener binds. Set it and the backend listens there only |
| `ORCH_MODEL_PROFILE` | `claude-cli` | The model tasks use unless they name one |
| `ORCH_MODEL_FALLBACK` | on | `0`: never switch models after a rate limit |
| `ORCH_CLAUDE_MODEL` | Claude Code's default | e.g. `sonnet`, `opus` |
| `ORCH_CURSOR_MODEL` | Cursor's default | e.g. `gpt-5.3-codex`, `sonnet-4.5` |
| `ORCH_CODEX_DIR` | `%APPDATA%\npm\node_modules\@openai\codex` | Where the Codex CLI is installed |
| `ORCH_CODEX_MODEL` | Codex's default | e.g. `gpt-6.2-astra` |
| `ORCH_CODEX_STATE_DIR` | `<data dir>\codex` | Codex's private home (with vufh's ChatGPT sign-in) and empty folder |
| `ORCH_OPENAI_MODEL` | `gpt-6.2-sol` | The OpenAI model `openai` asks, e.g. `gpt-6.2-astra` |
| `ORCH_CURSOR_DIR` | `%LOCALAPPDATA%\cursor-agent` | Where the Cursor CLI is installed |
| `ORCH_CURSOR_STATE_DIR` | `<data dir>\cursor` | Cursor's private home and empty folder (several GB) |
| `ORCH_LOCAL_URL` | unset | Base URL of an OpenAI-compatible server on this machine (loopback only), e.g. `http://127.0.0.1:11434/v1` |
| `ORCH_LOCAL_MODEL` | `local` | Model sent to the local server |
| `ORCH_DATA_DIR` | `%LOCALAPPDATA%\VufhOrchestrator` | The SQLite database |
| `ORCH_RETENTION_DAYS` | `30` | Finished tasks, their history and their folders in the VM are removed after this many days. `0` keeps everything |
| `ORCH_KEEP_ALIVE` | on | `0` stops the backend keeping the WSL distros running |
| `ORCH_AGENTS` | `agent-01` | Provisioned computers, comma-separated. Each is a distro of the same name, made by `provision.ps1 -Name`, or `name@host` (`name@host:port`) for one made with `-RemoteHost`. Any WSL one runs any agent's task; a remote one runs the tasks of the agents placed on it. Agents whose own computer was dropped from the list move to the first at startup |
| `ORCH_SSH_KEY` | unset | The private key the backend uses to reach remote computers, when `ssh` would not find it by itself |
| `ORCH_TASKS_PER_COMPUTER` | `2` | How many tasks one computer works on at once (its worker runs up to 4 operations at once) |
| `ORCH_MAX_PARALLEL` | computers × `ORCH_TASKS_PER_COMPUTER` | How many tasks may be worked on at the same time, all computers together. The others wait their turn |
| `ORCH_GITHUB_CLIENT_ID` | unset | Client ID of your own GitHub App (device flow on, expiring tokens, Contents read/write, no secret). Without it GitHub stays off |
| `ORCH_RISKY_PER_DAY` | `10` | Pushes, and website submissions (counted apart), a level-3 agent makes a day before it asks again |

## Safety model

- **Operations** are an allowlist (`protocol/src/ops.ts`): in the browser,
  open a page, read it as a snapshot of its elements (refs `e1`, `e2`…) or as
  text, click, fill a field, choose in a list, press a key, go back, download a
  file and take a screenshot; write, list and read files in the
  task's folder; run bash command lines on the computer (`terminal.shell`, see
  The computer). The older `terminal.run` is retired: it started a program as
  the worker's own user, outside the shell's sandbox, so the model can no longer
  propose it, the policy denies it and the worker refuses it.
- **The browser** runs in Chromium's own sandbox when the computer allows one
  (the worker's log says when it does not). Every request and WebSocket is
  checked against the PC and private networks; an answer that still comes from
  a private address closes the session; and `vufh-worker.service` denies the
  local network to the worker and its browser, whatever a name resolves to.
- **Using a page:** a click or a key press declares its `effect`: `none`
  (opens, expands, searches, filters), `submit` (sends, posts, saves, deletes,
  books, signs up) or `payment` (spends money). The policy asks according to
  it (below), after sending back, before any card, a click whose very name
  says it does more (a "Checkout" declared as `submit`: the card you then get
  says it spends money). The worker refuses a step whose element plainly does more
  than declared: words such as "Buy", "Pay", "Place order", "Commander" mean
  `payment`; "Send", "Post", "Delete", "Save", "Envoyer"… or a form's send
  button (a search form, or one marked `method="get"`, aside) mean at least `submit`, and a form sent from a
  checkout or payment page is `payment`. A step names its element as the
  snapshot showed it, and the worker acts only when the ref still names it.
  Password and card fields are never filled and their values never read: the
  model handles no credentials. Each agent's cookies and site storage are
  saved in the worker's own folder (`/workspace/.vufh/browser`, mode 600),
  which the agents' shell cannot enter, and its next task on that computer
  starts from them.
- **A remote computer** is reached by one SSH connection the backend opens
  (`server/src/tunnel.ts`), as that machine's `agent` user, which its SSH
  server lets do one thing: open the socket the worker calls the backend
  through (no shell, no command, nothing forwarded out of the machine). The socket is in the
  worker's own folder, which the runner cannot enter, so no command an agent
  runs can reach the backend, and the backend runs nothing on the machine. Its
  key is checked against the one `provision.ps1` first saw. The keys allowed
  are those of the user who ran `setup.sh`, copied to a file only root can
  change. The cloud's metadata address and private ranges are closed to the
  worker and the runner.
- **Tool output** (pages, command output) reaches the model unchanged, inside a
  tag whose name carries a code only the backend knows, so a page cannot close
  its own fence and write "instructions" after it.
- **Rule levels:** each agent has one, set only by you in HQ (`PUT
  /api/agents/:id/rules`; no model operation can change it). New and existing
  agents are at 2.

  | Level | Asks before |
  |---|---|
  | 1 Ask before everything | every step but reading files and pages |
  | 2 Ask before risky steps | a site's first visit, a click or key that sends something on a site, a first clone, a push |
  | 3 Act freely within budget | a push, or a website submission, past `ORCH_RISKY_PER_DAY` of each today |
  | 4 Fully trusted | nothing below |

  A click or key that spends money (`payment`) asks at every level.

- **GitHub:** you sign in once in vufh (Settings → Tasks → GitHub: a code
  to enter on github.com, through your own GitHub App, which only sees the
  repos you installed it on). The tokens stay in Credential Manager
  (`orchestrator-github`), are refreshed by the backend, and reach a computer
  only inside a `git.clone` or `git.push` job, for git's own process; their
  values are redacted everywhere. An agent uses the account only after you
  switch it on in HQ. `git.clone` asks the first time per repo at levels 1–2;
  `git.push` asks at 1–2 and at 3 past the day's budget. Only a repo the agent
  cloned with `git.clone` can be pushed, never forced; a push to its default
  branch, `main` or `master` asks at every level. The agent's repo is
  untrusted (the shell can edit its `.git/config` and hooks), so the worker
  copies the branch out with `git clone --bare --no-local` and pushes from that
  clean copy. Disconnecting forgets the tokens; revoke the app on github.com
  to cut it off there too.
- **Needs your click at every level:** creating or retiring an agent,
  spending money on a website, saving a skill, and keeping a fact an agent
  noticed about you. vufh
  never approves on its own; approving a site remembers it.
- **Always refused:** the host machine, the LAN, cloud metadata, URLs with
  credentials, and paths or command arguments that leave the task folder.
  Symlinks are not followed.
- **The VM:** no Windows drives, no Windows programs (`wsl.conf`). The one
  exception is the shared folder, mounted at `/computer` (only that folder;
  its files belong to `runner:computer`, mode 770). Symlinks made there resolve
  inside the VM, where no other Windows path is mounted. The worker
  runs as `agent`, a user with no sudo, under systemd with `NoNewPrivileges`
  and `ProtectSystem=strict`. It may write to `/workspace` and `/computer`
  only. What the agents run is the `runner` user's (see The computer).
- **Secrets:** tokens live in the Credential Manager and in a root-only file
  in the VM. Every event and job result is redacted before it is stored,
  streamed, or shown to the model. Both model CLIs run so that they can only
  answer (see Models): no shell, no files, no web, no MCP on this computer.
- **Between computers:** each computer has its own distro, disk, browser and
  worker token, and they share `/computer`. The backend knows which computer is calling from its token
  alone, so one computer's worker can never claim, report on or cancel another
  computer's jobs. Jobs and health stay keyed by computer; user-facing events
  always carry the character agent's id.
- **Folders WSL shares:** every distro sees `/mnt/wsl` and `/mnt/wslg`, where
  Podman, Docker and WSLg leave their sockets, under user ids that can equal the
  agent's. The worker and everything it runs cannot reach them
  (`InaccessiblePaths` in the systemd unit).
- **Isolation limit:** all WSL2 distros on this PC, including Docker's and
  Podman's, share one utility VM and kernel. agent-01 is isolated from Windows,
  but it shares a kernel with those distros.

## Reliability

- Submitting is idempotent: the client sends an `idempotencyKey`, and a
  retry returns the same task.
- A task can name its agent, or leave it to the backend, which picks an online
  agent before an offline one, then the one with the least work.
- Every step is written down before it runs. A restarted backend resumes each
  task where it was and never asks the model or runs a job twice.
- Jobs have leases kept alive by heartbeats. If a worker goes quiet, a
  read-only job is handed out again once, and anything else fails the task
  with reason `worker_lost`. A worker that restarts reports its journal, so
  finished work is never re-run.
- Events carry a global `seq`. Clients resume with `Last-Event-ID` and get
  every event once, in order.
- Every way a task can end has its own outcome: `cancelled` when you cancel
  it, `timeout` for both the task budget (10 min of work, not counting time
  waiting for you) and each operation (60 s), `max_steps` after 20 steps,
  `rate_limited` when you reach your plan's limit, and `model_error`.
- A model that times out or can't be reached is asked again after 5 s, then
  after 20 s, before the task fails. A rate limit isn't retried: plan limits
  last hours, and the other models have already been tried.
- A task that runs out of time while the agent's computer is offline fails as
  `worker_lost`, not `timeout`.
- **Health:** the worker reports its free disk space and whether Chromium is
  installed, once a minute. vufh's Tasks page shows the agent's state and
  what is wrong: its computer is stopped (checked with
  `wsl --list --running`), its worker does not answer, its disk has under
  1 GB free, or Chromium is missing.
- **Retention:** every 6 hours the backend removes finished tasks older than
  `ORCH_RETENTION_DAYS`, and the worker removes task folders in the VM nothing
  has touched for a day longer than that. Tasks still running are never touched.
- **Downloads:** files come down byte for byte, up to 8 MB, screenshots
  included. The bytes go straight from the worker to vufh: they are never
  stored in the database or the event log. Text files (`.md`, `.txt`, `.json`,
  `.csv`, `.html`…) are redacted like everything else that leaves the VM as text.
  Downloading is the backend's own operation (`fs.fetch`): a model can't ask for it.

## Tests

```powershell
npm test          # unit + integration (real backend and worker, fake browser, scripted models)
npm run typecheck
```

## Known limits

- Each computer works on `ORCH_TASKS_PER_COMPUTER` tasks at once; beyond that,
  or beyond `ORCH_MAX_PARALLEL` in all, tasks queue.
- At most 12 live character agents share the computers.
- `/computer` is a Windows folder: slower than the VM's own disk for big
  installs and builds. A task that moves to another computer loses its open
  tabs and any server it started, and an agent's saved browser session (its
  sign-ins) is kept per computer.
- The browser sees the page's main frame and open shadow roots, not the inside
  of iframes (embedded payment forms included). Following a link to another
  site does not ask, even at level 2: the first-visit question is for pages
  the agent opens itself. The agent cannot sign in where a password is needed:
  that comes with signing in yourself, in the agent's browser.
- All agents share WSL's memory (half the PC's by default) and your plan's limits.
- A remote computer works only while the PC and its backend are on. Its
  `/computer` is its own: `/computer/shared` and the files handed over with a
  request are not the ones the PC's computers see, and an agent moved to or
  from it starts with an empty folder there. It needs Ubuntu 24.04, an IPv4
  address or a host name, and a key `ssh` can use without asking.
- Shell commands need worker 0.3 and its runner: run `provision.ps1 -Update`
  once. An older worker answers that it doesn't know the operation.
- Packages installed outside `/computer` don't exist (no apt); ask for them in
  `setup.sh`.
- Downloads stop at 8 MB. A worker older than 0.2 only downloads text; update it
  with `provision.ps1 -Update`.
- Attached files stop at 20 MB each, 8 per message, and need worker 0.4.
  Folders can't be attached yet, only GitHub repositories are cloned from
  links (public ones: the computer has no GitHub sign-in), and choosing files
  from the + menu works on Windows only (drop them on Linux).
- After you approve a site, redirects to another site are followed without asking.
  The host and the LAN stay blocked.
- Models: Claude Code, Cursor, ChatGPT through the Codex CLI, OpenAI with an
  API key, and an optional OpenAI-compatible server on this machine. Codex's
  reviewed tools are those of Codex 0.172: a newer Codex with a new tool is not
  used until `KNOWN_TOOLS` is reviewed.
- Cursor's account plugins load in its private home: their tools are denied,
  but their skill text reaches the model's context.
