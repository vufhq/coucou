# Changelog

## Unreleased — vufh HQ

vufh HQ: a team of AI agents on their own computers, run from Windows.

- **ChatGPT and OpenAI** — an agent can think with OpenAI's models, like it
  does with Claude, chosen under Model in its settings in HQ (Claude and
  Cursor too: each agent's model can now be picked there). **ChatGPT** runs
  on your ChatGPT plan through the Codex CLI, with no key: install it
  (`npm install -g @openai/codex`), sign it in once for vufh
  (`$env:CODEX_HOME="$env:LOCALAPPDATA\VufhOrchestrator\codex\home"; codex login`)
  and restart the backend. Codex comes with tools of its own (a shell, a
  browser, control of the computer, apps, web search, helper agents): every
  one is switched off, in a private home where none of your own Codex setup
  loads, and at every start the backend checks that nothing but the reviewed
  ones is left; a Codex update that brings a new tool turns ChatGPT off until
  it is reviewed, and a run in which the model reaches for a tool is stopped.
  **OpenAI API** uses the OpenAI key saved in vufh's settings (the one the
  island's chat uses), paid by the request; it asks `gpt-6.2-sol`
  (`ORCH_OPENAI_MODEL` picks another), and OpenAI is asked not to store the
  answers. Either way the model only gives the next step and never sees a key
  or a sign-in, and every step goes through your rules and approvals. When one
  is limited, out of credit or down, the task carries on with Claude, and the
  backend's log says why; nothing ever moves on to the OpenAI API
- **Fixed** — a task could fail within seconds as "the model kept answering in
  a form the backend cannot use" when a model's CLI printed a notice (a usage
  limit, an overloaded service) instead of an answer, without flagging it as
  an error: the three retries for a badly formed answer went by at once. Such
  a notice now counts as a limit: the next model is tried, or the task fails
  with the notice's own words. When an answer is refused, the model is told
  which field is wrong (a note or a summary too long…), every refused answer
  goes to the backend's log, and a task that still fails says which model
  gave the last answer and why it was refused
- **Skills** — HQ's sidebar has a Skills page: ways of working, each with a
  name, when to use it and how, for every agent or the ones you pick. An agent
  sees its skills by name in every task and reads the one that fits before it
  starts. When you show an agent how you like something done, it can offer to
  save it as a skill; saving one always asks you first, with the steps on the
  card
- **About you** — what every agent knows about you, on its own page in HQ.
  What you add there reaches every agent in every task. An agent can notice
  something about you (a preference, a goal, a person) as it finishes a task;
  it waits on the page, with a dot in the sidebar, until you keep or dismiss
  it, and no agent reads it before you keep it. No computer update needed
- **Agents use websites, not only read them** — besides opening a page,
  reading it and taking a screenshot, an agent now sees what one can use on a
  page (links, buttons, fields, lists), clicks, fills in fields, picks from a
  list, presses keys, goes back and downloads files into the task folder. Each
  click or key says what it does: one that sends something (a message, a post,
  a form, a booking) asks you first at level 2, and at level 3 past
  `ORCH_RISKY_PER_DAY` a day; one that spends money asks at every level. The
  computer checks the element itself and refuses a "Buy" or "Send" passed off
  as a plain click. Agents never type into a password or card field. Each
  agent keeps its cookies between its tasks on a computer, in a folder its
  shell cannot read. The island shows these steps as "Browses". Worker 0.7.0:
  run `provision.ps1 -Update` once per computer; until then those steps fail
  with "this computer's worker is too old"
- **A name, an icon, a face and sounds of its own** — the app is vufh, its
  window vufh HQ, and Tofu is who you see: a pebble in liquid chrome, or in
  one flat colour (Settings → General → Character). He is in the island, the
  launch hello, the file drop, the wardrobe and on the desktop, and your head
  of staff is called Tofu. The 29 sounds are new, synthesised by
  `windows/scripts/gen-sounds.mjs`. The wake phrase is « OK Tofu ». Your keys,
  settings, models and tasks follow from an earlier install: the folders in
  `%APPDATA%` and `%LOCALAPPDATA%` move on first launch, and the keys are read
  from where they were. Run `provision.ps1 -Update` once per computer: the
  worker's services and folders there take the new name too. The gateway
  variable is now `VUFH_ANTHROPIC_BASE_URL`
- **vufh HQ is the front door** — it opens after Tofu's greeting, from the
  tray and when you launch vufh again (Flow → Settings → App → Open vufh HQ
  when you open vufh). `Ctrl+Alt+T` and a finished task's **Open in HQ** open
  it on the agent's thread
- **The island follows your agents** — their pills come first; up to four chat
  or service pills follow. The approval card, the steps and the summaries are
  the agents'
- **Removed** — watching your own Claude Code, Codex, Gemini CLI… sessions
  (the hook relay and its installers, live diffs, Claude Code's questions,
  "Open terminal", the main pill); the Claude and Codex plan gauges; the weekly
  recap; the phone link
- **Fixed** — a message longer than 8,000 characters was refused ("Couldn't
  send it: prompt Too big"); one may now run to 32,000
- **Fixed** — vufh HQ opened while the backend was still starting said "The
  backend stopped answering." and stayed that way until it was reopened. It
  now asks again every few seconds until the backend answers
- **Fixed** — vufh started with Windows, before WSL: the computers on this PC
  stayed offline until the backend was restarted. The backend now listens for
  them on WSL's network as soon as it exists, and follows it when WSL restarts
  with a new address
- **Fixed** — a command, page or file whose text ran past 20,000 characters
  failed its task as "the computer stopped responding" and left the worker
  stuck on it; results are now cut in the middle, by the worker and, for a
  computer not updated yet, by the backend
- **Fixed** — a command an agent was running when its computer went out of
  reach (the network dropped, the PC slept, the backend restarted) failed the
  whole task after 15 seconds as "the agent's computer stopped responding",
  though the command was still running there. The task now waits for its
  computer and carries on when it is heard from again, and the time the PC
  was asleep no longer counts against the task's time
- **Computers that are not on your PC** — `provision.ps1 -Name agent-03
  -RemoteHost <address>` installs the worker on a rented Ubuntu 24.04 machine
  (x86 or ARM) over SSH; list it as `agent-03@<address>` in `ORCH_AGENTS`. The
  backend opens one SSH connection out to it, so nothing on your PC is opened
  to the internet. It has its own disk, and runs the tasks of the agents you
  place on it
- **Where a computer is** — in vufh HQ, an agent's computer says **On this PC** or
  **Cloud** with its address, and a cloud computer that stops answering says
  its connection is down. `provision.ps1 -Update` also updates a remote
  computer set up before the rename
- **Safer computers** (update each with `provision.ps1 -Name <agent> -Update`) —
  `terminal.run` is retired: it ran programs as the worker's own user, outside
  the shell's sandbox. A page or a program can no longer close the fence around
  its text in the model's prompt. Chromium runs in its own sandbox when the
  computer allows one, WebSockets follow the same rule as requests, an answer
  from a private address closes the browser session, and the worker's service
  is kept off the local network
- The translations are now vufh's own (`windows/src/i18n`), without the 600
  strings nothing used any more
