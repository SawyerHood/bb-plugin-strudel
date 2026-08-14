// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Sawyer Hood

// bb-plugin-strudel — live-coded music in BB.
//
// The plugin owns a library directory of Strudel songs and sample banks on a
// BB machine, serves an embedded Strudel REPL to the panel, watches the
// library so an agent's edit hot-reloads (and optionally restarts playback),
// and exposes `bb strudel` so agents can work with the same files.
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname } from "node:path";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { rpcContract } from "./lib/contract";
import {
  INDEX_HTML,
  bundlePathIn,
  ensureEmbedAssets,
  readCachedBundleSize,
} from "./lib/embed";
import {
  DEFAULT_SONG,
  type BankEntry,
  type LibraryTarget,
  type SongEntry,
  assertSafeName,
  assertSafeRelativePath,
  ensureLayout,
  extensionOf,
  joinPath,
  listBanks,
  listSongs,
  readSong,
  resolveSongFile,
  SAMPLE_EXTENSIONS,
  samplesDir,
  songsDir,
  stripExtension,
  writeSong,
} from "./lib/library";

export { rpcContract };

/** Identifies this library on disk so the CLI can tell hosts apart. */
const MARKER_FILE = ".bb-strudel-library";
/** Sidebar section every song thread is filed under. */
const SECTION_NAME = "Strudel";
const ACTIVE_POLL_MS = 1_000;
const LIBRARY_POLL_MS = 5_000;
const MAX_UPLOAD_BYTES = 12 * 1024 * 1024;

const HTTP_BASE = "/api/v1/plugins/strudel/http";
const EMBED_URL = `${HTTP_BASE}/embed`;
const SAMPLE_URL_PREFIX = `${HTTP_BASE}/sample?p=`;

const AUDIO_MIME: Record<string, string> = {
  ".wav": "audio/wav",
  ".mp3": "audio/mpeg",
  ".ogg": "audio/ogg",
  ".flac": "audio/flac",
  ".m4a": "audio/mp4",
  ".aac": "audio/aac",
  ".aif": "audio/aiff",
  ".aiff": "audio/aiff",
  ".opus": "audio/opus",
  ".webm": "audio/webm",
};

export default async function plugin(bb: BbPluginApi) {
  const settings = bb.settings.define({
    libraryDir: {
      type: "string",
      label: "Library directory",
      default: `${homedir()}/bb-strudel`,
    },
    libraryMachine: {
      type: "string",
      label: "Library machine ID",
      default: "",
    },
    autoPlay: {
      type: "boolean",
      label: "Re-play on external edits",
      default: true,
    },
    project: { type: "project", label: "Project for agent threads" },
  });

  // The plugin's own data directory, derived from the SQLite handle BB opened
  // for us. Server-local by definition, so node:fs is the right tool for it.
  const db = bb.storage.database();
  const webDir = joinPath(dirname(db.name), "web");

  let embedAssetsReady: Promise<void> | null = null;

  function ensureEmbedAssetsOnce(): Promise<void> {
    embedAssetsReady ??= ensureEmbedAssets(bb, webDir).then(() => undefined);
    return embedAssetsReady;
  }

  async function target(): Promise<LibraryTarget> {
    const values = await settings.get();
    const dir = values.libraryDir.trim() || `${homedir()}/bb-strudel`;
    const machine = values.libraryMachine.trim();
    return { hostId: machine === "" ? undefined : machine, dir };
  }

  async function machineName(hostId: string | undefined): Promise<string> {
    if (hostId === undefined) return "this BB server";
    try {
      const host = await bb.sdk.hosts.get({ hostId });
      return host.name ?? hostId;
    } catch {
      return hostId;
    }
  }

  /** A stable id written into the library so `bb strudel dir` can verify it. */
  async function libraryId(): Promise<string> {
    const existing = await bb.storage.kv.get<string>("library-id");
    if (existing) return existing;
    const id = `lib_${Math.random().toString(36).slice(2)}${Date.now().toString(36)}`;
    await bb.storage.kv.set("library-id", id);
    return id;
  }

  async function ensureLibrary(): Promise<LibraryTarget> {
    const resolved = await target();
    await ensureLayout(bb, resolved);
    const id = await libraryId();
    await bb.sdk.files
      .write({
        hostId: resolved.hostId,
        path: joinPath(resolved.dir, MARKER_FILE),
        rootPath: resolved.dir,
        content: `${id}\n`,
        createParents: true,
      })
      .catch(() => undefined);
    return resolved;
  }


  async function songThreads(): Promise<Record<string, string>> {
    const keys = await bb.storage.kv.list("song-thread:");
    const entries = await Promise.all(
      keys.map(async (key) => [key, await bb.storage.kv.get<string>(key)] as const),
    );
    const map: Record<string, string> = {};
    for (const [key, value] of entries) {
      if (typeof value === "string") map[key.slice("song-thread:".length)] = value;
    }
    return map;
  }

  async function overview() {
    const resolved = await target();
    const values = await settings.get();
    let songs: SongEntry[] = [];
    let banks: BankEntry[] = [];
    let error: string | null = null;
    try {
      await ensureLibrary();
      [songs, banks] = await Promise.all([listSongs(bb, resolved), listBanks(bb, resolved)]);
    } catch (failure) {
      error = failure instanceof Error ? failure.message : String(failure);
    }
    const threads = await songThreads();
    void ensureEmbedAssetsOnce();
    return {
      library: {
        dir: resolved.dir,
        songsDir: songsDir(resolved),
        samplesDir: samplesDir(resolved),
        machineId: resolved.hostId ?? null,
        machineName: await machineName(resolved.hostId),
        ready: error === null,
        error,
      },
      urls: { embedUrl: EMBED_URL, sampleBaseUrl: SAMPLE_URL_PREFIX },
      songs: songs.map((song) => ({
        name: song.name,
        file: song.file,
        sizeBytes: song.sizeBytes,
        modifiedAtMs: song.modifiedAtMs,
        threadId: threads[song.name] ?? null,
      })),
      banks,
      activeSong: (await bb.storage.kv.get<string>("active-song")) ?? null,
      autoPlay: values.autoPlay,
      defaultProjectId: values.project ?? null,
    };
  }

  bb.rpc.register(rpcContract, {
    overview: () => overview(),

    async readSong({ name }) {
      const resolved = await target();
      return readSong(bb, resolved, name);
    },

    async saveSong({ name, code, expectedSha256 }) {
      const resolved = await ensureLibrary();
      const result = await writeSong(bb, resolved, name, code, expectedSha256);
      if (result.outcome === "written") {
        // Record what we just wrote so the watcher does not replay our own
        // save back to the panel as an external edit.
        seen.set(name, result.sha256 ?? "");
      }
      return result;
    },

    async createSong({ name, code }) {
      const resolved = await ensureLibrary();
      const safe = assertSafeName(stripExtension(name), "song name");
      const existing = await resolveSongFile(bb, resolved, safe);
      if (existing.exists) throw new Error(`"${safe}" already exists.`);
      await writeSong(bb, resolved, safe, code ?? DEFAULT_SONG, null);
      bb.realtime.publish("library", { reason: "created", name: safe });
      return { name: safe };
    },

    async renameSong({ name, newName }) {
      const resolved = await target();
      const from = await resolveSongFile(bb, resolved, name);
      const safe = assertSafeName(stripExtension(newName), "song name");
      const to = await resolveSongFile(bb, resolved, safe);
      if (to.exists) throw new Error(`"${safe}" already exists.`);
      await bb.sdk.files.move({
        hostId: resolved.hostId,
        sourcePath: from.path,
        destinationPath: joinPath(songsDir(resolved), `${safe}${extensionOf(from.file)}`),
        rootPath: resolved.dir,
      });
      const thread = await bb.storage.kv.get<string>(`song-thread:${from.name}`);
      if (thread) {
        await bb.storage.kv.set(`song-thread:${safe}`, thread);
        await bb.storage.kv.delete(`song-thread:${from.name}`);
      }
      if ((await bb.storage.kv.get<string>("active-song")) === from.name) {
        await bb.storage.kv.set("active-song", safe);
      }
      bb.realtime.publish("library", { reason: "renamed", name: safe });
      return { name: safe };
    },

    async deleteSong({ name }) {
      const resolved = await target();
      const song = await resolveSongFile(bb, resolved, name);
      if (song.exists) {
        await bb.sdk.files.remove({
          hostId: resolved.hostId,
          path: song.path,
          rootPath: resolved.dir,
        });
      }
      await bb.storage.kv.delete(`song-thread:${song.name}`);
      seen.delete(song.name);
      bb.realtime.publish("library", { reason: "deleted", name: song.name });
      return { ok: true };
    },

    async setActiveSong({ name }) {
      if (name === null) await bb.storage.kv.delete("active-song");
      else await bb.storage.kv.set("active-song", assertSafeName(name, "song name"));
      return { ok: true };
    },

    async uploadSample({ bank, fileName, contentBase64 }) {
      const safeBank = assertSafeName(bank.trim() === "" ? "user" : bank, "bank name");
      const safeName = assertSafeName(
        fileName.replace(/[^A-Za-z0-9._ -]/g, "_"),
        "file name",
      );
      if (!(SAMPLE_EXTENSIONS as readonly string[]).includes(extensionOf(safeName))) {
        throw new Error(`"${fileName}" is not a supported audio format.`);
      }
      const bytes = Buffer.from(contentBase64, "base64");
      if (bytes.byteLength === 0) throw new Error(`"${fileName}" is empty.`);
      if (bytes.byteLength > MAX_UPLOAD_BYTES) {
        throw new Error(`"${fileName}" is larger than ${MAX_UPLOAD_BYTES / 1024 / 1024}MB.`);
      }
      const resolved = await ensureLibrary();
      const root = samplesDir(resolved);
      await bb.sdk.files.write({
        hostId: resolved.hostId,
        path: joinPath(root, safeBank, safeName),
        rootPath: root,
        content: bytes.toString("base64"),
        contentEncoding: "base64",
        createParents: true,
      });
      bb.log.info(`added sample ${safeBank}/${safeName} (${bytes.byteLength} bytes)`);
      bb.realtime.publish("library", { reason: "samples", name: safeBank });
      return { path: `${safeBank}/${safeName}` };
    },

    async deleteSample({ bank, file }) {
      const resolved = await target();
      const relative = file === undefined
        ? assertSafeName(bank, "bank name")
        : assertSafeRelativePath(`${bank}/${file}`);
      await bb.sdk.files.remove({
        hostId: resolved.hostId,
        path: joinPath(samplesDir(resolved), relative),
        rootPath: samplesDir(resolved),
        recursive: file === undefined,
      });
      bb.realtime.publish("library", { reason: "samples", name: bank });
      return { ok: true };
    },

    async promptSong({ name, prompt, projectId }) {
      const resolved = await target();
      const song = await resolveSongFile(bb, resolved, name);
      const existing = await bb.storage.kv.get<string>(`song-thread:${song.name}`);
      const text = prompt.trim();
      if (text.length === 0) throw new Error("The prompt is empty.");

      if (existing) {
        const alive = await bb.sdk.threads
          .get({ threadId: existing })
          .then((thread) => thread.archivedAt == null)
          .catch(() => false);
        if (alive) {
          await bb.sdk.threads.send({
            threadId: existing,
            mode: "auto",
            input: [{ type: "text", text, mentions: [] }],
          });
          return { threadId: existing, spawned: false };
        }
        await bb.storage.kv.delete(`song-thread:${song.name}`);
      }

      const project = projectId ?? (await settings.get()).project ?? (await firstProjectId());
      if (!project) {
        throw new Error("No project is available — pick one in the plugin settings.");
      }
      const thread = await bb.sdk.threads.spawn({
        projectId: project,
        environment: { type: "project-default" },
        title: `Strudel: ${song.name}`,
        prompt: [
          `You are working on the Strudel song "${song.name}".`,
          `File: ${song.path} (machine: ${await machineName(resolved.hostId)})`,
          "Use the `strudel` skill: edit the file and it hot-reloads in the user's REPL.",
          "",
          text,
        ].join("\n"),
      });
      await bb.storage.kv.set(`song-thread:${song.name}`, thread.id);
      const sectionId = await ensureSection();
      if (sectionId !== null) {
        await bb.sdk.threads
          .update({ threadId: thread.id, sectionId })
          .catch((error: unknown) =>
            bb.log.warn(`could not file the thread under "${SECTION_NAME}": ${String(error)}`),
          );
      }
      bb.realtime.publish("library", { reason: "thread", name: song.name });
      return { threadId: thread.id, spawned: true };
    },

    async unlinkThread({ name }) {
      await bb.storage.kv.delete(`song-thread:${assertSafeName(name, "song name")}`);
      bb.realtime.publish("library", { reason: "thread", name });
      return { ok: true };
    },

    async listProjects() {
      const projects = await bb.sdk.projects.list({ includePersonal: true });
      return { projects: projects.map((project) => ({ id: project.id, name: project.name })) };
    },
  });

  /**
   * The sidebar section song threads are filed under. The id is remembered
   * rather than the name, so renaming the section in the UI keeps working.
   */
  async function ensureSection(): Promise<string | null> {
    try {
      const sections = await bb.sdk.threadSections.list();
      const remembered = await bb.storage.kv.get<string>("section-id");
      if (remembered !== undefined && sections.some((entry) => entry.id === remembered)) {
        return remembered;
      }
      const existing = sections.find((entry) => entry.name === SECTION_NAME);
      const section = existing ?? (await bb.sdk.threadSections.create({ name: SECTION_NAME }));
      await bb.storage.kv.set("section-id", section.id);
      return section.id;
    } catch (error) {
      bb.log.warn(`could not resolve the "${SECTION_NAME}" section: ${String(error)}`);
      return null;
    }
  }

  async function firstProjectId(): Promise<string | null> {
    const projects = await bb.sdk.projects.list({ includePersonal: true });
    return projects[0]?.id ?? null;
  }

  // ------------------------------------------------------- the embedded page
  //
  // Served from the plugin rather than a BB file preview so the iframe stays
  // same-origin with the app: a Play click in the panel can then unlock the
  // AudioContext, and sample fetches are not cross-origin.

  bb.http.route("GET", "/embed", (context) => {
    void ensureEmbedAssetsOnce();
    return context.html(INDEX_HTML);
  });

  bb.http.route("GET", "/runtime.js", async (context) => {
    await ensureEmbedAssetsOnce();
    try {
      const bundle = await readFile(bundlePathIn(webDir));
      return new Response(bundle, {
        headers: {
          "content-type": "text/javascript; charset=utf-8",
          "cache-control": "public, max-age=86400, immutable",
        },
      });
    } catch {
      // The page falls back to unpkg when this 404s.
      return context.text("the Strudel bundle is not cached", 404);
    }
  });

  bb.http.route("GET", "/sample", async (context) => {
    const raw = context.req.query("p");
    if (raw === undefined) return context.text("missing ?p=", 400);
    let relative: string;
    try {
      relative = assertSafeRelativePath(raw);
    } catch (error) {
      return context.text(describeError(error), 400);
    }
    const resolved = await target();
    const root = samplesDir(resolved);
    try {
      const file = await bb.sdk.files.read({
        hostId: resolved.hostId,
        path: joinPath(root, relative),
        rootPath: root,
      });
      const bytes =
        file.contentEncoding === "base64"
          ? Buffer.from(file.content, "base64")
          : Buffer.from(file.content, "utf8");
      return new Response(bytes, {
        headers: {
          "content-type": AUDIO_MIME[extensionOf(relative)] ?? "application/octet-stream",
          "cache-control": "public, max-age=300",
        },
      });
    } catch {
      return context.text("no such sample", 404);
    }
  });

  // ---------------------------------------------------------------- watcher

  /** name → last hash this plugin knows about, so saves are not echoed back. */
  const seen = new Map<string, string>();
  let librarySignature = "";

  bb.background.service("library-watch", {
    async start(signal) {
      let sinceLibraryScan = 0;
      while (!signal.aborted) {
        try {
          const resolved = await target();
          const active = await bb.storage.kv.get<string>("active-song");
          if (active) {
            const song = await readSong(bb, resolved, active).catch(() => null);
            if (song && song.sha256 !== null) {
              const previous = seen.get(active);
              seen.set(active, song.sha256);
              if (previous !== undefined && previous !== song.sha256) {
                bb.realtime.publish("song", {
                  name: active,
                  code: song.code,
                  sha256: song.sha256,
                });
              }
            }
          }

          sinceLibraryScan += ACTIVE_POLL_MS;
          if (sinceLibraryScan >= LIBRARY_POLL_MS) {
            sinceLibraryScan = 0;
            const [songs, banks] = await Promise.all([
              listSongs(bb, resolved).catch(() => [] as SongEntry[]),
              listBanks(bb, resolved).catch(() => [] as BankEntry[]),
            ]);
            const signature = JSON.stringify([
              songs.map((song) => song.file),
              banks.map((entry) => [entry.name, entry.files]),
            ]);
            if (librarySignature !== "" && signature !== librarySignature) {
              bb.realtime.publish("library", { reason: "watch", name: null });
            }
            librarySignature = signature;
          }
        } catch (error) {
          bb.log.debug(`watch pass failed: ${String(error)}`);
        }
        await sleep(ACTIVE_POLL_MS, signal);
      }
    },
  });

  // -------------------------------------------------------------------- CLI

  bb.cli.register({
    name: "strudel",
    summary: "Live-coded Strudel songs and sample banks",
    commands: [
      { name: "dir", summary: "Show the library location", usage: "bb strudel dir [--json]" },
      { name: "list", summary: "List songs", usage: "bb strudel list [--json]" },
      { name: "show", summary: "Print a song's code", usage: "bb strudel show <name>" },
      {
        name: "write",
        summary: "Replace a song's code",
        usage: "bb strudel write <name> --file <path> | --code <text>",
      },
      { name: "new", summary: "Create a song", usage: "bb strudel new <name>" },
      { name: "rm", summary: "Delete a song", usage: "bb strudel rm <name>" },
      {
        name: "play",
        summary: "Play a song in the open REPL panel",
        usage: "bb strudel play [name]",
      },
      { name: "stop", summary: "Stop playback in the REPL panel", usage: "bb strudel stop" },
      { name: "samples", summary: "List sample banks", usage: "bb strudel samples [--json]" },
    ],
    async run(argv, ctx) {
      const flags = parseFlags(argv);
      const [command, ...rest] = flags.positional;
      const resolved = await target();
      const json = flags.bool("json");

      const output = (text: string, data: unknown) =>
        ({ exitCode: 0, stdout: json ? `${JSON.stringify(data, null, 2)}\n` : text });

      switch (command) {
        case undefined:
        case "help":
          return { exitCode: 0, stdout: CLI_HELP };

        case "dir": {
          await ensureLibrary();
          const invoker = await invokingHostId(ctx.threadId);
          const local = await isSameLibrary(invoker, resolved);
          const data = {
            dir: resolved.dir,
            songsDir: songsDir(resolved),
            samplesDir: samplesDir(resolved),
            machineId: resolved.hostId ?? null,
            machineName: await machineName(resolved.hostId),
            /** True when these paths are the same files on the invoking machine. */
            localToThisMachine: local,
          };
          return output(
            [
              `library:  ${data.dir}`,
              `songs:    ${data.songsDir}`,
              `samples:  ${data.samplesDir}`,
              `machine:  ${data.machineName}`,
              local
                ? "access:   these paths are local — edit the files directly."
                : "access:   NOT local to this machine — use `bb strudel show/write`.",
              "",
            ].join("\n"),
            data,
          );
        }

        case "list": {
          const songs = await listSongs(bb, resolved);
          const threads = await songThreads();
          const data = songs.map((song) => ({
            name: song.name,
            path: joinPath(songsDir(resolved), song.file),
            threadId: threads[song.name] ?? null,
          }));
          if (data.length === 0) {
            return output("No songs yet. Create one with `bb strudel new <name>`.\n", data);
          }
          return output(`${data.map((song) => `${song.name}\t${song.path}`).join("\n")}\n`, data);
        }

        case "show": {
          if (!rest[0]) return { exitCode: 1, stderr: "Usage: bb strudel show <name>\n" };
          const song = await readSong(bb, resolved, rest[0]);
          if (song.sha256 === null) {
            return { exitCode: 1, stderr: `No song named "${song.name}".\n` };
          }
          return output(song.code.endsWith("\n") ? song.code : `${song.code}\n`, song);
        }

        case "write": {
          if (!rest[0]) {
            return {
              exitCode: 1,
              stderr: "Usage: bb strudel write <name> --file <path> | --code <text>\n",
            };
          }
          const inline = flags.value("code");
          const from = flags.value("file");
          let code: string;
          if (inline !== undefined) {
            code = inline;
          } else if (from !== undefined) {
            // The CLI runs on the server, so the path names a file on the
            // machine that invoked it — read it back through that host.
            const hostId = await invokingHostId(ctx.threadId);
            const file = await bb.sdk.files.read({ hostId, path: absolutePath(from, ctx.cwd) });
            code =
              file.contentEncoding === "base64"
                ? Buffer.from(file.content, "base64").toString("utf8")
                : file.content;
          } else {
            return { exitCode: 1, stderr: "Pass --file <path> or --code <text>.\n" };
          }
          await ensureLibrary();
          const result = await writeSong(bb, resolved, rest[0], code);
          if (result.outcome === "conflict") {
            return { exitCode: 1, stderr: "The song changed underneath this write.\n" };
          }
          seen.set(stripExtension(rest[0]), result.sha256 ?? "");
          bb.realtime.publish("song", {
            name: stripExtension(rest[0]),
            code,
            sha256: result.sha256,
          });
          bb.realtime.publish("library", { reason: "cli-write", name: rest[0] });
          return output(`Wrote ${stripExtension(rest[0])}.\n`, { name: stripExtension(rest[0]) });
        }

        case "new": {
          if (!rest[0]) return { exitCode: 1, stderr: "Usage: bb strudel new <name>\n" };
          await ensureLibrary();
          const song = await resolveSongFile(bb, resolved, rest[0]);
          if (song.exists) return { exitCode: 1, stderr: `"${song.name}" already exists.\n` };
          await writeSong(bb, resolved, song.name, flags.value("code") ?? DEFAULT_SONG, null);
          bb.realtime.publish("library", { reason: "cli-new", name: song.name });
          return output(`Created ${song.path}\n`, { name: song.name, path: song.path });
        }

        case "rm": {
          if (!rest[0]) return { exitCode: 1, stderr: "Usage: bb strudel rm <name>\n" };
          const song = await resolveSongFile(bb, resolved, rest[0]);
          if (!song.exists) return { exitCode: 1, stderr: `No song named "${song.name}".\n` };
          await bb.sdk.files.remove({
            hostId: resolved.hostId,
            path: song.path,
            rootPath: resolved.dir,
          });
          await bb.storage.kv.delete(`song-thread:${song.name}`);
          bb.realtime.publish("library", { reason: "cli-rm", name: song.name });
          return output(`Deleted ${song.name}.\n`, { name: song.name });
        }

        case "play": {
          const name = rest[0]
            ? stripExtension(assertSafeName(rest[0], "song name"))
            : (await bb.storage.kv.get<string>("active-song")) ?? null;
          if (!name) return { exitCode: 1, stderr: "Usage: bb strudel play <name>\n" };
          const song = await resolveSongFile(bb, resolved, name);
          if (!song.exists) return { exitCode: 1, stderr: `No song named "${name}".\n` };
          await bb.storage.kv.set("active-song", name);
          bb.realtime.publish("transport", { action: "play", name });
          return output(`Playing ${name} in the open Strudel panel.\n`, { action: "play", name });
        }

        case "stop":
          bb.realtime.publish("transport", { action: "stop", name: null });
          return output("Stopped.\n", { action: "stop" });

        case "samples": {
          const banks = await listBanks(bb, resolved);
          if (banks.length === 0) {
            return output(
              `No sample banks yet. Drop audio files into ${samplesDir(resolved)}/<bank>/.\n`,
              banks,
            );
          }
          return output(
            `${banks
              .map((bank) => `${bank.name}\t${bank.files.length} file(s)`)
              .join("\n")}\n`,
            banks,
          );
        }

        default:
          return { exitCode: 1, stderr: `Unknown command "${command}".\n${CLI_HELP}` };
      }
    },
  });

  /** Resolves the machine a CLI caller is running on (undefined = server). */
  async function invokingHostId(threadId: string | undefined): Promise<string | undefined> {
    if (!threadId) return undefined;
    try {
      const thread = await bb.sdk.threads.get({ threadId });
      const environmentId = thread.environmentId;
      if (!environmentId) return undefined;
      const environment = await bb.sdk.environments.get({ environmentId });
      return environment.hostId ?? undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * True when the invoking machine can see the *same* library. Two machines can
   * both have ~/bb-strudel, so this compares the marker file's id rather than
   * trusting the path to be unique.
   */
  async function isSameLibrary(
    invoker: string | undefined,
    resolved: LibraryTarget,
  ): Promise<boolean> {
    try {
      const id = await libraryId();
      const file = await bb.sdk.files.read({
        hostId: invoker,
        path: joinPath(resolved.dir, MARKER_FILE),
      });
      const content =
        file.contentEncoding === "base64"
          ? Buffer.from(file.content, "base64").toString("utf8")
          : file.content;
      return content.trim() === id;
    } catch {
      return false;
    }
  }

  const bundleBytes = await readCachedBundleSize(webDir);
  bb.log.info(
    `strudel ready — library ${(await target()).dir}, bundle ${
      bundleBytes > 0 ? `${Math.round(bundleBytes / 1024)}KB cached` : "not cached yet"
    }`,
  );

  bb.onDispose(() => {
    seen.clear();
  });
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true },
    );
  });
}

function absolutePath(path: string, cwd: string | undefined): string {
  if (path.startsWith("/") || /^[A-Za-z]:[\\/]/.test(path)) return path;
  if (!cwd) throw new Error(`"${path}" is relative but the caller sent no working directory.`);
  return joinPath(cwd, path);
}

interface Flags {
  positional: string[];
  bool(name: string): boolean;
  value(name: string): string | undefined;
}

function parseFlags(argv: string[]): Flags {
  const positional: string[] = [];
  const values = new Map<string, string>();
  const bools = new Set<string>();
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]!;
    if (!token.startsWith("--")) {
      positional.push(token);
      continue;
    }
    const name = token.slice(2);
    const equals = name.indexOf("=");
    if (equals !== -1) {
      values.set(name.slice(0, equals), name.slice(equals + 1));
      continue;
    }
    const next = argv[index + 1];
    if (next !== undefined && !next.startsWith("--")) {
      values.set(name, next);
      index += 1;
      continue;
    }
    bools.add(name);
  }
  return {
    positional,
    bool: (name) => bools.has(name),
    value: (name) => values.get(name),
  };
}

const CLI_HELP = `bb strudel — live-coded Strudel songs

  bb strudel dir [--json]                       Where the library lives
  bb strudel list [--json]                      List songs
  bb strudel show <name>                        Print a song's code
  bb strudel write <name> --file <path>         Replace a song from a file
  bb strudel write <name> --code <text>         Replace a song inline
  bb strudel new <name>                         Create a song
  bb strudel rm <name>                          Delete a song
  bb strudel play [name]                        Play in the open REPL panel
  bb strudel stop                               Stop playback
  bb strudel samples [--json]                   List sample banks

Songs hot-reload in the open panel as soon as the file changes.
`;
