import * as fs from "fs/promises";
import * as path from "path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const vscodeMock = vi.hoisted(() => {
  class Uri {
    constructor(public readonly fsPath: string) {}
    static parse(value: string) {
      return new Uri(value);
    }
    static file(fsPath: string) {
      return new Uri(fsPath);
    }
  }

  return {
    Uri,
    commands: {
      executeCommand: vi.fn(),
      registerCommand: vi.fn(
        (_command: string, _handler: (...args: any[]) => Promise<void>) => ({
          dispose: vi.fn(),
        }),
      ),
    },
    ProgressLocation: { Window: 10 },
    window: {
      showErrorMessage: vi.fn(),
      showQuickPick: vi.fn(),
      showWarningMessage: vi.fn(),
      withProgress: vi.fn(async (_options, task: () => Promise<void>) => task()),
    },
  };
});

vi.mock("vscode", () => vscodeMock);
vi.mock("fs/promises", () => ({ rm: vi.fn() }));

import type { Deps } from "../../../app/types";
import { SystemChangelist } from "../../../core/changelist/systemChangelist";
import { GitShowContentProvider } from "../../../adapters/vscode/gitShowContentProvider";
import { registerCommands } from "../../../registration/registerCommands";

describe("single-file staging commands", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal("process", { ...process, platform: "win32" });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it.each([
    ["gitWorklists.selectFile", "stagePaths"],
    ["gitWorklists.unselectFile", "unstagePaths"],
  ] as const)("%s handles tree nodes and URIs with different drive casing", async (command, operation) => {
    const deps: any = {
      context: { subscriptions: [] },
      repoRoot: "C:/Users/Test/repo",
      stagePaths: { run: vi.fn(async () => {}) },
      unstagePaths: { run: vi.fn(async () => {}) },
      coordinator: { requestNow: vi.fn(async () => {}) },
    };
    registerCommands(deps);
    const registration = vscodeMock.commands.registerCommand.mock.calls.find(
      ([name]) => name === command,
    );
    expect(registration).toBeDefined();
    const handler = registration![1];
    const uri = vscodeMock.Uri.file("c:\\Users\\Test\\repo\\src\\App.ts");

    await handler({ resourceUri: uri });
    expect(deps[operation].run).toHaveBeenCalledWith(deps.repoRoot, ["src/App.ts"]);
    expect(deps.coordinator.requestNow).toHaveBeenCalledTimes(1);

    await handler(uri);
    expect(deps[operation].run).toHaveBeenCalledTimes(2);
    expect(deps.coordinator.requestNow).toHaveBeenCalledTimes(2);

    await handler(vscodeMock.Uri.file("c:\\Users\\Test\\repo-other\\App.ts"));
    expect(deps[operation].run).toHaveBeenCalledTimes(2);
    expect(deps.coordinator.requestNow).toHaveBeenCalledTimes(2);
    expect(vscodeMock.window.showErrorMessage).not.toHaveBeenCalled();
  });
});

describe("worklist commands", () => {
  function setup() {
    const deps = {
      context: { subscriptions: [] },
      repoRoot: "/repo",
      git: {
        getStagedPaths: vi.fn(),
        fileExistsAtRef: vi.fn(),
        getStatusPorcelainZ: vi.fn(),
        isNewFileInRepo: vi.fn(),
      },
      stagePaths: { run: vi.fn() },
      unstagePaths: { run: vi.fn() },
      moveFiles: { run: vi.fn() },
      revertPaths: { run: vi.fn() },
      renameMapping: { resolveOldPath: vi.fn() },
      store: { load: vi.fn() },
      coordinator: { requestNow: vi.fn() },
      diffTabTracker: { track: vi.fn() },
    };
    registerCommands(deps as unknown as Deps);

    function command(name: string) {
      const registration = vscodeMock.commands.registerCommand.mock.calls.find(
        ([registeredName]) => registeredName === `gitWorklists.${name}`,
      );
      expect(registration).toBeDefined();
      return registration![1];
    }

    return { deps, command };
  }

  beforeEach(() => {
    vi.resetAllMocks();
  });

  it.each([
    { staged: ["src/a.ts"], operation: "stagePaths", other: "unstagePaths" },
    {
      staged: ["src/a.ts", "src/b.ts"],
      operation: "unstagePaths",
      other: "stagePaths",
    },
  ] as const)("toggles group selection through $operation", async ({
    staged,
    operation,
    other,
  }) => {
    const { deps, command } = setup();
    deps.git.getStagedPaths.mockResolvedValue(new Set(staged));

    await command("toggleGroupSelection")({
      list: { files: ["src\\a.ts", "src/b.ts"] },
    });

    expect(deps[operation].run).toHaveBeenCalledWith("/repo", [
      "src/a.ts",
      "src/b.ts",
    ]);
    expect(deps[other].run).not.toHaveBeenCalled();
    expect(deps.coordinator.requestNow).toHaveBeenCalledOnce();
  });

  it.each(["moveFileToChangelist", "moveGroupToChangelist"])(
    "%s normalizes paths and uses the selected changelist ID",
    async (name) => {
      const { deps, command } = setup();
      deps.store.load.mockResolvedValue({
        version: 1,
        lists: [{ id: "review-id", name: "Review" }],
      });
      vscodeMock.window.showQuickPick.mockResolvedValue({
        id: "review-id",
        label: "Review",
      });

      await command(name)({
        repoRelativePath: "src\\a.ts",
        list: { files: ["src\\a.ts"] },
      });

      expect(vscodeMock.window.showQuickPick).toHaveBeenCalledWith(
        [{ label: "Review", id: "review-id" }],
        { placeHolder: "Move to changelist" },
      );
      expect(deps.moveFiles.run).toHaveBeenCalledWith(
        "/repo",
        ["src/a.ts"],
        "review-id",
      );
      expect(deps.coordinator.requestNow).toHaveBeenCalledOnce();
    },
  );

  it("leaves the file in its changelist when the picker is dismissed", async () => {
    const { deps, command } = setup();

    await command("moveFileToChangelist")({ repoRelativePath: "src/a.ts" });

    expect(deps.moveFiles.run).not.toHaveBeenCalled();
    expect(deps.coordinator.requestNow).not.toHaveBeenCalled();
  });

  it.each(["node", "git status"] as const)(
    "opens a rename diff using the original path from %s",
    async (source) => {
      const { deps, command } = setup();
      const uri = vscodeMock.Uri.file("/repo/src/new.ts");
      const oldPath = "previous folder/old.ts";
      deps.git.fileExistsAtRef.mockImplementation(
        async (_root: string, _ref: string, file: string) => file === oldPath,
      );
      deps.git.getStatusPorcelainZ.mockResolvedValue([
        { path: "src/new.ts", oldPath, x: "R", y: " " },
      ]);

      await command("openDiff")(uri, source === "node" ? oldPath : undefined);

      expect(vscodeMock.commands.executeCommand).toHaveBeenCalledWith(
        "vscode.diff",
        vscodeMock.Uri.parse(
          `${GitShowContentProvider.scheme}:/HEAD/previous%20folder%2Fold.ts`,
        ),
        uri,
        "src/new.ts (HEAD:previous folder/old.ts ↔ Working Tree)",
      );
      expect(deps.diffTabTracker.track).toHaveBeenCalledWith(uri);
      expect(deps.git.getStatusPorcelainZ).toHaveBeenCalledTimes(
        source === "node" ? 0 : 1,
      );
    },
  );

  it("opens an untracked file directly", async () => {
    const { deps, command } = setup();
    const uri = vscodeMock.Uri.file("/repo/new.ts");
    deps.git.fileExistsAtRef.mockResolvedValue(false);
    deps.git.getStatusPorcelainZ.mockResolvedValue([
      { path: "new.ts", x: "?", y: "?" },
    ]);

    await command("openDiff")(uri);

    expect(vscodeMock.commands.executeCommand).toHaveBeenCalledWith(
      "vscode.open",
      uri,
    );
    expect(deps.diffTabTracker.track).not.toHaveBeenCalled();
  });

  it.each([true, false])(
    "discards an unversioned changelist only after confirmation (%s)",
    async (confirmed) => {
      const { deps, command } = setup();
      vscodeMock.window.showWarningMessage.mockResolvedValue(
        confirmed ? "Delete" : undefined,
      );

      await command("changelist.discardAll")({
        list: { id: SystemChangelist.Unversioned, files: ["src\\new.ts"] },
      });

      expect(vscodeMock.window.showWarningMessage).toHaveBeenCalledWith(
        "Delete 1 unversioned file(s)?",
        { modal: true, detail: "src/new.ts" },
        "Delete",
      );
      expect(deps.revertPaths.run).not.toHaveBeenCalled();
      expect(deps.coordinator.requestNow).toHaveBeenCalledTimes(confirmed ? 1 : 0);
      if (confirmed) {
        expect(fs.rm).toHaveBeenCalledExactlyOnceWith(
          path.join("/repo", "src/new.ts"),
          { recursive: true, force: true },
        );
      } else {
        expect(fs.rm).not.toHaveBeenCalled();
      }
    },
  );

  it.each([true, false])(
    "discards tracked changes only after every confirmation (%s)",
    async (confirmed) => {
      const { deps, command } = setup();
      deps.renameMapping.resolveOldPath.mockReturnValueOnce("old.ts");
      deps.git.isNewFileInRepo
        .mockResolvedValueOnce(true)
        .mockResolvedValueOnce(false);
      vscodeMock.window.showWarningMessage
        .mockResolvedValueOnce("Delete")
        .mockResolvedValueOnce("Discard")
        .mockResolvedValueOnce(confirmed ? "Discard" : undefined);

      await command("changelist.discardAll")({
        list: {
          id: SystemChangelist.Default,
          files: ["renamed.ts", "added.ts", "modified.ts"],
        },
      });

      expect(vscodeMock.window.showWarningMessage.mock.calls.map(
        ([, options]) => options.detail,
      )).toEqual(["added.ts", "renamed.ts", "modified.ts"]);
      expect(fs.rm).not.toHaveBeenCalled();
      expect(deps.coordinator.requestNow).toHaveBeenCalledTimes(confirmed ? 1 : 0);
      if (confirmed) {
        expect(deps.revertPaths.run).toHaveBeenCalledExactlyOnceWith("/repo", [
          "renamed.ts",
          "added.ts",
          "modified.ts",
        ]);
      } else {
        expect(deps.revertPaths.run).not.toHaveBeenCalled();
      }
    },
  );
});
