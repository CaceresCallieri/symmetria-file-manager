import { basename } from "node:path";
import type { ActionRequest } from "@symmetria/fm-core/fileActions";
import type { FileActionService } from "@symmetria/fm-main/fileActions";

const archiveOperations = new Map<ActionRequest["action"], string>([
  ["extract", "Extraction"],
  ["compress", "Compression"],
]);

export type ArchiveNotify = (title: string, body: string) => void;

export function notifyingFileActions(
  actions: FileActionService,
  send: ArchiveNotify,
): FileActionService {
  return {
    inspect: actions.inspect,
    async execute(request, signal) {
      const operation = archiveOperations.get(request.action);
      if (!operation) return actions.execute(request, signal);
      const reply = await actions.execute(request, signal);
      if (!signal.aborted) {
        try {
          send(`${operation} complete`, notificationBody(reply.outputs));
        } catch (cause) {
          // Notification delivery must not change the result of an archive operation.
          console.error("Archive notification:", cause);
        }
      }
      return reply;
    },
  };
}

function notificationBody(outputs: readonly string[]): string {
  const first = outputs[0];
  if (outputs.length === 1 && first) return `${basename(first)} is ready.`;
  if (outputs.length > 1) return `${outputs.length} outputs are ready.`;
  return "Your files are ready.";
}
