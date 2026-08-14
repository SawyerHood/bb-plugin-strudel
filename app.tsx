// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Sawyer Hood

// bb-plugin-strudel — frontend entry.
//
// One nav panel that owns the whole Strudel surface. The panel component
// renders full-bleed under the shared app header, so it does its own layout.
import { definePluginApp } from "@get-bb/plugin-sdk/app";
import { StrudelPanel } from "@/components/strudel/panel";

export default definePluginApp((app) => {
  app.slots.navPanel({
    id: "strudel",
    title: "Strudel",
    icon: "AudioLines",
    path: "repl",
    component: StrudelPanel,
  });
});
