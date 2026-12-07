import type { Result } from "@symmetria/fm-core/contract";
import type { ActionReply, ActionRequest } from "@symmetria/fm-core/fileActions";
import { basename } from "@symmetria/fm-core/pane";
import { useEffect, useRef, useState } from "react";
import { useFileManagerIo } from "../IoContext.tsx";

type ArchiveRequest = ActionRequest & { readonly action: "extract" | "compress" };
type ArchiveActivity = {
  readonly action: ArchiveRequest["action"];
  readonly label: string;
} & (
  | { readonly status: "running"; readonly stopping: boolean }
  | { readonly status: "failed"; readonly error: string }
);

export function useArchiveActivity() {
  const io = useFileManagerIo();
  const [state, setState] = useState<{
    readonly io: typeof io;
    readonly activity: ArchiveActivity | null;
  }>({ io, activity: null });
  const running = useRef<{ readonly io: typeof io; readonly id: string } | null>(null);
  const activity = state.io === io ? state.activity : null;

  useEffect(
    () => () => {
      const current = running.current;
      if (current?.io === io) {
        running.current = null;
        void io.cancelFileAction(current.id);
      }
    },
    [io],
  );

  const settle = (id: string, next: ArchiveActivity | null, done?: () => void) => {
    if (running.current?.io !== io || running.current.id !== id) return;
    running.current = null;
    done?.();
    setState({ io, activity: next });
  };

  return {
    activity,
    start(request: ArchiveRequest, onComplete?: (outputs: readonly string[]) => void): boolean {
      if (running.current?.io === io) return false;
      running.current = { io, id: request.id };
      const { action } = request;
      const label = archiveLabel(request);
      setState({ io, activity: { action, label, status: "running", stopping: false } });
      void io.executeFileAction(request).then(
        (reply) => {
          const next = activityFromReply(reply, action, label);
          settle(request.id, next, reply.ok ? () => onComplete?.(reply.value.outputs) : undefined);
        },
        (cause: unknown) => {
          const error = cause instanceof Error ? cause.message : String(cause);
          settle(request.id, { action, label, status: "failed", error });
        },
      );
      return true;
    },
    stop() {
      const current = running.current;
      if (current?.io !== io) return;
      setState((prev) =>
        prev.io === io && prev.activity?.status === "running"
          ? { io, activity: { ...prev.activity, stopping: true } }
          : prev,
      );
      void io.cancelFileAction(current.id);
    },
    dismiss() {
      setState((prev) =>
        prev.io === io && prev.activity?.status === "running" ? prev : { io, activity: null },
      );
    },
  };
}

function activityFromReply(
  reply: Result<ActionReply>,
  action: ArchiveRequest["action"],
  label: string,
): ArchiveActivity | null {
  if (reply.ok || reply.error.code === "cancelled") return null;
  return { action, label, status: "failed", error: reply.error.message };
}

function archiveLabel(request: ArchiveRequest): string {
  if (request.action === "compress") return basename(request.destination);
  if (request.paths.length === 1) return basename(request.paths[0] ?? "");
  return `${request.paths.length} archives`;
}
