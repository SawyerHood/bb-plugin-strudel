# bb-plugin-strudel

Live-coded music in BB. A [Strudel](https://strudel.cc) REPL panel, a library of
songs and sample banks on a BB machine, and agents that edit songs while they
play.

[![License: AGPL v3](https://img.shields.io/badge/License-AGPL_v3-blue.svg)](LICENSE)

## What it does

- **A REPL panel** — Strudel's official `<strudel-editor>` (syntax highlighting,
  mini-notation feedback) with the song library on one side and the song's agent
  thread on the other. Follows the app's light/dark theme.
- **Hot reload** — anything that changes a song file on disk reloads it in the
  panel within about a second and re-evaluates it, so an agent's edit is audible
  immediately.
- **Sample banks** — drag audio onto the panel. Files land in
  `<library>/samples/<bank>/` and register live, playable as `s("bank")`.
- **Agents** — the `strudel` skill teaches the language and the workflow, and
  `bb strudel` gives agents the library from any machine. Song threads are filed
  under a "Strudel" section in the sidebar.

## Library layout

```
<library>/           # default ~/bb-strudel, configurable in settings
  songs/*.str        # one Strudel pattern per file
  samples/<bank>/*   # .wav .mp3 .ogg .flac .m4a .aac .aif .aiff .opus .webm
```

## CLI

```
bb strudel dir [--json]                 Where the library lives, and whether
                                        these paths are local to this machine
bb strudel list [--json]                List songs
bb strudel show <name>                  Print a song's code
bb strudel write <name> --file <path>   Replace a song from a file
bb strudel write <name> --code <text>   Replace a song inline
bb strudel new <name>                   Create a song
bb strudel rm <name>                    Delete a song
bb strudel play [name] / stop           Drive the open REPL panel
bb strudel samples [--json]             List sample banks
```

`bb strudel dir` reports whether the library is local to the invoking machine —
it compares a marker file's id rather than trusting the path, because two
machines can both have `~/bb-strudel`. When it is local, edit the files with
ordinary tools; when it is not, use `show`/`write`.

## Settings

| Setting | Default | Purpose |
| --- | --- | --- |
| Library directory | `~/bb-strudel` | Where songs and samples live |
| Library machine ID | *(the server)* | Which BB machine holds the library |
| Re-play on external edits | on | Restart playback when a song file changes |
| Project for agent threads | — | Where song threads are spawned |

## Development

The backend is dependency-free at runtime — a small Standard Schema
implementation in `lib/schema.ts` stands in for Zod — so a path install needs no
`node_modules` on the server to load `server.ts`. The frontend bundle is built
by `bb plugin build`, which does need dependencies installed.

```sh
npm install
npx tsc --noEmit          # typechecks server.ts and app.tsx
bb plugin build .
bb plugin install . --yes
```

When the BB server runs on a different machine from your checkout, the plugin
directory has to exist on the *server's* machine. `scripts/sync.sh` builds,
ships changed files there with `bb file write --host`, and reloads:

```sh
STRUDEL_HOST=host_xxxx STRUDEL_DEST=/path/on/server scripts/sync.sh
```

### Notes on the design

- The embedded editor is served from the plugin's own HTTP routes rather than a
  BB file preview. Previews carry `CSP: sandbox allow-scripts`, which puts the
  frame in an opaque origin — that breaks CORS for library samples and stops a
  Play click in the panel from unlocking the iframe's `AudioContext`.
- Sample uploads go over RPC as base64. BB's plugin HTTP layer only accepts
  `application/json` request bodies, so multipart is not an option.
- Saves use a compare-and-swap against the file's hash. If the file changed
  underneath the editor, disk wins and the buffer reloads, so an agent's write
  is never clobbered by a stale editor buffer.

## License

AGPL-3.0-or-later. See [LICENSE](LICENSE) and [NOTICE](NOTICE).

The plugin uses this license because [Strudel](https://codeberg.org/uzu/strudel)
is AGPL-3.0-or-later. The repository holds no Strudel source. The panel page
downloads the published `@strudel/repl` bundle at run time, caches it, and then
serves it into the page next to this plugin's own code (`lib/embed.ts`). Browser
code that combines that way is one work, so this plugin matches Strudel's terms.

Files under `components/ui/` derive from [shadcn/ui](https://ui.shadcn.com) and
the declarations under `types/` come from [BB](https://github.com/ymichael/bb).
Both are MIT. They stay MIT on their own, and they ship here inside a larger
AGPL work.

The source for anything a user reaches over a network lives in this repository:
<https://github.com/SawyerHood/bb-plugin-strudel>. That satisfies AGPL section
13. If you host a modified copy, publish your changes and point users to them.
