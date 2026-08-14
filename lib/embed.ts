// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Sawyer Hood

// The embedded Strudel runtime.
//
// The panel renders an iframe pointing at a small page that hosts Strudel's
// official <strudel-editor> web component. That page is served from this
// plugin's own HTTP routes rather than a BB file preview, and deliberately so:
// previews carry `CSP: sandbox allow-scripts`, which puts the document in an
// opaque origin. Same-origin is what lets a Play click in the panel unlock the
// iframe's AudioContext and lets it fetch library samples without CORS.
//
// The 2MB Strudel bundle is cached in the plugin's data directory — server
// local by definition, so node:fs is the right tool for it.
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import type { BbPluginApi } from "@get-bb/plugin-sdk";

/** Pinned so a CDN release never changes the runtime under a saved song. */
export const STRUDEL_REPL_VERSION = "1.3.0";
const STRUDEL_REPL_URL = `https://unpkg.com/@strudel/repl@${STRUDEL_REPL_VERSION}/dist/index.js`;
const BUNDLE_FILE = "strudel-repl.js";

export interface EmbedAssets {
  webDir: string;
  bundleCached: boolean;
}

/** Absolute path of the cached bundle, whether or not it exists yet. */
export function bundlePathIn(webDir: string): string {
  return `${webDir}/${BUNDLE_FILE}`;
}

/**
 * Caches the Strudel bundle in the plugin data directory. The page falls back
 * to the CDN at runtime when the cache could not be filled, so a server with
 * no outbound network still works the moment it gets one.
 */
export async function ensureEmbedAssets(
  bb: BbPluginApi,
  webDir: string,
): Promise<EmbedAssets> {
  await mkdir(webDir, { recursive: true });

  const bundlePath = bundlePathIn(webDir);
  const cached = await stat(bundlePath).then(
    (info) => info.size > 1_000_000,
    () => false,
  );
  if (cached) return { webDir, bundleCached: true };

  try {
    const response = await fetch(STRUDEL_REPL_URL, { redirect: "follow" });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const body = Buffer.from(await response.arrayBuffer());
    if (body.byteLength < 1_000_000) {
      throw new Error(`unexpectedly small bundle (${body.byteLength} bytes)`);
    }
    await writeFile(bundlePath, body);
    bb.log.info(`cached @strudel/repl@${STRUDEL_REPL_VERSION} (${body.byteLength} bytes)`);
    return { webDir, bundleCached: true };
  } catch (error) {
    bb.log.warn(
      `could not cache the Strudel bundle (${String(error)}); the panel will load it from unpkg`,
    );
    return { webDir, bundleCached: false };
  }
}

/** True when the cached bundle looks usable. */
export async function readCachedBundleSize(webDir: string): Promise<number> {
  return readFile(bundlePathIn(webDir))
    .then((body) => body.byteLength)
    .catch(() => 0);
}

export const INDEX_HTML = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>Strudel</title>
    <style>
      /* The panel sends the host's resolved colours; until then stay neutral
         so the editor never flashes the wrong mode. */
      :root { color-scheme: light dark; }
      html, body { margin: 0; padding: 0; height: 100%; background: transparent; }
      body { overflow: hidden; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
      #host { position: absolute; inset: 0; }
      #host > div { height: 100%; width: 100%; }
      .cm-editor { height: 100%; font-size: 14px; }
      .cm-scroller { overflow: auto; }
      /* Strudel's visualisation canvas: keep it behind the code, not over it. */
      #test-canvas { z-index: 0 !important; opacity: 0.55; }
      #boot {
        position: absolute; inset: 0; display: flex; align-items: center;
        justify-content: center; font-size: 13px; color: #8b8b8b;
        background: transparent; pointer-events: none;
      }
      #boot[hidden] { display: none; }
    </style>
  </head>
  <body>
    <div id="host"><strudel-editor id="editor"></strudel-editor></div>
    <div id="boot">loading strudel…</div>
    <script>
      (function () {
        "use strict";
        var CDN = ${JSON.stringify(STRUDEL_REPL_URL)};
        var parentWindow = window.parent;
        var editor = null;
        var ready = false;
        var pendingSamples = null;
        var themeState = null;
        var lastSentCode = null;
        var codeTimer = null;

        function post(message) {
          try {
            parentWindow.postMessage(Object.assign({ source: "strudel-embed" }, message), "*");
          } catch (error) {
            /* the panel went away */
          }
        }

        function fail(stage, error) {
          var text = error && error.message ? error.message : String(error);
          document.getElementById("boot").textContent = "strudel failed to load: " + text;
          document.getElementById("boot").hidden = false;
          post({ type: "error", stage: stage, message: text });
        }

        function loadScript(src) {
          return new Promise(function (resolve, reject) {
            var tag = document.createElement("script");
            tag.src = src;
            tag.onload = resolve;
            tag.onerror = function () { reject(new Error("could not load " + src)); };
            document.head.appendChild(tag);
          });
        }

        // evalScope copies every Strudel export onto globalThis, so once the
        // runtime has booted we can call samples()/getAudioContext() directly.
        function waitForGlobals(timeoutMs) {
          var deadline = Date.now() + timeoutMs;
          return new Promise(function (resolve, reject) {
            (function check() {
              if (typeof globalThis.samples === "function") return resolve();
              if (Date.now() > deadline) return reject(new Error("strudel globals never appeared"));
              setTimeout(check, 50);
            })();
          });
        }

        function applySamples(payload) {
          if (!payload || !payload.baseUrl || typeof globalThis.samples !== "function") return;
          var map = {};
          var count = 0;
          (payload.banks || []).forEach(function (bank) {
            if (!bank || !bank.name || !bank.files || bank.files.length === 0) return;
            // Absolute URLs, and ending in the real file name so anything that
            // sniffs the extension still sees ".wav" and friends.
            map[bank.name] = bank.files.map(function (file) {
              var leaf = file.split("/").pop();
              return location.origin + payload.baseUrl +
                encodeURIComponent(file) + "&f=" + encodeURIComponent(leaf);
            });
            count += bank.files.length;
          });
          if (count === 0) return;
          Promise.resolve(globalThis.samples(map))
            .then(function () {
              post({ type: "samples", banks: Object.keys(map).length, files: count });
              return warmSamples(map);
            })
            .catch(function (error) { post({ type: "error", stage: "samples", message: String(error) }); });
        }

        // samples() only registers the banks — superdough fetches and decodes
        // a sound lazily, on its first trigger. So a large loop can lose a
        // race against the transport: the sampler logs "loading sound X took
        // too long" and drops that note. It is worst for exactly the sounds
        // you notice, because big files are usually the musical centrepiece
        // and often play on bar 0; a dropped hit on a sample that only
        // retriggers every 8 bars leaves a long, obvious hole.
        //
        // loadBuffer() fills the same loadCache the trigger path reads, so
        // decoding every bank up front means the first bar plays complete.
        // Best-effort and non-blocking: a file that fails here just falls
        // back to being fetched on demand, exactly as before.
        function warmSamples(map) {
          if (typeof globalThis.loadBuffer !== "function") return null;
          if (typeof globalThis.getAudioContext !== "function") return null;
          var context = globalThis.getAudioContext();
          var pending = [];
          Object.keys(map).forEach(function (bank) {
            map[bank].forEach(function (url) {
              try {
                pending.push(
                  Promise.resolve(globalThis.loadBuffer(url, context, bank)).catch(function () {}),
                );
              } catch (error) {
                /* a malformed url should not stop the rest warming */
              }
            });
          });
          if (pending.length === 0) return null;
          return Promise.all(pending).then(function () {
            post({ type: "samplesWarm", files: pending.length });
          });
        }

        // Follow the BB app's light/dark mode. setTheme swaps the whole
        // CodeMirror theme (syntax included); the extra CSS pins the editor
        // surface to the host's own background so it blends with the panel.
        function applyTheme(payload) {
          themeState = payload;
          var dark = !!payload.dark;
          var background = payload.background || (dark ? "#161616" : "#ffffff");
          var foreground = payload.foreground || (dark ? "#e6e6e6" : "#111111");

          document.documentElement.style.colorScheme = dark ? "dark" : "light";
          document.documentElement.classList.toggle("dark", dark);

          var style = document.getElementById("bb-theme");
          if (!style) {
            style = document.createElement("style");
            style.id = "bb-theme";
            document.head.appendChild(style);
          }
          style.textContent = [
            "html, body { background: " + background + "; }",
            ".cm-editor, .cm-gutters { background: " + background + " !important; }",
            ".cm-editor .cm-content { caret-color: " + foreground + "; }",
            "#boot { color: " + foreground + "; opacity: 0.6; }",
            "#test-canvas { opacity: " + (dark ? "0.5" : "0.3") + "; }",
          ].join("\\n");

          if (editor && typeof editor.setTheme === "function") {
            try {
              editor.setTheme(dark ? "strudelTheme" : "githubLight");
            } catch (error) {
              post({ type: "error", stage: "theme", message: String(error) });
            }
          }
        }

        function resumeAudio() {
          try {
            if (typeof globalThis.getAudioContext === "function") {
              var context = globalThis.getAudioContext();
              if (context && context.state === "suspended") context.resume();
            }
          } catch (error) {
            /* nothing to resume yet */
          }
          ensureWorklets();
        }

        // Superdough's worklet-backed effects — shape, crush, coarse, distort,
        // the whole tremolo family, ftype('24db')'s ladder filter, and the
        // supersaw/pulse/bytebeat oscillators — each construct an
        // AudioWorkletNode at trigger time, which requires
        // audioWorklet.addModule() to have run. That call lives in
        // superdough's initAudio(), and <strudel-editor> never invokes it: the
        // component boots the editor and prebakes the sample banks, but
        // nothing initialises audio. Without this, every one of those effects
        // throws "AudioWorklet does not have a valid AudioWorkletGlobalScope"
        // inside getTrigger and its track goes silent — no error surfaces in
        // the panel, the transport still runs, and the song looks like it is
        // playing. Idempotent: superdough only loads the modules once.
        var workletsPending = false;
        var workletsLoaded = false;
        function ensureWorklets() {
          if (workletsLoaded || workletsPending) return;
          if (typeof globalThis.initAudio !== "function") {
            post({
              type: "error",
              stage: "worklets",
              message: "initAudio() is unavailable; worklet effects will be silent",
            });
            return;
          }
          workletsPending = true;
          Promise.resolve(globalThis.initAudio()).then(
            function () {
              workletsPending = false;
              workletsLoaded = true;
            },
            function (error) {
              // Left un-loaded so the next play retries it.
              workletsPending = false;
              post({
                type: "error",
                stage: "worklets",
                message: String((error && error.message) || error),
              });
            },
          );
        }

        // StrudelMirror exposes the document as .code; fall back to the
        // underlying CodeMirror view if that ever stops being true.
        function currentCode() {
          if (!editor) return null;
          try {
            if (typeof editor.code === "string") return editor.code;
            var view = editor.editor;
            if (view && view.state) return view.state.doc.toString();
          } catch (error) {
            /* the editor is mid-reconfiguration */
          }
          return null;
        }

        function emitCode(code) {
          // lastSentCode stays null until the panel pushes a song, which keeps
          // the placeholder document from being reported as a user edit.
          if (lastSentCode === null) return;
          if (typeof code !== "string" || code === lastSentCode) return;
          lastSentCode = code;
          post({ type: "code", code: code });
        }

        function handle(event) {
          if (!event.data || event.data.source !== "strudel-panel") return;
          var message = event.data;
          if (message.type === "samples") {
            if (ready) applySamples(message); else pendingSamples = message;
            return;
          }
          if (message.type === "theme") {
            // The CSS half applies immediately; setTheme waits for the editor.
            applyTheme(message);
            return;
          }
          if (!editor) return;
          if (message.type === "setCode") {
            lastSentCode = message.code;
            editor.setCode(message.code);
            if (message.evaluate) { resumeAudio(); editor.evaluate(); }
            return;
          }
          if (message.type === "evaluate") { resumeAudio(); editor.evaluate(); return; }
          if (message.type === "stop") { editor.stop(); return; }
          if (message.type === "getCode") { post({ type: "code", code: currentCode() }); return; }
        }

        window.addEventListener("message", handle);

        loadScript("./runtime.js")
          .catch(function () { return loadScript(CDN); })
          .then(function () {
            var element = document.getElementById("editor");
            // connectedCallback builds the editor on a macrotask, so poll for it.
            return new Promise(function (resolve, reject) {
              var deadline = Date.now() + 15000;
              (function check() {
                if (element.editor) return resolve(element.editor);
                if (Date.now() > deadline) return reject(new Error("editor never initialised"));
                setTimeout(check, 30);
              })();
            });
          })
          .then(function (instance) {
            editor = instance;
            // The web component re-broadcasts StrudelMirror state as an
            // "update" CustomEvent — the public hook, so we do not have to
            // reach into the instance.
            document.getElementById("editor").addEventListener("update", function (event) {
              var state = event.detail || {};
              post({
                type: "state",
                started: !!state.started,
                error: state.error ? String(state.error.message || state.error) : null,
                pending: !!state.pending,
              });
            });
            // Local edits are polled rather than hooked so the panel can save
            // whatever the user typed inside the embedded editor.
            codeTimer = setInterval(function () { emitCode(currentCode()); }, 700);
            // prebake registers the default banks and populates the globals.
            var prebake = window.strudel && window.strudel.prebake;
            return Promise.resolve(prebake ? prebake() : null)
              .catch(function () { /* default banks are best-effort */ })
              .then(function () { return waitForGlobals(20000); })
              // Register the audio worklets up front rather than on first
              // play, so the very first evaluation already has them.
              .then(function () { ensureWorklets(); });
          })
          .then(function () {
            ready = true;
            document.getElementById("boot").hidden = true;
            if (pendingSamples) { applySamples(pendingSamples); pendingSamples = null; }
            // Re-run so the editor picks up a theme that arrived before it.
            if (themeState) applyTheme(themeState);
            post({ type: "ready" });
          })
          .catch(function (error) { fail("boot", error); });
      })();
    </script>
  </body>
</html>
`;
