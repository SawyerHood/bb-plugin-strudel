---
name: strudel
description: Write and edit Strudel live-coding music in the user's song library. Use whenever the task involves Strudel, TidalCycles-style patterns, "the song", a .str file, making a beat/track/loop, changing a bassline or drums, or adding sample banks — the user hears edits immediately because the REPL panel hot-reloads the file.
---

# Strudel songs

Strudel is a JavaScript live-coding language for music (the browser port of
TidalCycles). The user keeps songs in a BB library that is open in the Strudel
panel; **saving a song file makes it reload and play in their speakers within
about a second**, so treat every edit as something they will hear right away.

## Working on a song

1. Find the library: `bb strudel dir`
   - It prints the songs directory, the samples directory, and whether those
     paths are local to this machine.
   - `access: these paths are local` → edit the files with your normal Read /
     Edit / Write tools. Prefer this: it is faster and gives you real diffs.
   - `access: NOT local to this machine` → the library lives on another BB
     machine. Use `bb strudel show <name>` and
     `bb strudel write <name> --file <path>` instead; ordinary file tools would
     silently touch the wrong host.
2. `bb strudel list` shows the songs. `bb strudel new <name>` creates one.
3. Edit the file. Save. That is the whole loop — do not ask the user to reload.
4. `bb strudel play <name>` starts it in their open panel; `bb strudel stop`
   stops it. Only reach for these when they asked you to start or stop
   something; an edit alone already reloads.

Keep the file playable at every save. A syntax error stops the sound, so make
one coherent change at a time rather than leaving the file half-rewritten.

## The language

A pattern is a function of time, repeating every cycle. `setcpm(120/4)` sets
cycles per minute — with `/4` a cycle is one bar of 4/4 at 120bpm.

### Mini-notation (inside the string)

| Syntax | Meaning |
| --- | --- |
| `"bd sd"` | two events, half a cycle each |
| `"bd [sd cp]"` | `[]` subdivides one step |
| `"bd*2"` / `"bd/2"` | speed a step up / stretch it over 2 cycles |
| `"<a b c>"` | one per cycle, in turn |
| `"bd, hh*8"` | `,` stacks layers in one string |
| `"bd@3 sd"` | `@` gives a step relative length |
| `"bd!3 sd"` | `!` repeats a step |
| `"bd?"` / `"bd?0.3"` | randomly drop the event (default 50%) |
| `"~"` | a rest |
| `"bd(3,8)"` | Euclidean rhythm — 3 hits spread over 8 |
| `"bd(3,8,2)"` | …rotated by 2 |
| `"[bd|sd|cp]"` | pick one at random per cycle |
| `"c4 .. c5"` | a range (also `"0 .. 7"`) |

### Sound

```javascript
s("bd sd hh")                    // sample banks
s("bd sd").bank("RolandTR909")   // pick a drum machine
note("c a f e").s("piano")       // pitched sample/synth
n("0 2 4").scale("c4:minor")     // scale degrees
s("sawtooth").note("c2")         // synths: sine triangle sawtooth square, plus zzfx/soundfonts
```

Useful built-in banks: `bd sd hh oh cp rim lt mt ht cr rd` (drums), `piano`,
`casio`, `metal`, `jazz`, `east`, `space`, `numbers`, plus drum machines
selected with `.bank("RolandTR808")`, `.bank("RolandTR909")`,
`.bank("AkaiLinn")`, `.bank("ViscoSpaceDrum")`, and friends.

### Shaping a sound

```javascript
.gain(0.8) .pan(sine) .speed(2) .clip(1)
.lpf(800) .hpf(200) .lpq(8) .vowel("<a e i>")
.attack(.01) .decay(.1) .sustain(.4) .release(.2)
.room(0.4) .roomsize(3) .delay(0.5) .delaytime(.125) .delayfeedback(.7)
.crush(4) .distort(2) .coarse(4) .phaser(2)
.begin(0.2) .end(0.8) .loopAt(2) .chop(4) .striate(8)
```

### Structure and transformation

```javascript
.slow(2) .fast(2) .rev() .palindrome() .iter(4) .ply(2) .segment(8)
.every(4, fast(2)) .whenmod(8, 6, rev) .firstOf(4, x => x.speed(2))
.sometimes(rev) .sometimesBy(0.3, add(note(12))) .someCyclesBy(.5, fast(2))
.off(0.125, add(note(7))) .superimpose(fast(2)) .jux(rev) .juxBy(0.5, rev)
.chunk(4, fast(2)) .mask("1 0 1 1") .struct("x ~ x x") .euclid(3, 8)
.add(note(12)) .sub(n(2)) .range(200, 2000) .arp("up down")
stack(a, b, c) cat(a, b) seq(a, b) silence
```

### Signals and randomness

`sine cosine saw isaw tri square perlin rand irand(n) run(n)` — continuous
patterns. Shape them with `.range(lo, hi)`, `.slow(n)`, `.segment(n)`:

```javascript
.lpf(sine.range(300, 3000).slow(8))
.pan(perlin.slow(4))
n(irand(8).segment(4)).scale("d3:dorian")
```

### Multiple parts

Label independent tracks with `$:` — each is its own pattern:

```javascript
setcpm(110/4)

$: s("bd*2, ~ cp").bank("RolandTR909").gain(0.9)
$: s("hh*8?").gain(0.5).pan(sine)
$: note("<c2 eb2 g2 bb1>(3,8)").s("sawtooth").lpf(sine.range(200,1800).slow(8))
$: n("0 .. 7").scale("c4:minor").s("piano").off(.125, add(note(12))).room(.4)
```

`_$:` mutes a track. `hush()` stops everything.

## Samples

The user drops audio into the samples directory, one folder per bank:

```
<library>/samples/<bank>/<file>.wav
```

The panel registers every bank automatically, so a folder named `mykicks`
plays as `s("mykicks")`, and files inside it are selectable by index:
`s("mykicks:0 mykicks:2")`. `bb strudel samples` lists what is available. Loose
files directly in `samples/` become a bank named after the file.

You do **not** need `await samples(...)` in a song for library banks — the
panel has already loaded them. Only use `samples("github:user/repo")` when
pulling in something from outside the library.

## Style notes

- Start from what is already in the file; the user is usually iterating, not
  restarting. Keep their track labels and structure.
- Prefer musical edits over long ones: change a filter sweep, swap a bank, add
  a counter-rhythm. Small diffs are easier for them to hear and undo.
- Comment sparingly, the way a musician would (`// dub delay on the chords`).
- `setcpm` belongs once at the top.
- If asked to make something "generative", reach for `sometimesBy`, `irand`,
  `perlin`, `degradeBy`, and `<>` alternation rather than long literal
  sequences.
