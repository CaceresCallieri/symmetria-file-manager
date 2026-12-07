import type { ActionReply, ActionRequest } from "@symmetria/fm-core/fileActions";
import { MACHINE_OPEN_CHANNEL } from "@symmetria/fm-core/machines";
import type { FileActionService } from "@symmetria/fm-main/fileActions";
import { REQUEST_CHANNELS } from "@symmetria/fm-main/ipc/channels";
import {
  createRegistry,
  type IpcHandler,
  type SenderHandle,
} from "@symmetria/fm-main/ipc/register";
import { operations } from "@symmetria/fm-main/ops";
import { searchPool } from "@symmetria/fm-main/search";
import { describe, expect, it } from "vitest";
import { notifyingFileActions } from "../src/main/archiveNotifications.ts";
import { MachineHost } from "../src/main/remote/host.ts";

function request(action: ActionRequest["action"], paths = ["/tmp/archive.zip"]): ActionRequest {
  return {
    id: "job-1",
    action,
    paths,
    choice: "",
    destination: action === "compress" ? "/tmp/out.zip" : "/tmp",
    format: "zip",
    makeExecutable: false,
    prefix: "",
  };
}

function stubService(
  execute: (req: ActionRequest, signal: AbortSignal) => Promise<ActionReply>,
): FileActionService {
  return {
    inspect: async () => {
      throw new Error("unexpected inspect");
    },
    execute,
  };
}

describe("notifyingFileActions", () => {
  it("notifies with the output basename on single extraction or compression success", async () => {
    const sent: Array<{ title: string; body: string }> = [];
    const service = notifyingFileActions(
      stubService(async (req) => ({
        message: "ok",
        outputs: [req.action === "extract" ? "/home/jc/Downloads/big-game" : "/home/jc/bundle.zip"],
      })),
      (title, body) => sent.push({ title, body }),
    );

    const extractReply = await service.execute(request("extract"), new AbortController().signal);
    expect(extractReply.outputs).toEqual(["/home/jc/Downloads/big-game"]);
    expect(sent[0]).toEqual({ title: "Extraction complete", body: "big-game is ready." });

    await service.execute(request("compress"), new AbortController().signal);
    expect(sent[1]).toEqual({ title: "Compression complete", body: "bundle.zip is ready." });
  });

  it("summarizes multiple outputs and falls back when outputs are empty", async () => {
    const sent: Array<{ title: string; body: string }> = [];
    let outputs: string[] = ["/tmp/a", "/tmp/b"];
    const service = notifyingFileActions(
      stubService(async () => ({ message: "ok", outputs })),
      (title, body) => sent.push({ title, body }),
    );

    await service.execute(request("extract"), new AbortController().signal);
    outputs = [];
    await service.execute(request("extract"), new AbortController().signal);

    expect(sent).toEqual([
      { title: "Extraction complete", body: "2 outputs are ready." },
      { title: "Extraction complete", body: "Your files are ready." },
    ]);
  });

  it("does not notify for non-archive actions, failures, or aborted signals", async () => {
    const sent: Array<{ title: string; body: string }> = [];
    const controller = new AbortController();
    const service = notifyingFileActions(
      stubService(async (req) => {
        if (req.action === "compress") throw new Error("disk full");
        if (req.action === "extract") controller.abort();
        return { message: "ok", outputs: ["/tmp/out"] };
      }),
      (title, body) => sent.push({ title, body }),
    );

    await service.execute(request("run"), new AbortController().signal);
    await expect(
      service.execute(request("compress"), new AbortController().signal),
    ).rejects.toThrow("disk full");
    await service.execute(request("extract"), controller.signal);

    expect(sent).toEqual([]);
  });

  it("preserves the archive result if notification delivery throws", async () => {
    const service = notifyingFileActions(
      stubService(async () => ({ message: "Extracted", outputs: ["/tmp/out"] })),
      () => {
        throw new Error("dbus unavailable");
      },
    );

    const reply = await service.execute(request("extract"), new AbortController().signal);
    expect(reply).toEqual({ message: "Extracted", outputs: ["/tmp/out"] });
  });

  it("cancels both direct and machine-scoped archive jobs on resident hide without notifying", async () => {
    const handlers = new Map<string, IpcHandler>();
    const surface = {
      handle: (channel: string, handler: IpcHandler) => {
        handlers.set(channel, handler);
      },
      removeHandler: (channel: string) => {
        handlers.delete(channel);
      },
    };
    const sent: Array<{ title: string; body: string }> = [];
    const signals = new Map<string, AbortSignal>();
    const pending: FileActionService = notifyingFileActions(
      stubService(
        (req, signal) =>
          new Promise((resolve, reject) => {
            signals.set(req.id, signal);
            signal.addEventListener("abort", () => reject(new Error("Cancelled.")), { once: true });
            if (req.id === "other-job") {
              setTimeout(() => resolve({ message: "ok", outputs: ["/tmp/other"] }), 30);
            }
          }),
      ),
      (title, body) => sent.push({ title, body }),
    );
    const owner: SenderHandle = { send() {} };
    const other: SenderHandle = { send() {} };
    const host = new MachineHost(null, () => false);
    const registry = createRegistry(host.wrap(surface), {
      previewUrlFor: (token) => `fm-preview://token/${token}`,
      operations,
      clipboard: { copyText: () => null, copyImage: () => null },
      searchPool,
      fileActions: pending,
    });
    host.bindRegistry(registry);

    const invoke = (channel: string, payload: unknown, sender: SenderHandle) => {
      const handler = handlers.get(channel);
      if (!handler) throw new Error(`Missing handler: ${channel}`);
      return handler(payload, sender);
    };
    const opened = await invoke(MACHINE_OPEN_CHANNEL, { machine: "local" }, owner);
    expect(opened.ok).toBe(true);
    const fmContext = opened.ok ? (opened.value as { id: string }).id : "";

    const directJob = invoke(
      REQUEST_CHANNELS.fileActionExecute,
      { ...request("extract"), id: "direct-job" },
      owner,
    );
    const scopedJob = invoke(
      REQUEST_CHANNELS.fileActionExecute,
      { fmContext, payload: { ...request("extract"), id: "scoped-job" } },
      owner,
    );
    const otherJob = invoke(
      REQUEST_CHANNELS.fileActionExecute,
      { ...request("extract"), id: "other-job" },
      other,
    );

    host.cancelOwnerFileActions(owner);

    const [directReply, scopedReply, otherReply] = await Promise.all([
      directJob,
      scopedJob,
      otherJob,
    ]);
    expect(directReply.ok).toBe(false);
    if (!directReply.ok) expect(directReply.error.code).toBe("cancelled");
    expect(scopedReply.ok).toBe(false);
    if (!scopedReply.ok) expect(scopedReply.error.code).toBe("cancelled");
    expect(otherReply.ok).toBe(true);
    expect(signals.get("direct-job")?.aborted).toBe(true);
    expect(signals.get("scoped-job")?.aborted).toBe(true);
    expect(sent).toEqual([{ title: "Extraction complete", body: "other is ready." }]);

    // Resident machine context remains open after cancelling its file actions.
    const stillOpen = await invoke(
      REQUEST_CHANNELS.fileActionCancel,
      { fmContext, payload: { id: "none" } },
      owner,
    );
    expect(stillOpen.ok).toBe(true);
    registry.dispose();
  });
});
