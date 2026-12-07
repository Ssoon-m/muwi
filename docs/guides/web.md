# Using muwi in the browser

`muwi web` shows the task list and graph in your browser. You don't need Herdr or Orca: work in any terminal, with any AI tool that has a muwi connector, and watch the graph in a browser tab. Apps with a built-in browser panel, such as [T3 Code](https://t3.codes), can show it next to the chat.

## What you need

| Item | Requirement |
| --- | --- |
| Node | 24 or later, with npm |
| Browser | Any current browser |
| AI tool | Any tool muwi has a connector for (`muwi setup --tools` lists them) |

## Install

The web view comes with every package that has a graph. If you already use `@muwi/herdr-app` or `@muwi/orca-app`, you have it: skip to [Open the graph](#open-the-graph).

Without Herdr or Orca, install `@muwi/web`:

```sh
npm i -g @muwi/web
muwi-web setup --all        # or --tool <tool> for a single AI tool
```

The package's command is `muwi-web`, so it does not collide with `muwi` from the Herdr package. Setup also installs `~/.local/bin/muwi`. From then on, use `muwi` like everywhere else. If `~/.local/bin` is not on your `PATH`, setup tells you what to add.

| Package | What it adds |
| --- | --- |
| `@muwi/web` | Everything in `@muwi/core`, plus `muwi web` |
| `@muwi/herdr-app`, `@muwi/orca-app` | The app's graph, plus `muwi web` |

## Open the graph

```sh
muwi web
```

The first time, muwi starts a small server in the background and opens the address in your default browser. The server keeps running after you close the terminal. Running `muwi web` again reuses it.

| Command | What it does |
| --- | --- |
| `muwi web` | Starts the server if it isn't running and opens the graph in your browser |
| `muwi web --no-open` | Same, but only prints the address |
| `muwi web --status` | Tells you whether the server is running, and its address |
| `muwi web stop` | Stops the server |

The address looks like `http://127.0.0.1:7387/?t=…`. The port and the token stay the same when the server restarts, so you can bookmark the address or keep it open in a panel. The server writes them to `~/.muwi/.web.json`, readable only by you.

- **Updates.** Within two or three minutes of `muwi update`, the server restarts itself with the new version on the same address, even if the port it first wanted has become free in the meantime. Open pages reload themselves. It does the same when you go back to an older version. The server reads its page files when it starts, so until it restarts it keeps serving its own version's page. If the new version fails to start, the old one keeps running and tries again after 2 and then 4 minutes; after three failures it stops trying, and the next `muwi web` tries the new version (see below). Each move and failure leaves a line in `~/.muwi/.web.log`. This works when the package was installed with npm (`muwi update` uses npm). Package managers that put the version in the install path (pnpm) leave the old files in place until they remove them; the server then stops, and `muwi web` starts the new version. If you installed both `@muwi/herdr-app` and `@muwi/orca-app`, `muwi update` updates both. If you update only one of them with npm, run that package's setup once (`muwi setup` for Herdr, `muwi-orca setup` for Orca): `~/.local/bin/muwi` and the hooks run on the core of the package that setup put first, and an older core doesn't know `muwi web`.
- **`muwi web` after an update.** If the running server is an older version from the same package, `muwi web` leaves it running, gives you its address, and tells you when the server moves to the new version (within two or three minutes, or a few minutes if the new version failed to start and the server waits before trying again). If that server already gave up moving to this version, `muwi web` first checks that this version's server starts, with the Node that runs `muwi web`, and only then replaces the old one on the same address. If it still doesn't start, `muwi web` leaves the old server running and tells you why. If it runs from another package (you installed both and updated only this one, or pnpm installed the new version in a new folder), `muwi web` replaces it with this package's server on the same address; if that server doesn't start, `muwi web` starts the previous one again and tells you why. If the package the server runs from was removed, `muwi web` starts a new one. If you run `muwi web`, `muwi web --status` or `muwi web stop` while the server is moving to the new version, the command says so and waits for it to finish (up to about a minute).
- **Port.** If another program uses port 7387, or your computer doesn't let muwi use it (on Linux, ports below 1024 need root; on Windows, Hyper-V, WSL or Docker can reserve ranges of ports), the server picks a free port and keeps it while it runs, including when it updates itself. `muwi web` and `muwi web --status` tell you when the address differs from the one you wanted. After `muwi web stop`, or a restart of your computer, the next `muwi web` goes back to the port you wanted (7387, or the one you chose with `MUWI_WEB_PORT`) and prints the address. To keep the free port instead, run `MUWI_WEB_PORT=<that port> muwi web` once. If you keep records in more than one folder (`MUWI_DIR`), give each folder's server its own port with `MUWI_WEB_PORT`: otherwise whichever starts first takes 7387, and the browser keeps one set of page settings (pins, the task you were viewing) per address.
- **Choosing the port.** Run `MUWI_WEB_PORT=<port> muwi web` with a port from 1 to 65535 (0 picks any free port). If that port is in use or can't be used, `muwi web` says which instead of picking another one, and leaves the running server as it is. The server keeps the port from then on.
- **Log.** The server writes what it does to `~/.muwi/.web.log`, one line per event with the time it happened. When the log grows past 1 MB, the next time `muwi web` starts the server it moves the log to `~/.muwi/.web.log.1` and starts a new one. A server that keeps running (it restarts itself on updates without `muwi web`) empties the log in place when it passes 1 MB, without keeping the old lines.
- **Hidden tabs.** A tab you aren't looking at stops listening for changes, reads the records at most every 15 seconds (browsers may slow this to once a minute for a tab hidden for a long time), and reads them again when you come back to it. Browsers allow only six open connections to one address, so tabs that all listen at once would stop each other from loading.

## What the page shows

The page draws the same task list and graph as the Herdr app, side by side ([the graph screen](../reference/graph.md)). It redraws whenever a record in `~/.muwi` changes. The timeline, node details, pins and the urgency order all work. Pins and the task you are viewing are kept in the browser for the page's address, so every tab with the same address shares them. If the server runs on another port for a while, the page at that address starts without them. The colors follow the browser's light or dark mode.

A browser can't reach your terminals, so a few things work differently:

- **The page doesn't follow your terminal.** There is no keyboard focus to follow. Click a task in the list to view it.
- **Buttons that go to a terminal can't.** The page tells you to go to that session in the app it runs in.
- **Continue copies the command.** Instead of opening a terminal tab, the page copies the command that resumes the conversation (`cd <folder> && <tool> …`). Paste it into a terminal. On Windows, the command is for Command Prompt (`cd /d …`); PowerShell can't run it.
- **Live session status comes from your terminal app.** If `@muwi/herdr-app` or `@muwi/orca-app` is installed, the page shows the same task states as the app (the server asks with `muwi board --terminals`). The page reads them when a record changes and every 15 seconds, so a change only the terminal sees (a session that closed without a hook) can take up to 15 seconds to show. With `@muwi/web` alone, muwi learns that a session has ended only from the AI tool's hooks. Today only the Claude Code connector reports that ([limits](../reference/limits.md)).
- **Only tasks are listed.** The app also lists open sessions that work without a plan, and marks the terminal that waits for your input. The page can't see terminals, so it shows neither. A task whose session waits for your input still moves to Needs you when muwi can tell, as in the app.

## Security

The server is for you, on a computer only you use:

- It listens on `127.0.0.1` only. Other computers on your network can't connect.
- The page and your records need the token from the address. The page sends it in a header (the live-update stream, which can't send headers, sends it in the address), and the token is compared in constant time. The page's code (the same files as in the npm package) is served without the token.
- It only answers requests addressed to this computer's own names (`127.0.0.1`, `localhost` or `[::1]`) on its port, and refuses calls from other sites (Host and Origin checks). A web page you visit can't use the server, even with DNS tricks. Use `127.0.0.1` in the address, not `localhost`: `localhost` can lead to another program listening on the IPv6 address `::1`.
- It runs one program, `~/.local/bin/muwi` (the command setup installed; if another program has that name, `muwi web` doesn't start, and a running server stops instead of running it), and only the commands the graph uses: `board`, `title`, `archive`, `unarchive`, `delete`, `restore` and `viewed`. Even with the token, nobody can run `setup`, `update`, `run` or anything else through it.
- The page is sent with a strict Content Security Policy and without a referrer, so the token doesn't leak to other sites.
- The server runs in your home folder, without the terminal or AI session it was started from.

Don't use the web view on a computer that other people log in to. While your server isn't running (after a restart, or while it updates), another user could take its port, and an open page would send them the token when it reconnects. `muwi web`, `muwi web --status` and `muwi web stop` also send the token to whatever answers on that port when they look for your server. They only stop a process that your server recorded as itself in `~/.muwi/.web.json`, never one that a program answering on the port names. When `muwi web` opens your browser, the address with the token is also briefly visible in the process list.

Anyone who can read your home folder can read the token, as with your other files. The token is also in your browser history. If you want a new one, stop the server, delete `~/.muwi/.web.json` and run `muwi web` again. A web page you visit can't read the token, but it can tell that a muwi server is running on a port, by loading one of the page's files.

## On another computer (SSH)

The server only listens on the computer it runs on. To see the graph of a remote computer, forward the port over SSH. Use the same port number on both ends: the server only answers requests addressed to its own port.

```sh
ssh -L 7387:127.0.0.1:7387 my-server
my-server$ muwi web --no-open        # prints the address
```

Open the printed address in your local browser.

## In T3 Code

[T3 Code](https://t3.codes) runs Claude threads through Claude Code with your own Claude Code settings, so the muwi connector you set up for Claude Code works there: a T3 thread gets the muwi instructions when it starts, reads the muwi skill, writes its plan and progress with `muwi`, and its turns are recorded like a terminal session's. T3 Code finds `muwi` through your login shell, so this works when you open T3 Code from the Dock or Finder. Codex threads in T3 Code haven't been checked yet.

Open the graph in T3 Code's browser panel:

1. Run `muwi web --no-open` in a terminal and copy the address.
2. Open the browser panel in T3 Code and paste the address.

The server doesn't start by itself after you restart the computer. A panel that opens while the server is down shows the browser's own error page, which doesn't load again by itself: run `muwi web --no-open`, then reload the panel.

How T3 threads look in the graph:

- **No terminal.** A T3 thread is a session without a terminal, like an Orca chat session. muwi treats it as open while its agent process runs, and shows its state from the hooks: working while it has the turn, stopped when the turn ends.
- **Continue opens a terminal session.** **Continue** copies a command that resumes the conversation with the AI tool in a terminal, not in T3 Code.
- **`muwi run` can't open a T3 thread.** New sessions open in Herdr or Orca terminals only.
- **Start T3 Code outside your terminal app.** If you run the `t3` command (its server) inside a Herdr or Orca terminal, its threads inherit that terminal, and muwi takes them for sessions in that terminal. The desktop app opened from the Dock or Finder doesn't have this problem.

## Remove

```sh
muwi setup --remove      # the server stops on its own within a minute
npm rm -g @muwi/web
```

Your records in `~/.muwi/` stay.

If you installed both `@muwi/herdr-app` and `@muwi/orca-app` and remove one of them, run the other one's setup again (`muwi setup` or `muwi-orca setup`). Until then, `~/.local/bin/muwi` and the hooks run on the other package's core, and its app view brings its own copy of the web view, so `muwi web` keeps working as long as that package is a version with the web view. If the server was running from the package you removed, it stops on its own within two minutes, and the next `muwi web` starts it again from the other package. The address stays the same, unless the server had moved off 7387 because another program used it and 7387 is free again; then `muwi web` prints the new address.

## Troubleshooting

| What you see | What to do |
| --- | --- |
| `muwi web` says it couldn't start the server | Read `~/.muwi/.web.log`. If it says the port is in use or can't be used, choose another port with `MUWI_WEB_PORT` |
| `muwi web` says it can't read `~/.muwi/.web.json` just now | Another program (often antivirus or file indexing) is holding the file. Wait a moment and run the command again. muwi doesn't make a new token in the meantime, so your bookmarked address stays the same |
| The page stays blank | The page's files didn't arrive, for example because you reloaded it just as the server restarted. The page reloads by itself when the server answers again. If it stays blank, run `muwi web --status`, start the server with `muwi web` if it isn't running, then reload the page |
| `muwi web stop`, `muwi web` or `muwi web --status` says the server isn't answering | The server process is stuck or very slow (for example while the computer swaps heavily). `muwi web stop` asked it to stop, and it stops by itself when it runs again. `muwi web` doesn't start a second server meanwhile, also after `muwi web stop`, because that one would take another port and change the address. Wait a moment and run the command again. If it stays, check that the process with that pid is the muwi web server (its command line has `@muwi/web` or `packages/web` and `server`), end it, then run `muwi web` |
| `muwi web` says the port you chose is held by a web view server that is stopping | A server that was asked to stop still holds the port. It lets go within a minute; run the command again then |
| The page says `muwi couldn't start the task graph` | The page reloads by itself when the server answers again (for example after it restarts or moves to a new version). If it stays, run `muwi web --status`, start the server with `muwi web` if it isn't running, then reload the page |
| The browser (or an app's browser panel) says it can't connect | The server isn't running, for example after a restart of your computer: the server doesn't start by itself when you log in. Run `muwi web`, then reload the page. Some browsers reload by themselves once the server is up; an app's browser panel may not |
| `muwi web` says it can't use its usual port and runs on another one | Another program had the port when the server started. Addresses with the usual port don't open meanwhile. Stop that program, then run `muwi web stop` and `muwi web` |
| The page says `muwi is newer than this view` | `muwi` was updated, but the page server still runs the previous version (for example because the new version didn't start, or you updated another package). Run `muwi web`: it says when the server moves to the new version or why it can't, and the page reloads once it moves |
| `muwi web` asks you to run setup first | The page reads records through `~/.local/bin/muwi`, which setup installs. Run `muwi-web setup` (or `muwi setup`, `muwi-orca setup`) |
| The page says it needs the address that `muwi web` printed | The address is missing the token, or the token changed. Run `muwi web --status` and use the address it prints |
| The page says `muwi web only answers on 127.0.0.1` | Open the address with `127.0.0.1`, on the server's port. Over SSH, forward the same port number |
| The page stays on an old version after an update | Read `~/.muwi/.web.log`. If the new version failed to start three times, fix what the log says (for example, use the Node version the new version needs), then run `muwi web` |
| `muwi web` says `~/.local/bin/muwi` isn't the file setup installed | Another program uses that name, so setup left it alone. Move or rename that program, then run setup again |
| The list stays empty | The page reads records through `~/.local/bin/muwi`. Run `muwi setup` again, then run `~/.local/bin/muwi board` in a terminal to see the error |
| `muwi web` is an unknown command | Your package is older than the web view. Run `muwi update`, or install `@muwi/web` and run `muwi-web setup`. The Herdr and Orca packages bring the web view with them, so after an update it works through any `muwi` command, including `~/.local/bin/muwi`. If you have both the Herdr and Orca packages and updated only one with npm, run that package's setup (`muwi setup` or `muwi-orca setup`) |
| On Windows, renaming a task fails | The page runs `muwi.cmd` through Command Prompt, which can't be given `& \| < > ^ % ! "` or a line break. Leave those characters out of the title |
| On Windows, the list stays empty and the folder of Node or of the muwi package has letters outside English (for example Korean) in its path | The page runs `muwi.cmd` through Command Prompt, which reads the file in your system's code page. `muwi setup` writes paths under your user folder through `%USERPROFILE%`, `%APPDATA%` and `%LOCALAPPDATA%`, so a user folder named in any language works, but other folders can still be missed. Run `muwi board` in Command Prompt to see the error, and keep Node and the muwi package in folders with English names. muwi hasn't been checked on such a system yet |
| On Windows, the server stops when the program you ran `muwi web` in finishes | Some programs end everything they started when they finish (for example a CI job, or some AI tools' shell). Run `muwi web` in a terminal window |
