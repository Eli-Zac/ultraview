# Ultraview

An all-in-one dashboard for Claude Code. Ultraview keeps panes beside the
chat for the things worth watching while Claude works, and serves the same
dashboard as a web page you can open in a browser on this computer, or from
your phone or another device on your network.

![Ultraview](server/public/icon.svg)

## What it shows

| Part | In the terminal | On the web page |
| --- | --- | --- |
| **Statistics** | A live particle stream of each request's tokens, the session's totals by kind, context window fill, per-request sparklines, rate, estimated cost and today's total | Boxes of big, rolling numbers (tokens, cost, cache hit, context fill) with graphs |
| **Accounts** | The Claude accounts the `cswap` command line tool switches between, their 5-hour and weekly usage against your switch lines, with switch, best, next and auto | The same, with the same buttons |
| **Agents** | A card per subagent: its model, tokens, tools and a live, scrollable log of what it is doing | A tab per agent, the main session first, each log laid out like the terminal, and a message box with `/` command completion |
| **Builds** | Cargo builds Claude runs, with a progress bar, what is compiling, the log's end and your average build time (Android builds in one half, desktop builds in the other) | The same |
| **Diff** | Claude Code's own diff view | Every changed file in the working copy, with its patch |

The status line shows the session's token count and context fill. Ultraview
can carry over the figures of the `token-visualiser` mod when it finds them.

## Install

At the prompt of a Claude Code terminal session:

```
/plugin install ultraview --marketplace Eli-Zac/ultraview
```

Answer `y` to add the marketplace, then pick a scope (user is first).

From a shell:

```
claude plugin install ultraview --marketplace Eli-Zac/ultraview
```

In the desktop app, where `/plugin` does not run: click + next to the prompt
box, then Plugins, Add marketplace with `Eli-Zac/ultraview`, then Add plugin.

The web page needs [Node.js](https://nodejs.org) on the `PATH`. The Accounts
part needs `cswap`; without it, that part says so and the rest works.

## Use

| Command | Does |
| --- | --- |
| `/ultraview` | Opens the control pane: the web page's address, its settings, and buttons for every other pane |
| `/ultraview tokens`, `accounts`, `agents`, `builds` | Opens that pane |
| `/ultraview open` | Opens the dashboard in your browser |
| `/ultraview start`, `stop` | Serves the web page, or stops |
| `/ultraview expose on`, `off` | Opens the web page to your network, or keeps it to this computer |
| `/ultraview https on`, `off` | Serves the web page over HTTPS with a certificate of its own |
| `/ultraview pin 1234`, `pin off` | Sets the PIN other devices are asked for, or clears it |
| `/ultraview allow 192.168.1.20`, `deny …` | Lets only these addresses in (an IPv4 range like `192.168.1.0/24` works too) |

The Agents pane opens by itself when a subagent starts, and the Builds pane
when a build does.

## On the web page

- **Message box.** Under the agents. Enter sends, Shift+Enter starts a new
  line, and the box grows as you type. On the main tab, `/` completes Claude
  Code's commands.
- **Pictures.** Paste one with Ctrl+V, or Alt+V to read the clipboard. It
  goes to Claude as a file path to open. An `[Image #n]` in a message shows
  the picture when hovered, and opens a gallery of that message's pictures
  when clicked.
- **Voice.** The `mic` button dictates into the box using the browser's own
  speech recognition (Chrome or Edge; it sends audio to the browser maker's
  service, and Brave has none). A browser allows the microphone only on a
  secure page: `localhost` on this computer, or HTTPS.
- **Sounds and spoken alerts.** Settings, in the top bar, switches sounds and
  a spoken line on or off, sets the volume and picks which events sound:
  finished task, needs attention, usage running low, usage limit reached, API
  error, sub-agent finished or stopped, build finished or failed. They are
  kept per browser and play on whichever screen shows the dashboard.
  Settings also picks the microphone.

## The web page and your network

The web page starts with the session at `http://localhost:4777` (or the next
free port, when several sessions run) and is only reachable from this
computer. Turn **expose to network** on in the control pane to open it from
your phone; your system may ask whether Node.js may accept connections.

On the network, the page can do what the panes do: switch accounts and send
messages to agents. So when it is exposed:

- **Set a PIN.** Every device but this computer is asked for it once. The
  sign-in lasts until the PIN changes, which signs every device out. Five
  wrong tries in ten minutes lock that address out for a while. The PIN is
  kept in plain text in the mod's local store, so it keeps people out of the
  page, not off your disk.
- **Or allow only some addresses.** With an allowed list, any other address
  is turned away before it is asked for anything.
- The control pane warns you while the page is exposed with neither.

The page answers only to this computer's own names and addresses, so another
web site cannot reach it through your browser, and it takes actions only from
its own page.

**HTTPS.** By default the page speaks plain HTTP: use it on networks you
trust. With `https on`, Ultraview makes a self-signed certificate for this
computer's names and addresses, keeps it in the plugin's data folder (valid a
year, made again before it runs out or when the computer's addresses change)
and serves over it. Each device shows a certificate warning once; the control
pane shows the certificate's fingerprint so you can check it. The microphone
works on any device once it has accepted the certificate.

## How it works

The mod runs inside Claude Code. It starts `server/server.js` with Node.js
and talks to it over its pipes: the mod sends the dashboard's state a few
times a second while a page is open (only the parts that changed), and the
server sends back what people do on the page. The server stops with the
session.

## Develop

```
claude --plugin-dir path/to/ultraview
claude plugin validate path/to/ultraview
```

`tsconfig.json` extends the type files Claude Code writes into
`.claude-plugin/types/` when it loads the mod, so `tsc -p path/to/ultraview`
type-checks after the mod has loaded once.

## License

MIT
