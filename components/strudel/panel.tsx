// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Sawyer Hood

// The Strudel REPL panel: library on the left, the embedded Strudel editor in
// the middle, the song's agent thread on the right.
//
// The editor itself lives in a same-origin iframe (see lib/embed.ts) and is
// driven over postMessage. Everything that mutates the library goes through
// RPC, and the backend's watcher pushes external edits back through realtime —
// which is what makes an agent's file edit hot-reload here.
import { useCallback, useEffect, useRef, useState } from "react";
import {
  ThreadChat,
  useBbContext,
  useRealtime,
  useRealtimeConnectionState,
  useRpc,
} from "@get-bb/plugin-sdk/app";
import { HugeiconsIcon } from "@hugeicons/react";
import {
  Add01Icon,
  Alert02Icon,
  AudioWave01Icon,
  BubbleChatIcon,
  Delete02Icon,
  MusicNote01Icon,
  PlayIcon,
  StopIcon,
  Upload04Icon,
} from "@hugeicons/core-free-icons";
import type {
  Bank,
  EmbedMessage,
  Overview,
  PanelMessage,
  RpcContract,
} from "@/lib/contract";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";

export function StrudelPanel() {
  const rpc = useRpc<RpcContract>();
  const rpcRef = useRef(rpc);
  rpcRef.current = rpc;
  const { projectId } = useBbContext();
  const connection = useRealtimeConnectionState();

  const [overview, setOverview] = useState<Overview | null>(null);
  // Captured once: changing the iframe src would remount it and cut off
  // whatever is playing.
  const [embedSrc, setEmbedSrc] = useState<string | null>(null);
  const [activeName, setActiveName] = useState<string | null>(null);
  const [embedReady, setEmbedReady] = useState(false);
  const [started, setStarted] = useState(false);
  const [saveState, setSaveState] = useState<"idle" | "saving" | "saved">("idle");
  const [notice, setNotice] = useState<{ kind: "info" | "error"; text: string } | null>(null);
  const [chatOpen, setChatOpen] = useState(true);

  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const overviewRef = useRef<Overview | null>(null);
  const sampleBaseRef = useRef<string | null>(null);
  const activeRef = useRef<string | null>(null);
  const codeRef = useRef("");
  const shaRef = useRef<string | null>(null);
  const readyRef = useRef(false);
  const startedRef = useRef(false);
  const saveTimer = useRef<number | null>(null);
  const themeRef = useRef<HostTheme | null>(null);

  const post = useCallback((message: PanelMessage) => {
    iframeRef.current?.contentWindow?.postMessage(message, "*");
  }, []);

  const sendSamples = useCallback(
    (banks: Bank[]) => {
      const baseUrl = sampleBaseRef.current;
      if (!readyRef.current || baseUrl === null) return;
      post({ source: "strudel-panel", type: "samples", baseUrl, banks });
    },
    [post],
  );

  const refresh = useCallback(async () => {
    const next = await rpcRef.current.call("overview");
    overviewRef.current = next;
    sampleBaseRef.current = next.urls.sampleBaseUrl;
    setOverview(next);
    if (next.urls.embedUrl !== null) {
      setEmbedSrc((current) => current ?? next.urls.embedUrl);
    }
    return next;
  }, []);

  const loadSong = useCallback(
    async (name: string, options: { evaluate?: boolean } = {}) => {
      const song = await rpcRef.current.call("readSong", { name });
      codeRef.current = song.code;
      shaRef.current = song.sha256;
      activeRef.current = song.name;
      setActiveName(song.name);
      setSaveState("idle");
      await rpcRef.current.call("setActiveSong", { name: song.name });
      if (readyRef.current) {
        post({
          source: "strudel-panel",
          type: "setCode",
          code: song.code,
          evaluate: options.evaluate ?? false,
        });
      }
    },
    [post],
  );

  const saveNow = useCallback(async () => {
    const name = activeRef.current;
    if (name === null) return;
    const code = codeRef.current;
    setSaveState("saving");
    try {
      const result = await rpcRef.current.call("saveSong", {
        name,
        code,
        expectedSha256: shaRef.current,
      });
      if (result.outcome === "conflict") {
        // The file moved underneath the editor — disk wins, so the agent's
        // write is never silently clobbered by a stale buffer.
        const song = await rpcRef.current.call("readSong", { name });
        codeRef.current = song.code;
        shaRef.current = song.sha256;
        post({
          source: "strudel-panel",
          type: "setCode",
          code: song.code,
          evaluate: startedRef.current,
        });
        setNotice({ kind: "info", text: "Reloaded — the file changed while you were typing." });
      } else {
        shaRef.current = result.sha256;
      }
      setSaveState("saved");
    } catch (error) {
      setSaveState("idle");
      setNotice({ kind: "error", text: `Could not save: ${describe(error)}` });
    }
  }, [post]);

  const scheduleSave = useCallback(() => {
    if (saveTimer.current !== null) window.clearTimeout(saveTimer.current);
    saveTimer.current = window.setTimeout(() => void saveNow(), 800);
  }, [saveNow]);

  // Mirror the app's light/dark mode into the iframe, and keep following it.
  useEffect(() => {
    const apply = () => {
      const theme = readHostTheme();
      const previous = themeRef.current;
      if (
        previous !== null &&
        previous.dark === theme.dark &&
        previous.background === theme.background &&
        previous.foreground === theme.foreground
      ) {
        return;
      }
      themeRef.current = theme;
      post({ source: "strudel-panel", type: "theme", ...theme });
    };
    apply();
    const observer = new MutationObserver(apply);
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["class", "style", "data-theme"],
    });
    const media = window.matchMedia("(prefers-color-scheme: dark)");
    media.addEventListener("change", apply);
    return () => {
      observer.disconnect();
      media.removeEventListener("change", apply);
    };
  }, [post]);

  // ------------------------------------------------------------- the bridge

  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      if (event.source !== iframeRef.current?.contentWindow) return;
      const data = event.data as EmbedMessage | undefined;
      if (!data || data.source !== "strudel-embed") return;
      switch (data.type) {
        case "ready": {
          readyRef.current = true;
          setEmbedReady(true);
          const theme = themeRef.current;
          if (theme !== null) post({ source: "strudel-panel", type: "theme", ...theme });
          const current = overviewRef.current;
          if (current) sendSamples(current.banks);
          if (activeRef.current !== null) {
            post({
              source: "strudel-panel",
              type: "setCode",
              code: codeRef.current,
              evaluate: false,
            });
          }
          return;
        }
        case "code": {
          if (data.code === codeRef.current) return;
          codeRef.current = data.code;
          scheduleSave();
          return;
        }
        case "state": {
          startedRef.current = data.started;
          setStarted(data.started);
          setNotice(data.error === null ? null : { kind: "error", text: data.error });
          return;
        }
        case "error": {
          setNotice({ kind: "error", text: `${data.stage}: ${data.message}` });
          return;
        }
        default:
          return;
      }
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [post, scheduleSave, sendSamples]);

  useRealtime("library", () => {
    void refresh().then((next) => sendSamples(next.banks));
  });

  useRealtime("song", (payload) => {
    const data = payload as { name?: string; code?: string; sha256?: string | null };
    if (typeof data?.name !== "string" || typeof data.code !== "string") return;
    if (data.name !== activeRef.current) return;
    codeRef.current = data.code;
    shaRef.current = data.sha256 ?? null;
    // Live coding: if it is already playing, re-evaluate. Otherwise honour the
    // "re-play on external edits" setting so an agent's edit starts the song.
    const play = startedRef.current || (overviewRef.current?.autoPlay ?? true);
    post({ source: "strudel-panel", type: "setCode", code: data.code, evaluate: play });
    setNotice({ kind: "info", text: "Reloaded from disk." });
  });

  useRealtime("transport", (payload) => {
    const data = payload as { action?: string; name?: string | null };
    if (data?.action === "stop") {
      post({ source: "strudel-panel", type: "stop" });
      return;
    }
    if (data?.action !== "play") return;
    if (typeof data.name === "string" && data.name !== activeRef.current) {
      void loadSong(data.name, { evaluate: true });
      return;
    }
    post({ source: "strudel-panel", type: "evaluate" });
  });

  useEffect(() => {
    void (async () => {
      try {
        const next = await refresh();
        const initial = next.activeSong ?? next.songs[0]?.name ?? null;
        if (initial !== null) await loadSong(initial);
      } catch (error) {
        setNotice({ kind: "error", text: describe(error) });
      }
    })();
  }, [refresh, loadSong]);

  useEffect(() => {
    return () => {
      if (saveTimer.current !== null) window.clearTimeout(saveTimer.current);
    };
  }, []);

  // ------------------------------------------------------------------ verbs

  const play = useCallback(() => {
    post({ source: "strudel-panel", type: "evaluate" });
  }, [post]);

  const stop = useCallback(() => {
    post({ source: "strudel-panel", type: "stop" });
  }, [post]);

  const createSong = useCallback(
    async (name: string) => {
      try {
        const created = await rpcRef.current.call("createSong", { name });
        await refresh();
        await loadSong(created.name);
      } catch (error) {
        setNotice({ kind: "error", text: describe(error) });
      }
    },
    [loadSong, refresh],
  );

  const deleteSong = useCallback(
    async (name: string) => {
      if (!window.confirm(`Delete "${name}"? The file is removed from the library.`)) return;
      try {
        await rpcRef.current.call("deleteSong", { name });
        const next = await refresh();
        if (activeRef.current === name) {
          const fallback = next.songs[0]?.name ?? null;
          activeRef.current = fallback;
          setActiveName(fallback);
          if (fallback !== null) await loadSong(fallback);
          else post({ source: "strudel-panel", type: "setCode", code: "", evaluate: false });
        }
      } catch (error) {
        setNotice({ kind: "error", text: describe(error) });
      }
    },
    [loadSong, post, refresh],
  );

  // One JSON request per file: BB's plugin HTTP layer only accepts JSON bodies,
  // so multipart is not an option and RPC is the typed path anyway.
  const upload = useCallback(
    async (files: File[], bank: string) => {
      if (files.length === 0) return;
      const added: string[] = [];
      const failed: string[] = [];
      for (const [index, file] of files.entries()) {
        setNotice({
          kind: "info",
          text: `Uploading ${file.name} (${index + 1}/${files.length})…`,
        });
        try {
          const result = await rpcRef.current.call("uploadSample", {
            bank,
            fileName: file.name,
            contentBase64: await toBase64(file),
          });
          added.push(result.path);
        } catch (error) {
          failed.push(`${file.name}: ${describe(error)}`);
        }
      }
      setNotice({
        kind: failed.length > 0 ? "error" : "info",
        text: [
          added.length > 0 ? `Added ${added.length} sample(s).` : "Nothing was added.",
          ...failed,
        ].join(" "),
      });
      sendSamples((await refresh()).banks);
    },
    [refresh, sendSamples],
  );

  const deleteBank = useCallback(
    async (bank: string) => {
      if (!window.confirm(`Delete the "${bank}" sample bank and its files?`)) return;
      try {
        await rpcRef.current.call("deleteSample", { bank });
        sendSamples((await refresh()).banks);
      } catch (error) {
        setNotice({ kind: "error", text: describe(error) });
      }
    },
    [refresh, sendSamples],
  );

  const activeSong = overview?.songs.find((song) => song.name === activeName) ?? null;

  return (
    <div className="flex h-full min-h-0 w-full overflow-hidden">
      <LibrarySidebar
        overview={overview}
        activeName={activeName}
        onSelect={(name) => void loadSong(name)}
        onCreate={(name) => void createSong(name)}
        onDelete={(name) => void deleteSong(name)}
        onUpload={(files, bank) => void upload(files, bank)}
        onDeleteBank={(bank) => void deleteBank(bank)}
      />

      <main className="flex min-h-0 min-w-0 flex-1 flex-col">
        <div className="flex h-11 shrink-0 items-center gap-2 border-b border-border px-3">
          <Button
            size="sm"
            variant={started ? "secondary" : "default"}
            disabled={!embedReady || activeName === null}
            onClick={started ? stop : play}
          >
            <HugeiconsIcon icon={started ? StopIcon : PlayIcon} className="mr-1.5 size-3.5" />
            {started ? "Stop" : "Play"}
          </Button>
          <span className="truncate text-sm font-medium">
            {activeName ?? "No song selected"}
          </span>
          <span className="text-xs text-muted-foreground">
            {saveState === "saving" ? "saving…" : saveState === "saved" ? "saved" : ""}
          </span>
          <div className="ml-auto flex items-center gap-2">
            {connection !== "connected" ? (
              <span className="text-xs text-muted-foreground">{connection}…</span>
            ) : null}
            <Button
              size="sm"
              variant="ghost"
              aria-pressed={chatOpen}
              onClick={() => setChatOpen((open) => !open)}
            >
              <HugeiconsIcon icon={BubbleChatIcon} className="mr-1.5 size-3.5" />
              Agent
            </Button>
          </div>
        </div>

        {notice !== null ? (
          <div
            className={`flex shrink-0 items-start gap-2 border-b border-border px-3 py-1.5 text-xs ${
              notice.kind === "error" ? "text-destructive" : "text-muted-foreground"
            }`}
          >
            {notice.kind === "error" ? (
              <HugeiconsIcon icon={Alert02Icon} className="mt-0.5 size-3.5 shrink-0" />
            ) : null}
            <span className="min-w-0 flex-1 break-words">{notice.text}</span>
            <button
              type="button"
              className="shrink-0 text-muted-foreground hover:text-foreground"
              onClick={() => setNotice(null)}
            >
              dismiss
            </button>
          </div>
        ) : null}

        <div className="relative min-h-0 flex-1">
          {embedSrc !== null ? (
            <iframe
              key={embedSrc}
              ref={iframeRef}
              src={embedSrc}
              title="Strudel"
              allow="autoplay"
              className="absolute inset-0 h-full w-full border-0 bg-background"
            />
          ) : (
            <div className="flex h-full items-center justify-center text-sm text-muted-foreground">
              {overview === null ? "Loading…" : "The Strudel runtime could not be served."}
            </div>
          )}
          {overview !== null && overview.songs.length === 0 ? (
            <div className="absolute inset-x-0 bottom-4 mx-auto w-fit rounded-md bg-card px-3 py-1.5 text-xs text-muted-foreground shadow">
              Create a song to start — the editor writes straight to the library.
            </div>
          ) : null}
        </div>
      </main>

      {chatOpen ? (
        <aside className="flex w-[24rem] min-w-0 shrink-0 flex-col border-l border-border">
          <AgentPane
            songName={activeName}
            threadId={activeSong?.threadId ?? null}
            projectId={projectId ?? overview?.defaultProjectId ?? null}
            onPrompt={async (prompt, project) => {
              if (activeName === null) return;
              await rpcRef.current.call("promptSong", {
                name: activeName,
                prompt,
                projectId: project,
              });
              await refresh();
            }}
            onUnlink={async () => {
              if (activeName === null) return;
              await rpcRef.current.call("unlinkThread", { name: activeName });
              await refresh();
            }}
          />
        </aside>
      ) : null}
    </div>
  );
}

// --------------------------------------------------------------- the library

function LibrarySidebar({
  overview,
  activeName,
  onSelect,
  onCreate,
  onDelete,
  onUpload,
  onDeleteBank,
}: {
  overview: Overview | null;
  activeName: string | null;
  onSelect: (name: string) => void;
  onCreate: (name: string) => void;
  onDelete: (name: string) => void;
  onUpload: (files: File[], bank: string) => void;
  onDeleteBank: (bank: string) => void;
}) {
  const [newName, setNewName] = useState("");
  const [bank, setBank] = useState("user");
  const [dropping, setDropping] = useState(false);
  const fileInput = useRef<HTMLInputElement | null>(null);

  return (
    <aside className="flex w-60 shrink-0 flex-col border-r border-border">
      <div className="flex min-h-0 flex-1 flex-col overflow-y-auto">
        <SectionTitle icon={MusicNote01Icon} label="Songs" />
        <div className="px-2 pb-2">
          {(overview?.songs ?? []).map((song) => (
            <div
              key={song.name}
              className={`group flex items-center gap-1 rounded-md px-2 py-1 text-sm ${
                song.name === activeName
                  ? "bg-state-active text-foreground"
                  : "text-muted-foreground hover:bg-state-hover hover:text-foreground"
              }`}
            >
              <button
                type="button"
                className="min-w-0 flex-1 truncate text-left"
                onClick={() => onSelect(song.name)}
              >
                {song.name}
              </button>
              {song.threadId !== null ? (
                <HugeiconsIcon
                  icon={BubbleChatIcon}
                  className="size-3 shrink-0 opacity-60"
                  aria-label="has an agent thread"
                />
              ) : null}
              <button
                type="button"
                aria-label={`Delete ${song.name}`}
                className="shrink-0 opacity-0 transition-opacity hover:text-destructive group-hover:opacity-100"
                onClick={() => onDelete(song.name)}
              >
                <HugeiconsIcon icon={Delete02Icon} className="size-3.5" />
              </button>
            </div>
          ))}
          {overview !== null && overview.songs.length === 0 ? (
            <p className="px-2 py-1 text-xs text-muted-foreground">No songs yet.</p>
          ) : null}
        </div>

        <form
          className="flex items-center gap-1 px-2 pb-3"
          onSubmit={(event) => {
            event.preventDefault();
            if (newName.trim() === "") return;
            onCreate(newName.trim());
            setNewName("");
          }}
        >
          <Input
            value={newName}
            onChange={(event) => setNewName(event.target.value)}
            placeholder="new song"
            className="h-7 text-xs"
          />
          <Button type="submit" size="sm" variant="outline" className="h-7 shrink-0 px-2">
            <HugeiconsIcon icon={Add01Icon} className="size-3.5" />
          </Button>
        </form>

        <SectionTitle icon={AudioWave01Icon} label="Samples" />
        <div className="px-2 pb-2">
          {(overview?.banks ?? []).map((entry: Bank) => (
            <div
              key={entry.name}
              className="group flex items-center gap-1 rounded-md px-2 py-1 text-sm text-muted-foreground"
              onDragOver={(event) => event.preventDefault()}
              onDrop={(event) => {
                event.preventDefault();
                onUpload(Array.from(event.dataTransfer.files), entry.name);
              }}
            >
              <span className="min-w-0 flex-1 truncate font-mono text-xs">{entry.name}</span>
              <span className="shrink-0 text-[10px] tabular-nums opacity-60">
                {entry.files.length}
              </span>
              <button
                type="button"
                aria-label={`Delete the ${entry.name} bank`}
                className="shrink-0 opacity-0 transition-opacity hover:text-destructive group-hover:opacity-100"
                onClick={() => onDeleteBank(entry.name)}
              >
                <HugeiconsIcon icon={Delete02Icon} className="size-3.5" />
              </button>
            </div>
          ))}
        </div>

        <div className="px-2 pb-3">
          <div
            className={`rounded-md border border-dashed px-2 py-3 text-center text-xs transition-colors ${
              dropping
                ? "border-foreground/60 bg-state-hover text-foreground"
                : "border-border text-muted-foreground"
            }`}
            onDragOver={(event) => {
              event.preventDefault();
              setDropping(true);
            }}
            onDragLeave={() => setDropping(false)}
            onDrop={(event) => {
              event.preventDefault();
              setDropping(false);
              onUpload(Array.from(event.dataTransfer.files), bank);
            }}
          >
            <HugeiconsIcon icon={Upload04Icon} className="mx-auto mb-1 size-4" />
            <p>Drop audio here</p>
            <p className="mt-0.5 opacity-70">
              plays as <span className="font-mono">s("{bank.trim() || "user"}")</span>
            </p>
            <div className="mt-2 flex items-center gap-1">
              <Input
                value={bank}
                onChange={(event) => setBank(event.target.value)}
                placeholder="bank"
                className="h-7 text-xs"
              />
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="h-7 shrink-0 px-2"
                onClick={() => fileInput.current?.click()}
              >
                Browse
              </Button>
            </div>
            <input
              ref={fileInput}
              type="file"
              multiple
              accept="audio/*,.wav,.mp3,.ogg,.flac,.m4a,.aac,.aif,.aiff,.opus"
              className="hidden"
              onChange={(event) => {
                onUpload(Array.from(event.target.files ?? []), bank);
                event.target.value = "";
              }}
            />
          </div>
        </div>
      </div>

      {overview !== null ? (
        <div className="shrink-0 border-t border-border px-3 py-2 text-[11px] text-muted-foreground">
          <p className="truncate font-mono" title={overview.library.dir}>
            {overview.library.dir}
          </p>
          <p className="truncate opacity-70">{overview.library.machineName}</p>
          {overview.library.error !== null ? (
            <p className="mt-1 text-destructive">{overview.library.error}</p>
          ) : null}
        </div>
      ) : null}
    </aside>
  );
}

function SectionTitle({ icon, label }: { icon: typeof MusicNote01Icon; label: string }) {
  return (
    <div className="flex items-center gap-1.5 px-3 pb-1 pt-3 text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
      <HugeiconsIcon icon={icon} className="size-3.5" />
      {label}
    </div>
  );
}

// ------------------------------------------------------------- the agent pane

function AgentPane({
  songName,
  threadId,
  projectId,
  onPrompt,
  onUnlink,
}: {
  songName: string | null;
  threadId: string | null;
  projectId: string | null;
  onPrompt: (prompt: string, projectId: string | null) => Promise<void>;
  onUnlink: () => Promise<void>;
}) {
  const [prompt, setPrompt] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (songName === null) {
    return (
      <div className="flex h-full items-center justify-center px-4 text-center text-sm text-muted-foreground">
        Select a song to talk to an agent about it.
      </div>
    );
  }

  if (threadId !== null) {
    return (
      <div className="flex h-full min-h-0 flex-col">
        <div className="flex h-9 shrink-0 items-center justify-between border-b border-border px-3 text-xs text-muted-foreground">
          <span className="truncate">Agent · {songName}</span>
          <button
            type="button"
            className="shrink-0 hover:text-foreground"
            onClick={() => void onUnlink()}
          >
            new thread
          </button>
        </div>
        <ThreadChat threadId={threadId} variant="compact" className="min-h-0 flex-1" />
      </div>
    );
  }

  return (
    <form
      className="flex h-full min-h-0 flex-col gap-2 p-3"
      onSubmit={(event) => {
        event.preventDefault();
        if (prompt.trim() === "" || busy) return;
        setBusy(true);
        setError(null);
        void onPrompt(prompt.trim(), projectId)
          .then(() => setPrompt(""))
          .catch((failure: unknown) => setError(describe(failure)))
          .finally(() => setBusy(false));
      }}
    >
      <p className="text-xs text-muted-foreground">
        Ask an agent to write or change <span className="font-medium">{songName}</span>. It edits
        the file directly, and the change reloads here.
      </p>
      <textarea
        value={prompt}
        onChange={(event) => setPrompt(event.target.value)}
        placeholder="Make the bassline more acidic and add a breakbeat…"
        className="min-h-24 flex-1 resize-none rounded-md border border-input bg-transparent p-2 text-sm outline-none placeholder:text-muted-foreground focus-visible:ring-1 focus-visible:ring-ring"
        onKeyDown={(event) => {
          if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
            event.currentTarget.form?.requestSubmit();
          }
        }}
      />
      {error !== null ? <p className="text-xs text-destructive">{error}</p> : null}
      <Button type="submit" size="sm" disabled={busy || prompt.trim() === ""}>
        {busy ? "Starting…" : "Ask an agent"}
      </Button>
    </form>
  );
}

function describe(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

interface HostTheme {
  dark: boolean;
  background: string;
  foreground: string;
}

/**
 * Resolve the app's current colours by letting the browser compute them from
 * the theme's CSS variables. Reading the resolved values rather than looking
 * for a `dark` class means custom and plugin-contributed palettes work too.
 */
function readHostTheme(): HostTheme {
  const probe = document.createElement("div");
  probe.style.cssText =
    "position:absolute;left:-9999px;top:0;width:1px;height:1px;" +
    "background-color:var(--background);color:var(--foreground)";
  document.body.appendChild(probe);
  const computed = window.getComputedStyle(probe);
  const background = computed.backgroundColor;
  const foreground = computed.color;
  probe.remove();
  return { dark: isDarkColor(background), background, foreground };
}

function isDarkColor(color: string): boolean {
  const numbers = color.match(/-?[\d.]+/g);
  if (numbers !== null && numbers.length >= 3 && color.startsWith("rgb")) {
    const [red, green, blue] = numbers.map(Number) as [number, number, number];
    return (0.2126 * red + 0.7152 * green + 0.0722 * blue) / 255 < 0.5;
  }
  // oklch()/lch()/lab() serialise with lightness first, as 0..1 or a percentage.
  if (numbers !== null && /^(ok)?(lch|lab)/.test(color)) {
    const lightness = Number(numbers[0]);
    return (color.includes("%") ? lightness / 100 : lightness) < 0.5;
  }
  return document.documentElement.classList.contains("dark");
}

/** Chunked so a multi-MB sample does not blow the argument limit. */
async function toBase64(file: File): Promise<string> {
  const bytes = new Uint8Array(await file.arrayBuffer());
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
  }
  return btoa(binary);
}
