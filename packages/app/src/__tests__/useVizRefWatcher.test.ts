/**
 * useVizRefWatcher — a referenced viz file re-registers, when it is edited,
 * under the name `registerAllVizFiles` gave it. A hydra file beside a p5 file
 * of the same basename is `scope:hydra`; the bare `scope` stays the p5 sketch.
 */
import { cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createWorkspaceFile,
  deleteWorkspaceFile,
  getNamedViz,
  listNamedVizNames,
  registerPresetAsNamedViz,
  setContent,
  unregisterNamedViz,
  VizPresetStore,
  type VizPreset,
} from "@stave/editor";
import { useVizRefWatcher } from "../useVizRefWatcher";

const EDITED = "s.osc(20).out()";

// jsdom has no IndexedDB: the preset store keeps its presets in a Map.
const presets = new Map<string, VizPreset>();

/**
 * The sweep's registration of the p5 sketch, which an edit of the hydra twin
 * must leave alone.
 */
const p5Preset: VizPreset = {
  id: "scope_p5",
  name: "scope",
  renderer: "p5",
  code: "function draw() {}",
  requires: [],
  createdAt: 0,
  updatedAt: 0,
};

beforeEach(() => {
  presets.clear();
  vi.spyOn(VizPresetStore, "get").mockImplementation(async (id) => presets.get(id));
  vi.spyOn(VizPresetStore, "put").mockImplementation(async (preset) => {
    presets.set(preset.id, preset);
  });
  createWorkspaceFile("song", "song.strudel", '$: s("bd").viz("scope:hydra")', "strudel");
  createWorkspaceFile("p5", "scope.p5", p5Preset.code, "p5js", { presetId: "scope_p5" });
  createWorkspaceFile("hydra", "scope.hydra", "s.osc(10).out()", "hydra", { presetId: "scope_hydra" });
  registerPresetAsNamedViz(p5Preset);
});

afterEach(() => {
  cleanup();
  for (const id of ["song", "p5", "hydra"]) deleteWorkspaceFile(id);
  for (const name of listNamedVizNames()) unregisterNamedViz(name);
  vi.restoreAllMocks();
});

/** The edit was saved to its preset, and the registration after it has run. */
async function recompiled(presetId = "scope_hydra", code = EDITED): Promise<void> {
  await vi.waitFor(() => expect(presets.get(presetId)?.code).toBe(code));
  await new Promise((resolve) => setTimeout(resolve, 0));
}

describe("editing the hydra twin of a p5 sketch", () => {
  it("registers it as `scope:hydra` and leaves `scope` to the p5 sketch", async () => {
    const sketch = getNamedViz("scope");
    renderHook(() => useVizRefWatcher("song"));
    setContent("hydra", EDITED);
    await recompiled();
    expect(listNamedVizNames().sort()).toEqual(["scope", "scope:hydra"]);
    expect(getNamedViz("scope:hydra")?.renderer).toBe("hydra");
    expect(getNamedViz("scope")).toBe(sketch);
  });

  it("registers nothing when the file is deleted before its preset is read back", async () => {
    const sketch = getNamedViz("scope");
    renderHook(() => useVizRefWatcher("song"));
    setContent("hydra", EDITED);
    deleteWorkspaceFile("hydra");
    await recompiled();
    expect(listNamedVizNames()).toEqual(["scope"]);
    expect(getNamedViz("scope")).toBe(sketch);
  });
});

describe("editing the p5 sketch", () => {
  it("replaces `scope` with the edited sketch and registers no other name", async () => {
    const sketch = getNamedViz("scope");
    const edited = "function draw() { clear() }";
    setContent("song", '$: s("bd").viz("scope")');
    renderHook(() => useVizRefWatcher("song"));
    setContent("p5", edited);
    await recompiled("scope_p5", edited);
    expect(listNamedVizNames()).toEqual(["scope"]);
    expect(getNamedViz("scope")?.renderer).toBe("p5");
    expect(getNamedViz("scope")).not.toBe(sketch);
  });
});
