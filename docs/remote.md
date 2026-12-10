# Remote work

How Gentle Shell Desktop runs agents in a `gentle-shell-server` that outlives the app: on this computer for its local tabs, and on another machine (a build box, a cloud VM, a Linux PC with no one at it), or in another computer's open app. This page is the overview, with diagrams. The exact messages, files and edge cases are in [`integrations.md`](integrations.md#remote-access-featuresremote); how to try it without touching your real app is in [`development.md`](development.md#isolated-testing).

## Quick start: your phone in five minutes

Your phone talks to one machine, the **host**, which reaches every other machine for you. Pick an always-on one (a Linux mini PC, a home server, a Mac that stays awake); this computer works too.

1. **Tailscale everywhere.** Install [Tailscale](https://tailscale.com/download) on the host, on each machine with agents and on the phone, all signed in to your account. In the admin console, turn on MagicDNS and HTTPS certificates.
2. **The server on the host** (Gentle Shell installed and signed in there):
   ```sh
   curl -fsSL https://raw.githubusercontent.com/Gentleman-Programming/gentle-shell-gpui/main/packaging/server/install.sh | sh
   gentle-shell-server install --tailnet --web   # starts with the machine, reachable on the tailnet, phone access on
   ```
   On Linux, keep it running while you're logged out: `sudo loginctl enable-linger $USER`.
3. **Every other machine reachable**: in Gentle Shell Desktop, Configuration → Remote access → **Reachable from the tailnet**, or `gentle-shell-server install --tailnet` on a machine without the app.
4. **Make it the host**: Configuration → Remote access → Machines → **Add a machine** (`tailscale://<host>`), then **Make host** on its row, and switch **Phone access** on.
5. **Put it on HTTPS**: run, on the host, the command the page shows: `tailscale serve --bg http://127.0.0.1:47472/<secret>`. If Tailscale answers *Access denied*, run `sudo tailscale set --operator=$USER` once and try again.
6. **On the phone**: open `https://<host>.<tailnet>.ts.net`, add it to the home screen, and in ⚙︎ Settings → Notifications switch **Notify this phone** on and **Send a test**.

<table>
  <tr>
    <td align="center"><img src="images/phone-inbox.jpg" width="190" alt="Inbox by state across machines"><br><sub>Inbox: what needs you first</sub></td>
    <td align="center"><img src="images/phone-conversation.jpg" width="190" alt="A conversation with a diagram, the plan and the composer bar"><br><sub>A session, live</sub></td>
    <td align="center"><img src="images/phone-machines.jpg" width="190" alt="Machines and a new session in a folder"><br><sub>New session anywhere</sub></td>
    <td align="center"><img src="images/phone-stats.jpg" width="190" alt="Subscription usage per machine"><br><sub>What's left of your plans</sub></td>
  </tr>
</table>

### Let an agent set it up

Paste this into Gentle Shell (or any coding agent with a shell) on the computer you use every day. It sets everything up as described above, asks before anything that needs `sudo`, and never prints the secret path.

```text
Set up Gentle Shell's remote and phone access for me, following
https://github.com/Gentleman-Programming/gentle-shell-gpui/blob/main/docs/remote.md
(read "Quick start", "Make host", "Phone access" and "Setting up a server" first).

1. Ask me which machine should be the host (always on) and how you reach it
   (ssh user@host, or Tailscale SSH). Check that Tailscale is installed and signed
   in to my account on the host, on this computer and on my phone
   (`tailscale status`), with MagicDNS and HTTPS certificates on. Confirm the
   host's SSH key fingerprint with me the first time you connect.
2. On the host: check `gentle-shell --version` (installed and signed in; if not,
   stop and tell me). Install the server with packaging/server/install.sh, or, if
   that build lacks phone access (`gentle-shell-server --help` has no --web),
   build it from source: `cargo build --release --locked -p gentle-shell-server`
   and put the binary in ~/.local/bin. Then run
   `gentle-shell-server install --tailnet --web` and check the service is active.
   On Linux, if `loginctl show-user $USER -p Linger` says no, ask me to run
   `sudo loginctl enable-linger $USER`.
3. On every other machine with agents, this computer included, make the server
   reachable on the tailnet (`gentle-shell-server install --tailnet`, or
   Configuration → Remote access → Reachable from the tailnet in the app).
4. Make the host the host with the other machines in its list: ask me to click
   Make host in Configuration → Remote access → Machines, or do it over
   `gentle-shell-server stdio` on the host with the relay's `make_host` and
   `web` messages (docs/integrations.md, "Remote access"). Phone access must
   say it serves.
5. On the host run `tailscale serve --bg http://127.0.0.1:47472/<prefix>`, the
   prefix read from the server's state folder (`web-prefix`; on Linux
   ~/.local/state/gentle-shell-server, on macOS ~/Library/Application
   Support/gentle-shell-server). Never print the prefix. If it says
   "Access denied", ask me to run `sudo tailscale set --operator=$USER`.
6. Check from this computer that https://<host>.<tailnet>.ts.net/ answers 200,
   then tell me to open it on my phone, add it to the home screen and turn on
   Settings → Notifications → Notify this phone → Send a test.

Rules: never run sudo yourself (give me the exact command); don't change my
Tailscale access rules without asking; report each step's result briefly.
```

## This computer's agents

One server per account owns the agents, and the app is only a client: a local agent tab asks this computer's server to start its agent (`open`) and follows it (`attach`). The server finds `gentle-shell` itself and adds only what the tab gives it: variables from a fixed list (`relay::LAUNCH_ENV`: the Agent UI mode, where design pages open, the canvas, the app's instance record; never others such as `NODE_OPTIONS`), and the app's instructions, Pi extensions and toolchain folders, which only a client on this machine may send. Quitting or closing the window doesn't stop it; the next app start reattaches each saved tab to the same session. Closing a tab ends its agent: the server keeps it running hidden for 5 minutes first, so ⇧⌘T brings it back as it was. This machine's sessions list under Workspaces, each once: as its tab, or, with no tab (left running in background), detached under the workspace whose folder holds its own; Machines lists only the other machines and isn't shown when there are none.

```mermaid
sequenceDiagram
  participant Tab as Local tab
  participant App as App (machines.rs)
  participant Bridge as gentle-shell-server stdio<br/>(beside the app)
  participant Server as gentle-shell-server run
  participant Agent as gentle-shell --mode rpc
  App->>Bridge: spawn, hello (older server? stop_server, start ours)
  Bridge->>Server: local socket (starts it when none runs)
  Tab->>App: start: variables, the app's options, resume file
  App->>Server: open {cwd, launch, resume}
  Server->>Agent: spawn
  Server-->>App: opened {session}
  Tab->>Server: attach → snapshot, events
  Note over Tab,Server: Restart on a stopped tab whose session is still listed and not failed: attach again (fresh snapshot)
  Note over Tab,Server: /reload, a folder change, Restart of a failed session: restart {session, launch, resume}
  Note over Tab,Server: Tab closed: close {session, undo: 300}, hidden, it stops in 5 min unless ⇧⌘T attaches again
  Note over App,Agent: App quits: detach, the agent keeps running
```

- **Files, Git, Terminal and Browser** stay: the folder is on this computer. Only other machines' tabs are conversation-only.
- **Agent UI** events go through the server tagged per attachment (`reply`), like the Desktop channel: only the client that sent one gets its outcome.
- **Closing a tab** (×, ⌘W, the tab menu's Close) ends its agent without asking, even mid-turn: the server keeps it running, hidden from every list, for 5 minutes (`close` with `undo`), and ⇧⌘T reopens the tab on the same session, its conversation and work as they were. After that, ⇧⌘T resumes the conversation in a new agent, as for any ended session. A server whose `hello` doesn't say `"closeUndo": true` (one from before this) would stop the agent at once, so it gets no `close`: closing the tab only detaches, and the session lists detached.
- **Leave running in background** (the tab's menu) detaches instead: the agent goes on and lists as a detached session under the workspace whose folder holds its own (`gentle_core::remote_machines::place_sessions`; the deepest when workspaces nest), or, in no workspace's folder, after the workspaces under a group for its own folder (named after it, its path as the tooltip; `gentle_core::remote_machines::folder_group`), in order of first appearance; one whose server didn't say where it runs lists under **Other folders**. Opening it gives a local tab attached to it again, in that workspace (one in no workspace's folder adds the workspace of its folder), and its × stops it at once. Deleting a workspace leaves its tabs' agents running the same way. Quitting (⌘Q, or closing the window) closes nothing: it says how many agents keep working there, and that closing their tabs stops them.
- **Without the server** a local tab runs no agent: never inside the app. With the server off, opening the app starts it (the `stdio` bridge starts it when none runs). When it can't be reached (none beside the app nor on the PATH, it doesn't answer within 15 s, or it refuses to start the agent) the tab shows why, with **Try again**, which asks the server again (`gentle_core::remote_machines::local_agent_error`). A missing server says how to get it: reinstall or update the app, whose installers put it beside the app; a development build names `cargo build -p gentle-shell-server`.
- **Versions:** an app newer than the running server stops it (its sessions come back, restored) and starts its own. The installers and the updater put the server beside the app.
- **WSL and containers** (the `wsl` and command backends) still run their agents from the app for now. Where they are headed: a WSL distro or a container is just another machine, reached by the same transport as SSH with another prefix (`wsl.exe -d <distro> -- gentle-shell-server stdio`, `docker exec -i <container> gentle-shell-server stdio`), listed under Machines with its own server inside, which outlives the app like any other host. Nothing here should assume a machine is reached only by SSH or Tailscale.

## The pieces

```mermaid
flowchart LR
  subgraph Mac["This computer: the app"]
    UI["Sidebar · Machines<br/>Palette · Workspaces<br/>Configuration · Remote access"]
    Tab["Remote tab<br/>SessionView + RemoteSession"]
    Machines["features/remote/machines.rs<br/>one connection per machine"]
    UI --> Machines
    Tab --> Machines
  end
  subgraph Box["Other machine"]
    SSHD["sshd"]
    Bridge["gentle-shell-server stdio<br/>(bridge)"]
    Server["gentle-shell-server run<br/>sessions, relay"]
    Agents["gentle-shell --mode rpc<br/>one per session"]
    TS["tailscaled"]
    SSHD --> Bridge --> Server
    Server --> Agents
    Server -. "tailscale whois" .-> TS
    Pair["pairing host (in the server)<br/>crates/server/src/pairing.rs"]
    Pair --> Server
  end
  Machines -- "ssh://user@host<br/>system ssh, BatchMode" --> SSHD
  Machines -- "tailscale://host<br/>TCP 47471 inside WireGuard" --> Server
  Machines -- "pairing link<br/>TLS, pinned key" --> Pair
```

| Piece | Where | What it does |
| --- | --- | --- |
| `gentle-shell-server` | `crates/server` | Runs agents with no window; they keep running while nobody is connected. One per account. No GPUI. |
| The relay messages | `crates/pi-rpc/src/remote/relay.rs` | The protocol the server speaks to every client, one JSON object per line. |
| Connections | `crates/pi-rpc/src/remote/{connection,ssh,tailnet}.rs` | One `Connection` over a TCP stream, a Unix socket, or `ssh`'s pipes, with or without TLS. |
| A tab following a session | `crates/pi-rpc/src/remote/session.rs` (`RemoteSession`) | Gives the tab the same records a local backend would. |
| The machines this computer reaches | `crates/app/src/features/remote/machines.rs` | Saves them (`machines.json`), keeps each connected, lists their sessions, opens and closes sessions. |
| The server's pairing host | `crates/server/src/pairing.rs` | Listens for paired devices (TLS, pinned keys, one-time codes) when Remote access is on; this machine's app sets it. A device that presents a code is added only once the owner confirms it on this machine. |
| Remote access settings | `crates/app/src/features/remote/mod.rs` | Sends the Host setting to this machine's server, asks it for pairing codes and devices, shows what it answers: the device asking to pair, with Confirm and Deny, and the tailnet address as a QR. |
| Addresses | `crates/core/src/remote_machines.rs` | Parses `ssh://` and `tailscale://`, pure and tested. |

## Three ways in

| Address | How it connects | Who gets in | Needs |
| --- | --- | --- | --- |
| `ssh://user@host` (or `user@host:2222`, or a `~/.ssh/config` alias) | The system `ssh -T -o BatchMode=yes … <destination> gentle-shell-server stdio` | Whoever `sshd` lets in with their keys | sshd on the machine; a key that logs in without a prompt |
| `tailscale://host` (MagicDNS name or tailnet address; port 47471 by default) | Plain TCP to a Tailscale address (`100.64.0.0/10`, `fd7a:115c:a1e0::/48` only), inside WireGuard | The Tailscale user who owns the machine, from an untagged device (or anyone Tailscale identifies, with `--tailnet-allow-identified`) | Tailscale on both machines, the server installed with `--tailnet` |
| A pairing link from another machine's server | TLS with that server's key pinned | Devices paired with that server | The server running there with Remote access on (set from that machine's app) |

### Pairing a device

```mermaid
sequenceDiagram
  participant Device as Device (phone, other computer)
  participant Host as gentle-shell-server (pairing host)
  participant App as App on the server's machine
  App->>Host: {"type":"pair","id":"p1","reach":"studio.local"}
  Host-->>App: {"type":"pairing","id":"p1","link":"gentle-shell://pair?…"}
  Device->>Host: TLS (host key pinned from the link), {"type":"pair","code":"…","name":"Phone"}
  Host-->>Device: {"type":"confirming","code":"123 456"}
  Host-->>App: {"type":"hosting",…,"request":{"name":"Phone","key":"…","code":"123 456"}}
  Note over Device,App: the owner checks the device shows 123 456
  App->>Host: {"type":"confirm","key":"…"} (or "deny")
  Host-->>Device: {"type":"paired"} (or "refused")
```

The link works once and for 10 minutes: the first device that presents it spends it, and then waits up to 2 minutes for the owner. Its code is six random digits the host sends it over the pinned connection, so only the device that asked can show it. Making the link, confirming, denying and revoking work only through the server's local endpoint (this machine's app); a paired device or a tailnet client asking gets "only a client on this machine may change how devices pair". Switching the host off or changing its address refuses a device still waiting.

### Over SSH

```mermaid
sequenceDiagram
  participant App as App (this computer)
  participant SSH as ssh / sshd
  participant Bridge as gentle-shell-server stdio
  participant Server as gentle-shell-server run
  App->>SSH: ssh -T -o BatchMode=yes user@host gentle-shell-server stdio
  SSH->>Bridge: runs it as that account
  Bridge->>Server: connects to server.sock (starts the server if none answers)
  App->>Server: {"type":"hello","version":1}
  Server-->>App: {"type":"hello","version":1,"server":"0.1.30","closeUndo":true}
  App->>Server: {"type":"list"}
  Server-->>App: {"type":"sessions","sessions":[…]}
```

Nothing listens on the network but sshd. The person's keys, agent, `~/.ssh/config` and `known_hosts` apply; batch mode means a login that would prompt fails with a reason instead. If the POSIX command can't run (a Windows host), the app tries `gentle-shell-server stdio` from the PATH and then the Windows install folder.

### Over Tailscale

```mermaid
sequenceDiagram
  participant App as App (this computer)
  participant Server as gentle-shell-server (--tailnet)
  participant TS as tailscaled (that machine)
  App->>Server: TCP to 100.x.y.z:47471
  Server->>TS: tailscale whois --json 100.a.b.c:port
  TS-->>Server: user, device, tags
  alt the machine's owner, untagged device
    App->>Server: hello
    Server-->>App: hello
  else anyone else
    Server-->>App: {"type":"refused","reason":"… is not this machine's owner in Tailscale"}
  end
```

The app only dials addresses in Tailscale's ranges, so a name that resolves elsewhere never gets the session. The server reads Tailscale through its CLI: `tailscale-rs` is unaudited, so there is no built-in Tailscale node and no Tailscale Serve.

The tailnet listener is switched on by `--tailnet` on the command line, or from the machine itself: Configuration → Remote access → Tailnet → **Reachable from the tailnet** sends `tailnet` to this machine's server, which starts or stops the listener at once with the same owner-only policy (a tagged machine refuses, saying why) and keeps the switch in `<server state>/tailnet.json`, so it listens again when it restarts. Switched off, whoever came in over the tailnet is let go. `--tailnet` still wins at start: a server started with it listens whatever the switch says, and `--tailnet=PORT` keeps its port in the switch, so turning it on later listens there. Switched on but unable to listen when the server starts (Tailscale not running yet), the server keeps trying in the background, every 5 s for 3 minutes and then every minute, until it listens or the switch is turned off; this machine's app shows why meanwhile.

Like `rex server tailscale pair`, the server's machine shows its tailnet address as a QR: while it listens there with MagicDNS on, the server puts `tailscale://<MagicDNS name>:<port>` (from `tailscale status`'s `Self.DNSName`) in the `hosting` it sends this machine's clients, and Configuration → Remote access shows it as a QR and text. It holds only the address, no code or key: the device that scans it must be on the same tailnet and signed in as the machine's owner, and adds it under Machines like a typed `tailscale://` address.

## Make host

One machine keeps the machine list every computer of the owner shares: the host. Any machine in Remote access → Machines whose server is reached as its owner (this machine, or one added by its SSH or tailnet address) offers **Make host**; a machine paired from a link doesn't (this computer is one of its paired devices there, which may not), nor does one whose server runs on Windows, which runs only while someone is signed in (its row says so).

```mermaid
sequenceDiagram
  participant App as App (any computer)
  participant New as Server made host
  participant Old as Previous host
  App->>New: {"type":"make_host","machines":[…]}
  New-->>App: {"type":"machines","host":true,…}
  App->>Old: {"type":"step_down","host":"ssh://me@vps"}
  Old-->>App: {"type":"machines","host":false,"hostMoved":"ssh://me@vps"}
  Note over App,New: from then on: machines / put_machines through the host
```

Make host sends the chosen machine's server this computer's list (`name`, `host`, `port`, `fingerprint`, as `machines.json` holds it); the server keeps it owner-only in `<server state>/machines.json` and says `"host": true` in its `hello`. The previous host, when there is one and it is connected, is told to step down: it forgets the list and answers where the host moved. The app remembers the host (`<remote>/machines-host`), reads the list from it each time it connects (`machines`) and sends it every add, rename or removal (`put_machines`); every client of the host hears the new list. `machines.json` stays as the copy read at start and used while the host is unreachable. A list from the host never replaces what changed here: the app keeps the host's list as it last heard it (`<remote>/machines-shared.json`), merges what it sends with what was added, renamed or removed here since, and sends the host the result when it differs; so a change made while the host was unreachable reaches it once it is back, and a machine removed on another computer goes from this one's list too. A computer that knows no host takes the one whose `hello` says it is, its own machines joining the host's list. Making this machine the host tells the previous host to step down only when this machine has a tailnet address the other computers reach it at; without one, the page says so. A previous host that refuses or can't be told to step down is named on the page too. A **Host** chip marks the host's row. While it is the host, the server keeps the other machines connected and serves the phone ([Phone access](#phone-access)); notifications come next (#362).

## Phone access

The host serves a web client for the phone: every machine of its list with its sessions by state, a session's conversation with its composer, Stop and its questions, and a new session in a folder picked there. The phone reaches it through `tailscale serve`, which puts HTTPS in front on the owner's tailnet; nothing new listens on the network.

```mermaid
flowchart LR
  Phone -->|HTTPS, tailnet| Serve["tailscale serve"]
  Serve -->|HTTP + Tailscale-User-Login| Web["host server, 127.0.0.1:47472"]
  Web --> Hub
  Hub -->|local endpoint| This["this machine's sessions"]
  Hub -->|ssh / tailnet relay| Others["other machines' servers"]
```

- **What runs where.** On the host, while Phone access is on (off, it connects to nothing, so a server stopped on purpose stays stopped), `gentle-shell-server` keeps one connection to each machine of its list (`hub.rs`): its own sessions through its local endpoint, the others the way the app reaches them (`ssh://`, `tailscale://`), each tried again with a growing wait up to a minute; a paired machine is skipped. A machine out of reach keeps the sessions it last listed and when it was last seen, none of them shown as working. The host lists itself by its Tailscale machine name (the first label of `tailscale status`'s `Self.DNSName`), or, without Tailscale or MagicDNS, by `hostname` without its domain; read once, when the phone first asks. The phone's client lives in `crates/server/web/` (`index.html`, `app.js`, `app.css`, `manifest.webmanifest`, `sw.js`, `icon.svg`), embedded into the binary at build time and served with its API on `127.0.0.1` (and `::1`), port 47472 by default (`web.rs`). Viewing a session attaches to it as one more client, on a connection of its own; leaving detaches. It never starts a second agent.
- **Turning it on.** On the host, Configuration → Remote access → Tailnet → **Phone access**, or `gentle-shell-server run --web[=PORT]` (also `start` and `install`). The switch is kept in `<server state>/web.json`, so a restart keeps it; it serves only while the machine is the host, and says why not otherwise. Once it serves, the page shows `http://127.0.0.1:<port>/<prefix>/` (`/<prefix>` alone redirects there) and the command to run once on that machine, `tailscale serve --bg http://127.0.0.1:<port>/<prefix>`, with Copy command. Then the phone opens `https://<machine>.<tailnet>.ts.net`.
- **Who can reach it.** Only connections from the host itself, naming it as `127.0.0.1`, `localhost`, `::1` or the host's own MagicDNS name (as `tailscale status` says it; another `*.ts.net` name gets 403). `tailscale serve` adds `Tailscale-User-Login`, which must be the host's owner in Tailscale (`tailscale status`, read again every 5 minutes); anyone else gets 403. A request without that header gets 403 too, unless the server runs with `--web-local`, for testing on the host itself. Any process on the host, another account's included, can connect to loopback and forge those headers, so everything is served only under a secret path prefix (32 random bytes in hex, owner-only in `<server state>/web-prefix`, made on first start) that only the owner and `tailscale serve` know; any other path gets 404. To rotate it, delete that file, switch Phone access off and on, and run the new command.
- **Pages of other sites.** Behind `tailscale serve` the prefix isn't in the phone's URL, and the browser on the owner's tailnet is the owner, so the server itself refuses what a page elsewhere could make that browser send: a `POST` must be `Content-Type: application/json` (415 otherwise; a form or a plain `fetch` from another site can't send that without CORS, and there are no CORS headers), and a request other than `GET` with `Sec-Fetch-Site: cross-site`, or with an `Origin` other than its own (`http://` or `https://` and the request's `Host`), gets 403 (a `GET` from a link elsewhere opens the app; another site can't read what it answers).
- **Limits.** Up to 64 connections at once, event streams included (one more is closed at once); a request's head and body must arrive within 10 seconds in all, however slowly they trickle (408 otherwise); the head is let in (prefix, `Host`, owner, origin) before its body is read; up to 64 headers (431 past them), a head up to 16 KiB and a body up to 1 MiB (a message to the agent, which may carry images, up to 24 MiB within 2 minutes, two such at once; a third gets 503), only with a `Content-Length` (`Transfer-Encoding` gets 411). A phone viewing a session that falls 256 records behind has its stream closed, and its page reconnects for a fresh snapshot.
- **What the phone shows.** A long conversation opens on its latest turns: the first snapshot holds, from a message of yours on, about 256 KB of them (the latest turn whole), with no image data (shown as a placeholder) and each tool or shell output cut to its first 8 KB (marked as cut), and **Show earlier messages** (or **Show full messages**, when only those were cut) reads it anew whole (`api/session?…&full=1`). When the agent's latest plan (its latest `todo` list) is among the turns left out and none kept is newer, the first snapshot carries that plan too (`gentleTodo`, up to 16 KB; a larger one is left out), so the task pill and the plan show it from the start. A session reads as it does on the computer, in the desktop app's look (the backdrop of cubes and lines drawn as one still frame, in the colours of the theme chosen on the computer: its accent for the lines and cubes, its background for the sky and blocks, light in a light theme, and the app's own reds and near-black for a theme that names no colours; the title bar, the step rows and the card composer): the agent's thoughts as a compact row with the time they took while the phone watched, which a tap opens to read their text (about 16 KB of each at most; in the first snapshot each is cut to its first 8 KB like an output), each tool call as one line with its kind's icon, a subagent's agent and the time Gentle Shell reports for it, markdown with tables, nested and task lists, quotes and code (a mermaid flowchart drawn as a diagram), and the agent's generative UI (`gentle_ui`): diagrams and state machines laid out in layers, sequence diagrams, data models, timelines, tables, charts, checklists, boards, forms, change reviews, and html pages in a sandboxed iframe with an opaque origin: it can't reach the host's API, and its CSP blocks fetching anything, though its scripts could still navigate the frame itself away. A checklist tick, a card moved or a form sent goes back to the agent as the computer sends it, a `/gentle-ui:event` message. At the top of the conversation, the agent's plan (its latest `todo`) as the desktop's task pill; in the composer card, between attach and Send, the model and effort (`get_state`, `set_model`, `set_thinking_level`), the context used with its ring and the output tokens (`get_session_stats`, with Compact, and the session's permission and review modes, read only), and what the session's Gentle Shell extension reports: profiles, subagents (each one's thread, `get_subagent_thread`: what it said, its tool calls and notices; and the agents defined for the session, `list_agent_definitions`, with their description, model and effort; both read only, when opened), background processes and uncommitted changes with their diffs; on a phone the chips scroll sideways and end where Send starts (on one 320-375 px wide they take a line of their own beside Send, so the model's name reads), and on a tablet or a computer, or with a mouse, they wrap so every one shows. While subagents or background processes run, the conversation counts them (as `2 subagents · 1 process`): beside the phase on the working line while the agent works, as icons and counts, and on a line of its own above the composer once its turn ended; a tap opens the Subagents or Background processes panel, the kind with more running. The counts come from the session feed's activity section and the lists it pushes (`agents_update`, `jobs_update`) as Gentle Shell sends them, and from the lists the phone reads (`list_subagents`, `list_jobs`) when the conversation loads, when a subagent or background process starts or ends, when the session says one finished (its `gentle-agents.*` or `gentle-jobs.*` messages), and every 20 s while the agent works or anything runs. Two drawers stand in for the desktop's rails: the button at the left of the title bar, or a swipe in from the left edge, brings the workspaces (the host's own sessions grouped under its desktop workspaces as the computer's rail shows them, in its order with each one's name, badge icon (the initials for an icon the phone has no drawing of) and color, every session under the workspace whose folder holds its own, the deepest when they nest, by the desktop's rule, and those in no workspace's folder grouped by their own project folder (its name and initials) after the workspaces; another machine's sessions, or all of them when the workspaces can't be read or none are defined, grouped by their project folder; read again each time the drawer opens, a read that fails keeping the workspaces last shown; with their state and the current one marked, plus the Inbox's entries: new session, stats, settings); the button at the right, or a swipe from the right edge, brings the tools (changes, the files of the session's folder, the repository's branches and recent commits, subagents, background processes, the plan, the session's stats and modes, the project's past conversations when the session's extension lists them, profiles, stats and settings; the plan and the past conversations keep their places from the start, greyed out until there is a plan and the extension lists them, so no tool moves under a finger), each opening in the drawer with a way back to the list, and the composer's chips open the same panels there. One drawer opens at a time, and a tap beside it, Escape or the system's Back closes it one level at a time before leaving the conversation. In a window at least 64rem wide (a computer's browser) the conversation's column grows to 72rem with its text kept to a reading measure, and the drawers open beside the column where there is room. Images can be attached or pasted; the phone shrinks them to at most 1600 px a side before sending them with the message. On a computer (a mouse or a trackpad) Enter sends and Shift+Enter starts a new line, as in the desktop app, and the composer has the focus when a conversation opens; on a phone Enter starts a new line; Ctrl or Cmd+Enter sends on both, and the Enter that ends an IME composition never does. A message appears the moment Send is tapped, marked as sending with the working line counting from the tap (a steer sent while the agent works shows in the conversation marked as reaching the agent when its current step ends, with **Send now**, which clears the queue, stops the turn and sends it as a new prompt, as Esc twice does on the computer), and one the host doesn't take stays as not sent with **Retry** and **Edit**. Any part of a message can be selected and copied the phone's own way (a long press); its **⋯** button offers **Copy** (the whole message) and, on your own, **Edit and resend** (its text and images back in the composer, nothing deleted), each link (a web address written as inline code too) shows as a box that opens it with a copy button for its address, each code block has its own copy button, a swipe up or down on the composer (or the arrow keys on its first or last line) steps through your earlier prompts in the conversation while the field is empty or holds one of them, a round button brings back the latest message while you are scrolled up, and **+** in the title bar opens the new-session screen. Beside attach, **/** lists the session's commands, prompt templates and skills (Pi's `get_commands`, read once per screen, with a search) and **@** browses the session's folder as the Files panel does; a command tapped puts `/name ` at the start of the text (typing `/` first offers the same list, narrowed as you type) and a file tapped puts `@relative/path` where the cursor was, as the desktop's `@` menu writes it, without sending; on a narrow row the output tokens hide and the model's name shortens so the effort and context stay in sight. **Stats** shows each machine's subscription usage (`get_subscription_usage`, with Refresh) and the project's last 7 days (`get_usage_stats`). **Machines** starts a session without typing a path: **Projects** lists the folders of the machine's sessions and those opened from this phone before, most recent first, and **Favourites** the folders pinned with a star (on any folder row or the folder being browsed), each opening a session in one tap; on a Windows machine **This computer** shows its drives to browse, and Up from a drive's root goes back to them. The host's Favourites are the computer's own, one list with the desktop's left panel (Places), kept on the host (`/api/favourites`, below): read each time the screen opens, and a star changes them there; the first time they read, the favourites this phone had kept for the host join them and leave the phone (one the host refuses, 400 or 409, leaves it too, said once; one it couldn't take for now, a 5xx or no answer, stays to join next time). A read or a star that fails keeps the list shown and says why (never read, the phone's own ones show). Another machine's favourites, a host too old for them, and the folders opened before stay on the phone only, in the page's `localStorage` per machine (`gentle-shell.folders:<machine>`: `{"v":1,"favourites":["<path>"],"opened":[{"path":"<path>","at":<Unix ms>}]}`, the latest 20 opened), nothing else; where the browser keeps no storage the screen works without them.
- **Language.** The phone's own texts (its labels, buttons, hints and the errors it words itself) come in English and Spanish: Spanish when the phone's first language is Spanish (`es`, `es-AR`…), English otherwise, and English for any text a language lacks; what the agent, the model, the host, Pi or an extension say, and names and paths, stay as they came. Settings → **Language** chooses Automatic, English or Español on that phone alone (its `localStorage` keeps only the choice, as `gentle-shell.language`; where the browser keeps none, the choice lasts for the visit) and redraws the screen at once, while the notifications' Approve and Deny, drawn by the service worker, stay in English.
- **Notifications.** On the phone, Settings → Notifications → **Notify this phone** subscribes it to Web Push with the host's own VAPID key (P-256, made on first use, owner-only in `<server state>/web-push-key.json`; subscriptions in `<server state>/web-push.json`, at most 16, one the push service says is gone dropped). While Phone access serves, the host watches its machines (`push.rs`) and, when a session starts waiting for you, stops with an error or finishes working, pushes each subscribed phone the session's folder name and state alone, `Needs you · mac`: nothing of the conversation goes through the push service (Google's for Chrome, Apple's for Safari), and each message is encrypted for its phone (RFC 8291, `aes128gcm`). A yes/no question comes with **Approve** and **Deny**, answered from the notification (`POST /api/approve`) without opening the app; tapping it opens the session. A phone already showing that session isn't notified. **Send a test** checks the whole way. The phone must be on the tailnet to approve or open, not to be notified.
- **More channels.** On the host, Configuration → Remote access → **Notifications** lists the phones Web Push reaches and sets up **ntfy**: a topic URL (`https://ntfy.sh/<topic>` or one on your own server) and an optional access token, switched on and off there, kept owner-only in `<server state>/notify.json` (`notify.rs`). The same events go to every channel switched on, with the same privacy: the session's folder name as the `Title`, `Needs you · mac` as the body, `Priority: high` when a session needs you, and a `Click` link opening the session on the phone only when the host has a `*.ts.net` name; nothing of the conversation. A channel that fails is logged and the others still go. **Send a test** on each says why one didn't go (ntfy's own answer when it isn't 2xx). The token is never shown again: the page only says one is saved. Like Web Push, they go out while Phone access is on.
- **Moshi isn't offered.** Its end-to-end encryption keeps the key in `moshi-hook` on the machine that sends and the phone fetches it over SSH, and its public webhook takes plaintext; so the host can't send an end-to-end encrypted Moshi notification through Moshi's documented API.
- **Desktop requests.** `POST /api/desktop` (`{machine, session, method, params}`) asks a session's extension one Desktop request (`hub.rs` sends it as the relay's `desktop` message and waits for the widget that answers it), only among those offered to the phone: the usage and subscription reads and refresh, `list_subagents`, `cancel_subagent`, `list_jobs`, `get_job_output`, `cancel_job`, `get_changes`, `get_change_diff`, `get_status`, `get_config` of the profiles alone, `get_snapshot` of the activity section alone (`{sections: ["activity"]}` exactly, read once each time a conversation loads with its agent at work, for the phase label the working line shows; the feed's later labels come pushed), `get_profile_binding`, `get_permission_mode`, `get_review_mode`, `list_agent_definitions`, `get_subagent_thread` by the subagent's id alone (`{id}`: no `sinceVersion`, no other key, no id with `/` or `\`), `list_sessions` of the session's own project only (`{scope: "project"}` with an optional `limit` of 1 to 50 and an optional non-empty `cursor` of at most 4096 bytes, no other key; `scope: "all"` is refused), `switch_session` by the conversation's id alone (`{id}`: 1 to 256 UTF-16 units, no `scope`, so it is resolved in the project's sessions), `apply_profile` to the session only (`mode: "session"`), `set_permission_mode` of this session only (`{mode}`, one of `normal`, `auto`, `yolo`, `super-yolo`, never `persist`), `set_review_mode` of this repository only (`{enabled, scope: "clone"}`, with the token of an approved confirmation as `confirmationToken`), `get_background_subagents`, `set_background_subagents` (`{policy: "on"|"off"}`, with `confirmationToken` once approved) and `clear_profile_binding` (no params). The session sheet (the context chip) offers them under **Change for this session**: the four permission modes, YOLO and Super YOLO only after the phone asks; this repository's review switch, which a mode Gentle Shell could not read can't change; the background-subagents policy; and, when a profile was chosen for this session alone, going back to the default one. A change the extension wants confirmed shows its confirmation and is resent with its token once approved; one that fails says why and keeps what was shown. Anything else gets 403: the default permission mode, the machine-wide review switch, settings, telemetry and credentials stay with the computer, and of the saved sessions the phone only lists its project's conversations and resumes one of them in the session (the tools drawer's **History**: each with its name or first message, when it was last used and its messages, the current one marked, paged with **Load more**; one tapped asks first, since it takes the place of the conversation the computer may be showing too, and once the session changed it the phone reads the session anew from a fresh snapshot).
- **Desktop workspaces.** `GET /api/workspaces` answers `{"machine": "this", "workspaces": [{name, root, icon?, color}]}`: the host's own desktop workspaces, in the rail's order, for the sessions of the host itself (`this`, its id in `/api/events`). The server reads them on each request, read only, from Gentle Shell Desktop's `workspaces.json` on the same machine (`<data dir>/gentle-shell-gpui/`, or `$GENTLE_SHELL_GPUI_DATA_DIR`), taking only each workspace's name, root folder and badge, with an unchosen color picked from the name as the app picks it (`workspaces.rs`); a missing or unreadable file answers an empty list, at most 100 workspaces.
- **Favourites.** `GET /api/favourites` answers `{"machine": "this", "folders": ["<path>", ...]}`: the host's own Favourites, in the order starred, read on each request from Gentle Shell Desktop's `favourite-folders.json` beside `workspaces.json` (`favourites.rs`); a missing file answers none, one that doesn't read 409 with why. `POST /api/favourites` `{"machine": "this", "folder": "<absolute path>", "starred": true|false}` stars or unstars that one folder (the same folder however it is spelled, as the desktop compares them) and answers the list as `GET` does; a folder to star must be there on the host, at most 50 are kept (one more gets 409), anything else gets 400, and a file that doesn't read is left as it is (409). A refusal answers `{"error": "<why>", "reason": "<reason>"}`, where `reason` says whether it is for good: `invalid` (not such a change, or not a folder) and `network` (a network or device path) never pass; `missing` (on a drive that isn't there now, as one unplugged, or a folder that can't be read now), `full` and `unreadable` may pass later; a folder gone from a drive that is there is `invalid`, gone for good. The phone merges its own favourites of the host once: those refused for good leave the phone, named in one notice; the others stay on the phone and are sent again next time (from a server that gives no `reason`, a 400 or 409 counts as for good). The server reads the file again for each change and replaces it whole (beside it, then renamed over it); the desktop app writes it too, and reads it again when its window comes back to the front, so the last write wins. Only `GET` and `POST` are served (405 otherwise).
- **Desktop theme.** `GET /api/theme` answers `{"name", "light", "vars", "note"?}`: the colours of the theme chosen in Gentle Shell Desktop on the host (the app's `settings.json` `theme`, else Pi's `<agent>/settings.json` `theme`, else Gentleman-Cute), light themes and the user's own themes (`<agent>/themes/`, `<data dir>/gentle-shell-gpui/themes/`) included, resolved as the app resolves them at its default glass into the phone's colour tokens (`theme.rs`, `gentle_core::phone_theme`); read only, never written. The theme's backdrop is not copied: the phone keeps its still one. The app's built-in terminal schemes (Dracula, Nord…) and an installed gentle-pi's themes the app has no copy of are not there: such a choice answers the next name (in the end Gentleman-Cute) with a `note`. The phone reads it each time its machines stream (`/api/events`) opens and applies it without a reload (a light theme turns its colour scheme and browser bar light); while a phone is connected the server looks for a change every 2 seconds and sends the new theme on that stream as a `theme` event; a read that fails keeps the colours shown. Only `GET` is served (405 otherwise).
- **Files.** `GET /api/file?machine=…&session=…&path=…` answers the session's machine's `file` (`{type, id, path, size, text, truncated}`), or `{"error"}`: a text file of that session's folder, `path` relative to the folder or absolute inside it. Guarded like `/api/browse`; only `GET` is served (405 otherwise). The limits are the server's (`read_file`, below). The tools drawer's **Files** shows them, read only: the session's folder listed through `/api/browse` (folders first, then files, by name; `.git` left out), a folder tapped opened and **Up** no further than the session's folder; a file tapped is read by its path in that folder and shown as plain text in a monospace block, never as markup, with its size, and a note when only its beginning came; **Back** returns to the listing. While a read is on its way the rows wait; one that fails says why and keeps what was shown.
- **Git.** `GET /api/git?machine=…&session=…&view=branches|log` answers the session's machine's `git` (`{type, id, view, branch, branches, commits, truncated}`), or `{"error"}` (the folder is no repository, git is missing or too slow, or a server too old for `git_read`): that session repository's local branches (the checked-out one marked, each upstream with how far ahead and behind) or its latest commits (hash, subject, author, time), read with fixed git commands only (`git_read` in [`integrations.md`](integrations.md)). Any other `view` gets 400 before any machine is asked. Guarded like `/api/file`; only `GET` is served (405 otherwise). The tools drawer's **Git** shows it, read only: the checked-out branch, then **Branches** or **Recent commits**, each read anew when tapped; one that fails says why and keeps what was shown.
- **If it can't listen.** With its port taken, Phone access says why on the page and its hub stays off (no machine is connected); it tries again every 30 seconds while it is switched on and the machine is the host, and serves once the port is free.
- **Shared machines.** Use a host that only you log in to. The prefix also lives in `tailscale serve`'s configuration, and on Linux `tailscaled` lets every local account read its status and that configuration (`tailscale serve status --json`) unless it is set up to restrict them; another account on the host can then read the prefix and reach Phone access as `tailscale serve` does. The server can't prevent that.

## Sessions

A session is one agent: a `gentle-shell --mode rpc` the server started. A tab on this computer *follows* it: closing the tab ends its agent after a 5-minute undo window (⇧⌘T brings it back); **Leave running in background** only detaches. A paired machine's tab only detaches: the `hello` its pairing host answers doesn't say `"closeUndo": true`.

```mermaid
sequenceDiagram
  participant Tab as Remote tab
  participant Host as Server
  participant Agent as gentle-shell --mode rpc
  Tab->>Host: {"type":"open","id":"o1","cwd":"~/code/app"}
  Host->>Agent: starts it in that folder
  Host-->>Tab: sessions (lists it), then {"type":"opened","id":"o1","session":"19a…-7"}
  Tab->>Host: {"type":"attach","session":"19a…-7"}
  Host->>Agent: get_messages, get_state
  Host-->>Tab: snapshot (conversation, state, open questions)
  loop while attached
    Agent-->>Host: events, UI requests
    Host-->>Tab: {"type":"event",…}
    Tab->>Host: {"type":"request","id":"d-3","command":{"type":"prompt",…}}
    Host->>Agent: the command, under the host's own id
    Agent-->>Host: response
    Host-->>Tab: {"type":"response","id":"d-3",…}
  end
  Tab->>Host: {"type":"close","session":"19a…-7","undo":300} (tab closed): hidden, the agent runs on for 5 min
  Tab->>Host: detach
  Tab->>Host: attach (⇧⌘T within the 5 min): the close is undone
  Tab->>Host: {"type":"close","session":"19a…-7"} (× of a detached row): the agent stops
```

- **Open.** The server starts an agent in the folder.
- **Browse.** `{"type":"browse","id":"b1","path":"~"}` lists one of the machine's folders (`~` or empty: the home), answered `{"type":"folder","id":"b1","path":"C:/Users/me","entries":[{"name":"app","dir":true,"repo":true}]}`, the path absolute with `/` between its parts. A Windows server adds `"roots":["C:/","D:/"]`: its drives that are ready (fixed disks, removable and optical ones holding a medium, connected network drives), found without waiting on an empty reader or a disconnected network drive; other systems and older servers send none, and readers ignore fields they don't know.
- **Read a file.** `{"type":"read_file","id":"f1","session":"…","path":"src/main.rs"}` reads a text file in the folder of one of the server's sessions, answered `{"type":"file","id":"f1","path":"C:/code/app/src/main.rs","size":1234,"text":"…","truncated":false}`. The path, every link and junction followed, must stay inside the session's folder; an absolute path that doesn't name that folder is refused before anything is looked at (so a network share or device elsewhere is never touched). Only a regular file is opened (a folder, FIFO or device is an error); at most its first 256 KiB are read, cut at a character boundary, with `truncated` and the real `size` when there is more; a NUL byte or invalid UTF-8 in what was read answers "not a text file", so no binary content crosses. Each refusal is an `error` with a short reason. Servers before it answer "unknown message type".
- **Close.** The server stops the agent; with `undo` (seconds, at most 600), it first keeps it running that long, listed `closed` (no client shows it) and no longer saved for a restart, and an `attach` meanwhile undoes the close. While another client is attached to it, a close with `undo` only detaches the closing client (answered `detached`): the agent runs on for the other.
- **Ids.** A session id is 64 random bits in hex and survives restarts. It is never reused, so a tab still following a session that is gone gets "there is no such session" and never picks up another session.
- **Session titles.** A server lists each session by what the desktop's tab calls it: the name its agent gives it, else the title it had before a restart, else its first prompt's first line, else its folder's name. Notifications use the folder's name alone, never that title.
- **Restarts.** A server saves its sessions (folder, title, conversation file) and brings them back when it starts: same id, listed at once as `idle` and marked "restored" until the agent runs again. Each one's agent starts, resuming its conversation, only when a client first attaches to it (a tab or the phone opening it; a command goes through that attachment), so a restart doesn't boot every agent at once; a session opened new starts its agent at once. Closing a session whose agent never started only unlists it, and restarting it starts it. What was running at the restart, and its open questions, are lost; tabs following the session reattach to it, which starts it.
- **Starting agents.** A client that attaches before the session's agent has written anything (a new session, or one restored after a restart) gets at once a snapshot marked `"starting":true`, with the conversation its saved file holds (none for a new session), empty `state` and no questions, and then the agent's own snapshot once it answers; the phone shows "The agent is starting…" and sends a prompt typed meanwhile to the agent, which reads it once it is up, and the desktop app ignores the mark and takes the second snapshot as it takes any later one.
- **Answers.** A question (confirm, select, input) goes to every client; the first fitting answer wins, from any client, and everyone sees it resolved.
- **Activity.** A server's list says what each agent does: `working`, `waiting` (a question is open), `idle`, or `error` (it exited failing; the session stays listed with why until it is closed), and since when. The sidebar shows a spinner, an amber dot or a red dot; while the machine is unreachable its sessions read "last seen <time>", never as still working.
- **Back-pressure.** A client more than 256 records behind is dropped; the others never wait for it.

### What a machine's connection goes through

```mermaid
stateDiagram-v2
  [*] --> Connecting
  Connecting --> Connected: hello answered
  Connecting --> Unreachable: name, route or TCP failed
  Connecting --> Refused: login, owner check or protocol refused
  Connected --> Connecting: connection dropped
  Unreachable --> Connecting: every 5 s
  Refused --> Connecting: every 5 s
```

While a machine reconnects, its tabs say "Reconnecting to <machine>…" and attach again with a fresh snapshot once it is back.

## The Gentle Desktop channel through the relay

Profiles, the permission mode, subagents and jobs, review mode and the rest of Configuration's live state come from Gentle Shell's Desktop channel: the app sends `/gentle:desktop <json>` prompts and Gentle Shell answers with a widget record carrying the same `requestId`. On a remote tab those must come from the remote machine, and the session may be followed by several clients at once (this computer, another computer, a paired device), each numbering its requests `desktop-1`, `desktop-2`…

So a remote tab never sends that prompt as a `request`. `RemoteSession` sends a `desktop` message instead, and the host tags the request with the attachment before it reaches Gentle Shell:

```mermaid
sequenceDiagram
  participant A as This computer (attachment 4)
  participant B as Another device (attachment 9)
  participant Host as Host
  participant GS as Gentle Shell
  A->>Host: {"type":"desktop","id":"d-5","payload":"{…\"requestId\":\"desktop-1\"…}"}
  Host->>GS: /gentle:desktop {…"requestId":"relay-4-desktop-1"…}
  GS-->>Host: setWidget gentle-desktop-rpc {…"requestId":"relay-4-desktop-1"…}
  Host-->>A: event with "requestId":"desktop-1"
  Note over Host,B: B gets nothing for it: not its tag
  GS-->>Host: setWidget {…"seq":12,"event":"config_changed"…}
  Host-->>A: event (events reach everyone)
  Host-->>B: event
```

- The device's payload must be a JSON object of at most 64 KiB with a `requestId` of 1 to 64 bytes; the tag goes before it.
- A `/gentle:desktop` prompt is refused inside `request`, in any spelling: Desktop requests go as `desktop`. A `/gentle-ui:event` prompt is tagged per attachment, so its outcome reaches only the client that sent it.
- A host from before `desktop` answers "unknown message type"; the tab then says that machine's `gentle-shell-server` needs updating, and Profiles stays unavailable there.

## Where to find it in the app

| Place | What it shows |
| --- | --- |
| Sidebar → **Workspaces** | This machine's sessions: each open tab with its agent's state (a spinner while it works, an amber dot while it waits for you, a red one once it stopped failing), then the sessions left running in background with no tab, detached; the detached ones in no workspace's folder list after the workspaces, grouped by their own folder (**Other folders** when the server didn't say where one runs). A detached session opens as a tab attached to it; its **×** stops it. |
| Tab menu (right click) → **Leave running in background** | On a tab whose agent a server runs: closes the tab and leaves the agent running, detached. |
| Sidebar → **Machines** (under Workspaces, only with another machine) | Each other machine with its connection dot (green connected, amber unreachable, red refused, a spinner while connecting) and session count. A click selects the machine; **+** browses its folders to start a session; each session opens or shows its tab, and its **×** ends it there. |
| Palette (⌘K) → **Workspaces** | The same machines and sessions, and **New session on …**. In **All**, once something is typed. |
| Palette (⌘K) → **Tabs** | This machine's detached sessions too, after the tabs, marked detached: choosing one opens it. |
| Palette (⌘K) → **Add a machine** | Opens Configuration → Remote access, where machines are added. |
| Workspace menu (horizontal tabs) | The machines, their sessions and a new one. |
| ⌘O with a machine selected | Browses that machine's folders instead of this computer's. |
| Configuration → **Remote access** → Machines (first on the page) | The other machines, and This machine with how its own server stands (its sessions are under Workspaces); **Make host** on each that can be the host, a **Host** chip on the one that is. One **Add a machine** field takes a pairing link (`gentle-shell://pair…`), an SSH address (`ssh://user@host`, `user@host`) or a tailnet one (`tailscale://host`, `ts://host`), told apart by `gentle_core::remote_machines::NewMachine`; **This computer's name there** shows only while it holds a pairing link. **Add** (or Enter) adds it; rename, remove. While a pairing link is added, the code the other machine's owner confirms shows here. The last add's result shows under the field. |
| Configuration → **Remote access** → Share this machine (Host, Pair a device, Paired devices, Tailnet) | This machine's server as a pairing host: on/off, listen address and port, the address devices reach, a one-time code as QR and link, the device asking to pair with the code it shows and Confirm or Deny, paired devices with Revoke; **Reachable from the tailnet** on or off, and while it listens there, the tailnet address as a QR. The app sends the setting to its server and shows what the server answers; the server keeps listening after the app quits. A **Host** chip in the title bar while it listens. |

A remote tab is conversation-only: Files, Git, Terminal and Browser read this computer, so they say so instead of showing the wrong machine. Providers still reads this computer's sign-ins; the models the picker lists are the remote agent's.

## Setting up a server

On the machine, as the account the agents should run as:

```sh
curl -fsSL https://raw.githubusercontent.com/Gentleman-Programming/gentle-shell-gpui/main/packaging/server/install.sh | sh
gentle-shell-server install                 # starts with the machine (systemd user unit, launchd agent or Run key)
gentle-shell-server install --tailnet       # same, also listening on Tailscale
gentle-shell-server status                  # lists its sessions
```

Windows: `irm https://raw.githubusercontent.com/Gentleman-Programming/gentle-shell-gpui/main/packaging/server/install.ps1 | iex`. Gentle Shell and its sign-ins must be set up on that machine: the server starts agents the way the app does (`$GENTLE_SHELL_BIN`, the self-contained install, else `gentle-shell` on the login PATH).

Then in the app: Configuration → Remote access → Machines → **Add a machine** → `ssh://user@host` or `tailscale://host` → **Add**.

### Windows: a machine to reach, not one to rely on while you're away

A Windows machine works as one more machine: the app, a phone or another server reach it and drive its sessions. Keep it to that role for now, because:

- **Its server runs only while you're signed in to Windows.** `install` registers it under the account's Run key (no admin), so it starts at sign-in and stops at sign-out; its sessions come back restored at the next sign-in, but nothing reaches them in between. A Mac (launchd) or Linux (systemd user unit with linger) keeps running without anyone signed in. Running as a Windows service would need admin and isn't built.
- **Reaching it over SSH needs setup there.** Windows' OpenSSH Server is installed with admin, and its default shell should be PowerShell: with `cmd.exe`, remote commands fail. Over Tailscale (`install --tailnet`) it needs nothing more.
- **`rpc` stops without a clean detach.** Ctrl+C ends the process at once; the server lets go of the session when the connection drops and the agent runs on, but the exit code isn't 0.
- **Not tried on a real Windows machine yet:** only CI builds and tests it there.

For a machine that has to be there while you're out (a host the phone reaches, for example), use a Mac that doesn't sleep or a Linux box or VPS. That is why a Windows machine doesn't offer **Make host**.

After updating the server to a version with new messages, restart it there: `gentle-shell-server install` restarts the service. It brings its sessions back with their conversations; what was running in them at that moment is interrupted.

## From a terminal

The server's sessions without the app, on the machine itself or over SSH:

```sh
gentle-shell-server list                    # ID, STATE, TITLE, CWD of this machine's sessions
gentle-shell-server list --json             # [{"id":"…","state":"idle","title":"…","cwd":"…"}]
gentle-shell-server rpc <id>                # one session in Pi's RPC protocol, on stdin and stdout
ssh host gentle-shell-server rpc <id>       # the same from another machine
```

`list` fails when no server runs (it never starts one); with none it prints `no sessions`, or `[]` with `--json`. `rpc` starts the server if needed and attaches to the session as one more client, beside any tab following it. It speaks Pi's RPC protocol (the JSONL of `gentle-shell --mode rpc`): each stdin line is a command and its `response` comes back with the command's own `id`; the agent's events go out as it writes them; the questions open when it attaches come first, as `extension_ui_request`, and an `extension_ui_response` answers one (the first answer from any client wins). It doesn't print the conversation: ask with `get_messages` or `get_state`. A line that isn't JSON gets Pi's parse error and the bridge goes on.

```text
> {"id":"a","type":"get_state"}
< {"id":"a","type":"response","command":"get_state","success":true,"data":{…}}
> {"type":"extension_ui_response","id":"q1","confirmed":true}
```

End of input (once the commands sent have their responses), and on Unix Ctrl+C or SIGTERM, detach and exit with 0: the agent runs on (on Windows Ctrl+C ends it at once, see the Windows notes above). If the session ends (closed, its agent stopped, the server stopped), `rpc` says so on stderr and exits with 1. It never starts an agent of its own and never opens the session's file. Not done: Gentle Shell using the server by itself, or the server opening terminal panes (tmux, herdr).

## Security in one table

| Question | Answer |
| --- | --- |
| What listens on the network? | Over SSH, only sshd. With `--tailnet`, the server on its Tailscale addresses only. Phone access listens on loopback only; `tailscale serve` puts it on the tailnet. With Remote access on, the server's pairing host, on the address and port set in that machine's app (it keeps listening after the app quits). |
| Who can connect? | Phone access: the host's owner in Tailscale, through `tailscale serve` (its `Tailscale-User-Login`). SSH: whoever sshd admits. Tailscale: the machine's owner (by `tailscale whois`); with `--tailnet-allow-identified` anyone Tailscale identifies, who can read the machine list but not change it or the host. Pairing host: devices that paired with a one-time code, confirmed by the owner on that machine, and whose key it still lists; they can't change pairing, choose how an agent starts, or stop the server. |
| Locally, on the server's machine? | Unix: a socket in a 0700 folder. Windows: `127.0.0.1` plus a 256-bit token in the account's `%LOCALAPPDATA%`, compared in constant time. |
| What can a client do? | What the person could do at that machine's own app: run prompts, answer questions, open and close sessions, list folders. Nothing an account there couldn't. |
| Encryption | SSH, WireGuard (Tailscale), or TLS with a pinned key (pairing host). |

More in [`security.md`](security.md).
