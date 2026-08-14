// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Sawyer Hood

// The RPC contract shared by the backend and the panel. app.tsx imports only
// its type, so nothing in here reaches the frontend bundle at runtime.
import { defineRpcContract, type StandardSchemaV1 } from "@get-bb/plugin-sdk";
import { arr, bool, lit, nul, nullable, num, obj, opt, str } from "./schema";

const song = obj({
  /** File name without its extension — the id used by every other method. */
  name: str(),
  file: str(),
  sizeBytes: num(),
  modifiedAtMs: nullable(num()),
  threadId: nullable(str()),
});

const bank = obj({
  name: str(),
  /** Paths relative to the samples directory, e.g. "kicks/kick-01.wav". */
  files: arr(str()),
});

const library = obj({
  dir: str(),
  songsDir: str(),
  samplesDir: str(),
  machineId: nullable(str()),
  machineName: str(),
  /** False when the directory could not be read; see `error`. */
  ready: bool(),
  error: nullable(str()),
});

const urls = obj({
  /** The embedded Strudel page, served same-origin by this plugin. */
  embedUrl: nullable(str()),
  /** Prefix an encoded `<bank>/<file>` path onto this to fetch a sample. */
  sampleBaseUrl: nullable(str()),
});

const saveResult = obj({
  outcome: lit("written", "conflict"),
  sha256: nullable(str()),
  /** Set on a conflict: the hash the file actually has now (null = deleted). */
  currentSha256: nullable(str()),
});

export const rpcContract = defineRpcContract({
  /** Everything the panel needs for a first paint. */
  overview: {
    input: nul(),
    output: obj({
      library,
      urls,
      songs: arr(song),
      banks: arr(bank),
      activeSong: nullable(str()),
      autoPlay: bool(),
      defaultProjectId: nullable(str()),
    }),
  },
  readSong: {
    input: obj({ name: str() }),
    output: obj({ name: str(), code: str(), sha256: nullable(str()) }),
  },
  saveSong: {
    input: obj({ name: str(), code: str(), expectedSha256: opt(nullable(str())) }),
    output: saveResult,
  },
  createSong: {
    input: obj({ name: str(), code: opt(str()) }),
    output: obj({ name: str() }),
  },
  renameSong: {
    input: obj({ name: str(), newName: str() }),
    output: obj({ name: str() }),
  },
  deleteSong: {
    input: obj({ name: str() }),
    output: obj({ ok: bool() }),
  },
  setActiveSong: {
    input: obj({ name: nullable(str()) }),
    output: obj({ ok: bool() }),
  },
  /** One audio file, base64-encoded — BB only accepts JSON request bodies. */
  uploadSample: {
    input: obj({ bank: str(), fileName: str(), contentBase64: str() }),
    output: obj({ path: str() }),
  },
  deleteSample: {
    input: obj({ bank: str(), file: opt(str()) }),
    output: obj({ ok: bool() }),
  },
  /** Sends a prompt to the song's agent thread, spawning one if needed. */
  promptSong: {
    input: obj({ name: str(), prompt: str(), projectId: opt(nullable(str())) }),
    output: obj({ threadId: str(), spawned: bool() }),
  },
  unlinkThread: {
    input: obj({ name: str() }),
    output: obj({ ok: bool() }),
  },
  listProjects: {
    input: nul(),
    output: obj({ projects: arr(obj({ id: str(), name: str() })) }),
  },
});

export type RpcContract = typeof rpcContract;

type Value<S> = S extends StandardSchemaV1<any, infer Output> ? Output : never;

export type Song = Value<typeof song>;
export type Bank = Value<typeof bank>;
export type Urls = Value<typeof urls>;
export type Overview = Value<RpcContract["overview"]["output"]>;

/** Messages the panel sends into the embedded Strudel page. */
export type PanelMessage =
  | { source: "strudel-panel"; type: "setCode"; code: string; evaluate: boolean }
  | { source: "strudel-panel"; type: "evaluate" }
  | { source: "strudel-panel"; type: "stop" }
  | { source: "strudel-panel"; type: "getCode" }
  | { source: "strudel-panel"; type: "samples"; baseUrl: string; banks: Bank[] }
  | {
      source: "strudel-panel";
      type: "theme";
      dark: boolean;
      /** Resolved host colours, so the editor blends with the panel chrome. */
      background: string;
      foreground: string;
    };

/** Messages the embedded Strudel page sends back. */
export type EmbedMessage =
  | { source: "strudel-embed"; type: "ready" }
  | { source: "strudel-embed"; type: "code"; code: string }
  | { source: "strudel-embed"; type: "state"; started: boolean; error: string | null; pending: boolean }
  | { source: "strudel-embed"; type: "samples"; banks: number; files: number }
  | { source: "strudel-embed"; type: "error"; stage: string; message: string };
