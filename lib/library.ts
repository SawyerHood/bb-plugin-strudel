// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Sawyer Hood

// Reads and writes the song/sample library.
//
// Every path here belongs to a BB machine, not necessarily the machine the
// server runs on, so all file I/O goes through bb.sdk.files with an explicit
// (possibly undefined = server host) hostId and a confining rootPath.
import type { BbPluginApi } from "@get-bb/plugin-sdk";

export const SONG_EXTENSIONS = [".str", ".strudel", ".js"] as const;
export const SAMPLE_EXTENSIONS = [
  ".wav",
  ".mp3",
  ".ogg",
  ".flac",
  ".m4a",
  ".aac",
  ".aif",
  ".aiff",
  ".opus",
  ".webm",
] as const;

export interface LibraryTarget {
  /** undefined targets the server's own machine. */
  hostId: string | undefined;
  dir: string;
}

export interface SongEntry {
  name: string;
  file: string;
  sizeBytes: number;
  modifiedAtMs: number | null;
}

export interface BankEntry {
  name: string;
  files: string[];
}

export const DEFAULT_SONG = `// A new Strudel song.
setcpm(110/4)

$: s("bd*2, ~ sd, hh*8?").bank("RolandTR909").gain(0.8)

$: note("<c2 eb2 g2 bb1>(3,8)")
  .s("sawtooth")
  .lpf(sine.range(300, 2200).slow(8))
  .room(0.35)
`;

export function songsDir(target: LibraryTarget): string {
  return joinPath(target.dir, "songs");
}

export function samplesDir(target: LibraryTarget): string {
  return joinPath(target.dir, "samples");
}

export function joinPath(...parts: string[]): string {
  return parts
    .map((part, index) => (index === 0 ? part.replace(/\/+$/, "") : part.replace(/^\/+|\/+$/g, "")))
    .filter((part) => part.length > 0)
    .join("/");
}

export function extensionOf(file: string): string {
  const dot = file.lastIndexOf(".");
  return dot <= 0 ? "" : file.slice(dot).toLowerCase();
}

export function stripExtension(file: string): string {
  const dot = file.lastIndexOf(".");
  return dot <= 0 ? file : file.slice(0, dot);
}

/**
 * Song and bank names are single path segments. Rejecting separators and dot
 * segments here is what keeps a crafted name from escaping the library root
 * (rootPath confinement in bb.sdk.files is the second line of defence).
 */
export function assertSafeName(name: string, what = "name"): string {
  const trimmed = name.trim();
  if (trimmed.length === 0) throw new Error(`A ${what} is required.`);
  if (trimmed.length > 120) throw new Error(`That ${what} is too long.`);
  if (/[\/\\]/.test(trimmed) || trimmed === "." || trimmed === "..") {
    throw new Error(`A ${what} cannot contain a path separator.`);
  }
  if (trimmed.startsWith(".")) throw new Error(`A ${what} cannot start with a dot.`);
  return trimmed;
}

/** Accepts "kicks/kick-01.wav" — one optional bank segment plus a file name. */
export function assertSafeRelativePath(relative: string): string {
  const parts = relative.split("/").filter((part) => part.length > 0);
  if (parts.length === 0 || parts.length > 2) {
    throw new Error("Expected a path of the form <bank>/<file>.");
  }
  for (const part of parts) assertSafeName(part, "path segment");
  return parts.join("/");
}

export async function ensureLayout(bb: BbPluginApi, target: LibraryTarget): Promise<void> {
  for (const dir of [songsDir(target), samplesDir(target)]) {
    await bb.sdk.files.mkdir({ hostId: target.hostId, path: dir, recursive: true });
  }
}

export async function listSongs(
  bb: BbPluginApi,
  target: LibraryTarget,
): Promise<SongEntry[]> {
  const root = songsDir(target);
  const listing = await bb.sdk.files.listPaths({
    hostId: target.hostId,
    path: root,
    includeFiles: true,
    includeDirectories: false,
    limit: 500,
  });
  const songs: SongEntry[] = [];
  for (const entry of listing.paths) {
    const relative = toRelative(root, entry.path);
    // Songs live directly in songs/ — ignore anything nested or hidden.
    if (relative.includes("/") || relative.startsWith(".")) continue;
    if (!(SONG_EXTENSIONS as readonly string[]).includes(extensionOf(relative))) continue;
    songs.push({
      name: stripExtension(relative),
      file: relative,
      sizeBytes: 0,
      modifiedAtMs: null,
    });
  }
  songs.sort((a, b) => a.name.localeCompare(b.name));
  return songs;
}

export async function listBanks(
  bb: BbPluginApi,
  target: LibraryTarget,
): Promise<BankEntry[]> {
  const root = samplesDir(target);
  const listing = await bb.sdk.files.listPaths({
    hostId: target.hostId,
    path: root,
    includeFiles: true,
    includeDirectories: false,
    limit: 2000,
  });
  const banks = new Map<string, string[]>();
  for (const entry of listing.paths) {
    const relative = toRelative(root, entry.path);
    if (relative.startsWith(".") || relative.includes("/.")) continue;
    if (!(SAMPLE_EXTENSIONS as readonly string[]).includes(extensionOf(relative))) continue;
    const slash = relative.indexOf("/");
    // Loose files become a bank named after the file so `s("name")` works.
    const bank = slash === -1 ? stripExtension(relative) : relative.slice(0, slash);
    const files = banks.get(bank) ?? [];
    files.push(relative);
    banks.set(bank, files);
  }
  return [...banks.entries()]
    .map(([name, files]) => ({ name, files: files.sort() }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

/** Resolves a song name to its file, preferring an existing file's extension. */
export async function resolveSongFile(
  bb: BbPluginApi,
  target: LibraryTarget,
  name: string,
): Promise<{ name: string; file: string; path: string; exists: boolean }> {
  const safe = assertSafeName(stripExtension(name), "song name");
  const songs = await listSongs(bb, target).catch(() => [] as SongEntry[]);
  const existing = songs.find((song) => song.name === safe);
  const file = existing?.file ?? `${safe}${SONG_EXTENSIONS[0]}`;
  return {
    name: safe,
    file,
    path: joinPath(songsDir(target), file),
    exists: existing !== undefined,
  };
}

export async function readSong(
  bb: BbPluginApi,
  target: LibraryTarget,
  name: string,
): Promise<{ name: string; code: string; sha256: string | null }> {
  const resolved = await resolveSongFile(bb, target, name);
  if (!resolved.exists) {
    return { name: resolved.name, code: "", sha256: null };
  }
  const file = await bb.sdk.files.read({
    hostId: target.hostId,
    path: resolved.path,
    rootPath: target.dir,
  });
  const code =
    file.contentEncoding === "base64"
      ? Buffer.from(file.content, "base64").toString("utf8")
      : file.content;
  return { name: resolved.name, code, sha256: file.sha256 };
}

export async function writeSong(
  bb: BbPluginApi,
  target: LibraryTarget,
  name: string,
  code: string,
  expectedSha256?: string | null,
): Promise<{ outcome: "written" | "conflict"; sha256: string | null; currentSha256: string | null }> {
  const resolved = await resolveSongFile(bb, target, name);
  const result = await bb.sdk.files.write({
    hostId: target.hostId,
    path: resolved.path,
    rootPath: target.dir,
    content: code,
    createParents: true,
    ...(expectedSha256 === undefined ? {} : { expectedSha256 }),
  });
  if (result.outcome === "conflict") {
    return {
      outcome: "conflict",
      sha256: null,
      currentSha256: result.currentSha256 ?? null,
    };
  }
  return { outcome: "written", sha256: result.sha256, currentSha256: null };
}

function toRelative(root: string, absolute: string): string {
  // listPaths returns absolute paths on some hosts and relative on others.
  if (absolute.startsWith(root)) {
    return absolute.slice(root.length).replace(/^\/+/, "");
  }
  return absolute.replace(/^\/+/, "");
}
