# Using muwi in Orca

[Orca](https://orca.dev) gets the same task list and graph as the Herdr app, as a panel in Orca's right sidebar. `muwi run` opens new sessions in Orca terminals, and muwi knows which sessions are still alive and what their agents are doing.

## What you need

| Item | Requirement |
| --- | --- |
| Orca | 1.4.276 or later, running when you run setup |
| Node | 24 or later, with npm |
| AI tool | Any tool muwi has a connector for (`muwi setup --tools` lists them) |

## Install

```sh
npm i -g @muwi/orca-app
muwi-orca setup --all       # or --tool <tool> for a single AI tool
```

The package's command is `muwi-orca`, so it does not collide with `muwi` from the Herdr packages. Setup also installs `~/.local/bin/muwi`. From then on, use `muwi` like everywhere else, as you and your AI already do. If `~/.local/bin` is not on your `PATH`, setup tells you what to add.

| Package | What it adds |
| --- | --- |
| `@muwi/orca-app` | Everything in `@muwi/orca`, plus the graph panel in Orca |
| `@muwi/orca` | Everything in `@muwi/core`, plus new sessions in Orca terminals (`muwi run`) and live session status. Use it if you don't want the panel |

### Approve the panel once

Setup copies the panel into `~/.muwi/.orca-plugin` and asks Orca to load it. The first time, Orca asks for approval, because the panel runs a small Node.js worker under your account. The worker:

- runs two programs: `~/.local/bin/muwi` (the only command the panel can ask for) and Orca's own CLI, to read terminal status and to open terminals.
- watches `~/.muwi` so the panel redraws when a record changes.
- opens a new Orca terminal when you click **Continue**, and runs the command that the details pane shows there (the AI tool, with the arguments that resume the conversation).

Setup lists what Orca will allow and asks before approving. If you skip it, or run setup outside a terminal, setup prints the `orca plugin dev load … --approve …` command to approve it later. muwi never approves on your behalf.

Updates (`muwi update`) only replace the panel's files. Orca loads the new files without asking again, unless a new version needs a permission you have not approved yet.

## Open the panel

Click **muwi** in Orca's status bar, or the **Task graph** icon in the right sidebar. Give the sidebar some width: the graph sits beside the task list once there is room for both.

Everything in [the graph screen](../reference/graph.md) works the same way. The task list groups work by urgency. Unfinished work stays on the control-tower lanes whatever tab you are on. The work of the terminal you are in becomes `Viewing`. The timeline, node details and pins all work. A card or the header's terminal button takes you to that session's terminal. **Continue** opens a new Orca terminal tab in the work's folder.

## How it differs from the Herdr app

- **The panel lives in the right sidebar.** `muwi layout` and `muwi open` are Herdr-only commands, and there are no `Top · Bottom · Right` placement buttons.
- **Following your terminal is a guess.** Orca doesn't tell plugins which pane has keyboard focus. The panel uses the active pane of the tab you are looking at, checked every 2 seconds while the panel is visible. With several tab groups side by side, it follows the group whose active tab changed last. The panel stops checking while it is hidden.
- **`muwi run --show pane` moves keyboard focus.** Orca moves keyboard focus to a new split, and muwi cannot move it back. New tabs (`--show tab`) and sessions opened without `--show` stay out of your way.
- **New sessions need `sh`.** muwi writes what the new terminal should run into a short `sh` script and has your shell run it, so zsh, bash and fish all work as your login shell. The AI tool must be a command on `PATH`: `sh` doesn't know your shell's functions or aliases. If the tool isn't found, the new terminal says so and leaves you at a shell. Windows terminals in Orca have no `sh`, so `muwi run` and **Continue** don't work there yet.

## Herdr and Orca together

Install both packages and run each one's setup once:

```sh
npm i -g @muwi/herdr-app @muwi/orca-app
muwi setup --all
muwi-orca setup
```

Both apps are recorded in `~/.muwi/setup.json`, so every `muwi` command, hook and panel uses both:

- `muwi run` opens the new session in the app whose terminal you ran it from.
- Commands on an existing session (`muwi peek`, `tell`, `tidy`, `resume`) go to the app that session lives in.
- If one app is closed, muwi treats its sessions as unknown, not as closed.
- `muwi update` upgrades both packages to the same version. If you update one with npm yourself, update the other too, or run the updated package's setup (`muwi setup` or `muwi-orca setup`): `~/.local/bin/muwi` and the hooks run on the core of the package that setup put first.
- `~/.local/bin/muwi` and the AI-tool hooks know both packages' cores. If you remove one package, they keep running on the other one, and the next session start re-runs setup from it.

## Remove

```sh
muwi setup --remove      # unloads the panel from Orca and deletes ~/.muwi/.orca-plugin
npm rm -g @muwi/orca-app
```

You can also remove the panel from Orca's **Settings > Plugins**. Your records in `~/.muwi/` stay.

To remove only the Orca part and keep the Herdr app, unload the panel first (the Herdr package can't do it for you), then set up again from the Herdr package:

```sh
orca plugin dev unload ~/.muwi/.orca-plugin   # or remove it in Orca's Settings > Plugins
npm rm -g @muwi/orca-app
muwi setup --remove && muwi setup --all
```

## Troubleshooting

| What you see | What to do |
| --- | --- |
| Setup says it skipped the graph panel because Orca isn't there | Run `muwi-orca setup` in an Orca terminal: Orca tells it where its CLI is. Outside Orca, muwi looks for `orca` on `PATH` (`orca-ide` on Linux, because `orca` there can be the GNOME screen reader), and in `/Applications/Orca.app` or `~/Applications/Orca.app` on macOS |
| Setup couldn't tell Orca about the panel | Orca wasn't running. Start Orca and run `muwi-orca setup` again |
| Setup says plugins are turned off | Turn on plugins in Orca's **Settings > Plugins** and run `muwi-orca setup` again |
| No **Task graph** icon in the sidebar | The panel isn't approved yet. Run `muwi-orca setup` in a terminal and answer `y`, or run the approve command it printed |
| The panel stays empty | The panel reads records through `~/.local/bin/muwi`. Run `muwi-orca setup` again to recreate it, then run `~/.local/bin/muwi board` in a terminal to see the error |
