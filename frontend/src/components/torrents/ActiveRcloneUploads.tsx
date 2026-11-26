import { useEffect, useRef } from "react";
import { useRcloneUploads, useClearCompletedRcloneUploads } from "@/hooks/useRclone";
import { useAppStore } from "@/stores/appStore";
import { formatBytes, formatSpeed } from "@/lib/utils";
import { ProgressBar, Badge } from "@/components/ui";
import { Server } from "lucide-react";
import toast from "react-hot-toast";

export function ActiveRcloneUploads() {
  const { data: uploads } = useRcloneUploads();
  const { mutate: clearCompleted } = useClearCompletedRcloneUploads();
  const markRcloneUploadCompleted = useAppStore((s) => s.markRcloneUploadCompleted);
  const notifiedIdsRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    if (!uploads || uploads.length === 0) {
      notifiedIdsRef.current.clear();
      return;
    }

    let hasFinished = false;
    for (const up of uploads) {
      if (up.status === "completed") {
        hasFinished = true;
        if (!notifiedIdsRef.current.has(up.upload_id)) {
          notifiedIdsRef.current.add(up.upload_id);
          markRcloneUploadCompleted({
            filename: up.filename,
            torrent_hash: up.torrent_hash || undefined,
            remote: up.remote,
            remote_path: up.remote_path,
            target_spec: up.target_spec,
          });
          toast.success(`Rclone upload selesai: ${up.filename} → ${up.target_spec}`, {
            id: `rclone-up-${up.upload_id}`,
          });
        }
      } else if (up.status === "failed") {
        hasFinished = true;
        if (!notifiedIdsRef.current.has(up.upload_id)) {
          notifiedIdsRef.current.add(up.upload_id);
          toast.error(`Rclone upload gagal (${up.filename}): ${up.error || "Unknown error"}`, {
            id: `rclone-up-${up.upload_id}`,
          });
        }
      }
    }

    if (hasFinished) {
      clearCompleted();
    }
  }, [uploads, markRcloneUploadCompleted, clearCompleted]);

  const activeTasks =
    uploads?.filter((up) => up.status === "uploading" || up.status === "pending") || [];

  if (activeTasks.length === 0) {
    return null;
  }

  return (
    <div className="glass rounded-2xl p-4 border border-sky-500/30 bg-sky-500/[0.03] space-y-3 shadow-lg shadow-sky-500/5 transition-all animate-fadeIn">
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-2">
          <div className="w-7 h-7 rounded-lg bg-sky-500/15 flex items-center justify-center text-sky-400">
            <Server className="w-4 h-4 animate-pulse" />
          </div>
          <div>
            <h2 className="text-sm font-semibold text-text-primary flex items-center gap-2">
              Uploading via Rclone
              <span className="w-2 h-2 rounded-full bg-sky-400 animate-ping" />
            </h2>
            <p className="text-xs text-text-muted">
              {activeTasks.length} active rclone task{activeTasks.length > 1 ? "s" : ""}
            </p>
          </div>
        </div>
        <Badge variant="info" className="font-mono text-xs">
          {activeTasks.length} Active
        </Badge>
      </div>

      <div className="space-y-2.5">
        {activeTasks.map((up) => (
          <div
            key={up.upload_id}
            className="p-3 rounded-xl bg-surface-elevated/90 border border-glass-border space-y-2"
          >
            <div className="flex items-center justify-between gap-3">
              <div className="min-w-0 flex-1">
                <p className="text-sm font-medium text-text-primary truncate" title={up.filename}>
                  {up.filename}
                </p>
                <div className="flex items-center flex-wrap gap-2 mt-0.5 text-xs text-text-muted font-mono">
                  <span className="text-sky-400">{up.target_spec}</span>
                  <span>
                    · {formatBytes(up.bytes_uploaded)} / {formatBytes(up.total_bytes)}
                  </span>
                  {up.speed_bytes_sec > 0 && (
                    <span>· {formatSpeed(up.speed_bytes_sec)}</span>
                  )}
                </div>
              </div>
              <Badge variant="info" className="gap-1 animate-pulse flex-shrink-0">
                <span>{Math.round(up.progress_percent)}%</span>
              </Badge>
            </div>
            <ProgressBar value={up.progress_percent} size="sm" showLabel variant="accent" />
          </div>
        ))}
      </div>
    </div>
  );
}
