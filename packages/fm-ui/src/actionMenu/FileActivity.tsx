import type { useArchiveActivity } from "./useArchiveActivity.ts";

export function FileActivity({
  archive,
  opening,
}: {
  readonly archive: ReturnType<typeof useArchiveActivity>;
  readonly opening: boolean;
}) {
  const { activity } = archive;
  if (!activity && !opening) return null;

  return (
    <div className="status-bar__activity">
      {activity?.status === "failed" ? (
        <>
          <span className="status-bar__activity-error" role="alert" title={activity.error}>
            {activity.error}
          </span>
          <button type="button" aria-label="Dismiss archive error" onClick={archive.dismiss}>
            ×
          </button>
        </>
      ) : null}
      {opening ? (
        <span
          className="status-bar__spinner"
          role="status"
          aria-label="Opening file"
          title="Opening file…"
        />
      ) : null}
      {activity?.status === "running" ? (
        <ArchiveProgress activity={activity} onStop={archive.stop} />
      ) : null}
    </div>
  );
}

type RunningArchive = Extract<
  ReturnType<typeof useArchiveActivity>["activity"],
  { readonly status: "running" }
>;

function ArchiveProgress({
  activity,
  onStop,
}: {
  readonly activity: RunningArchive;
  onStop(): void;
}) {
  const action = activity.action === "extract" ? "Extracting" : "Compressing";
  const title = `${activity.stopping ? "Stopping" : action} ${activity.label}`;
  return (
    <button
      type="button"
      className="status-bar__archive-stop"
      aria-label={activity.stopping ? title : `Stop ${action.toLowerCase()} ${activity.label}`}
      title={activity.stopping ? title : `${title} · Click to stop`}
      disabled={activity.stopping}
      onClick={onStop}
    >
      <span className="status-bar__spinner" aria-hidden="true" />
    </button>
  );
}
