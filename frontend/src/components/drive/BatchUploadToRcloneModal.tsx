import { useState } from "react";
import { useNavigate } from "react-router-dom";
import { Modal } from "@/components/ui/Modal";
import { RcloneFolderPickerModal } from "./RcloneFolderPickerModal";
import { useBatchUploadToRclone, useRcloneConfig, useRcloneFiles } from "@/hooks/useRclone";
import { useAppStore } from "@/stores/appStore";
import { formatBytes } from "@/lib/utils";
import type { TorrentItem } from "@/types";
import type { BatchUploadItem } from "./BatchUploadToDriveModal";
import {
  FolderOpen,
  Upload,
  Loader2,
  CheckCircle2,
  AlertCircle,
  FileCheck2,
  Server,
  AlertTriangle,
  Settings,
} from "lucide-react";

interface BatchUploadToRcloneModalProps {
  open: boolean;
  onClose: () => void;
  torrents?: TorrentItem[];
  items?: BatchUploadItem[];
  allSelectedCount?: number;
  onSuccess?: () => void;
}

export function BatchUploadToRcloneModal({
  open,
  onClose,
  torrents = [],
  items,
  allSelectedCount,
  onSuccess,
}: BatchUploadToRcloneModalProps) {
  const navigate = useNavigate();
  const { data: rcloneConfig, isLoading: configLoading } = useRcloneConfig();
  const rcloneDefaultRemote = useAppStore((s) => s.rcloneDefaultRemote);
  const rcloneDefaultPath = useAppStore((s) => s.rcloneDefaultPath);
  const setRcloneDefaultTarget = useAppStore((s) => s.setRcloneDefaultTarget);
  const completedRcloneUploads = useAppStore((s) => s.completedRcloneUploads);

  const remotes = rcloneConfig?.remotes_detail?.length
    ? rcloneConfig.remotes_detail
    : (rcloneConfig?.remotes || []).map((name) => ({ name, type: null }));
  const isConfigured = Boolean(rcloneConfig?.configured && remotes.length > 0);

  const initialRemote =
    rcloneDefaultRemote && remotes.some((r) => r.name === rcloneDefaultRemote)
      ? rcloneDefaultRemote
      : remotes[0]?.name || "";

  const [selectedRemote, setSelectedRemote] = useState<string>("");
  const effectiveRemote =
    selectedRemote && remotes.some((r) => r.name === selectedRemote)
      ? selectedRemote
      : initialRemote;
  const effectiveRemoteObj = remotes.find((r) => r.name === effectiveRemote);
  const isS3Remote = effectiveRemoteObj?.type?.toLowerCase() === "s3";

  const [targetPath, setTargetPath] = useState<string>(rcloneDefaultPath || "");
  const [userEditedPath, setUserEditedPath] = useState(false);
  const [showFolderPicker, setShowFolderPicker] = useState(false);
  const [setAsDefault, setSetAsDefault] = useState(false);

  const { data: s3RootData, isLoading: s3BucketsLoading } = useRcloneFiles(
    effectiveRemote,
    "",
    true,
    open && isConfigured && isS3Remote
  );
  const s3Buckets = (s3RootData?.items || []).filter((it) => it.is_directory);

  const displayTargetPath =
    userEditedPath || targetPath.trim()
      ? targetPath
      : isS3Remote && s3Buckets.length > 0
        ? s3Buckets[0].name
        : "";

  const batchUploadMutation = useBatchUploadToRclone();

  const uploadItems: BatchUploadItem[] =
    items && items.length > 0
      ? items
      : torrents.map((t) => ({
          filePath:
            t.content_path ||
            (t.save_path.endsWith("/")
              ? `${t.save_path}${t.name}`
              : `${t.save_path}/${t.name}`),
          torrentHash: t.hash,
          name: t.name,
          size: t.total_size,
        }));

  const totalBytes = uploadItems.reduce((acc, it) => acc + (it.size || 0), 0);
  const skippedCount =
    allSelectedCount && allSelectedCount > uploadItems.length
      ? allSelectedCount - uploadItems.length
      : 0;
  const cleanTargetPath = displayTargetPath.trim().replace(/^\/+|\/+$/g, "");
  const missingS3Bucket = isS3Remote && !cleanTargetPath;

  const handleUpload = () => {
    if (!isConfigured || !effectiveRemote || uploadItems.length === 0 || missingS3Bucket) return;
    if (setAsDefault) {
      setRcloneDefaultTarget(effectiveRemote, cleanTargetPath);
    }

    batchUploadMutation.mutate(
      {
        items: uploadItems.map((it) => ({
          filePath: it.filePath,
          torrentHash: it.torrentHash,
          name: it.name,
        })),
        remote: effectiveRemote,
        remotePath: cleanTargetPath,
      },
      {
        onSuccess: (data) => {
          if (data.some((r) => !r.error)) {
            onSuccess?.();
            onClose();
          }
        },
      }
    );
  };

  return (
    <>
      <Modal open={open} onClose={onClose} title="Batch Upload to Rclone Remote" size="lg">
        {configLoading ? (
          <div className="flex items-center justify-center py-10">
            <Loader2 className="w-6 h-6 text-accent animate-spin" />
          </div>
        ) : !isConfigured ? (
          <div className="space-y-4">
            <div className="p-4 rounded-xl bg-amber-500/10 border border-amber-500/30 space-y-2">
              <div className="flex items-center gap-2 text-amber-300 font-semibold text-sm">
                <AlertTriangle className="w-4 h-4 flex-shrink-0" />
                <span>rclone.conf Belum Dikonfigurasi</span>
              </div>
              <p className="text-xs text-text-secondary leading-relaxed">
                Silakan pasang <span className="font-mono text-text-primary">rclone.conf</span>{" "}
                di halaman Settings terlebih dahulu sebelum melakukan upload ke rclone remote.
              </p>
            </div>
            <div className="flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={onClose}
                className="min-h-[40px] px-4 rounded-xl text-sm text-text-secondary hover:bg-glass-hover"
              >
                Tutup
              </button>
              <button
                type="button"
                onClick={() => {
                  onClose();
                  navigate("/settings");
                }}
                className="min-h-[40px] px-4 inline-flex items-center gap-2 rounded-xl bg-accent hover:bg-accent-hover text-white text-sm font-medium"
              >
                <Settings className="w-4 h-4" />
                Buka /settings
              </button>
            </div>
          </div>
        ) : (
          <div className="space-y-4">
            <div className="p-3.5 rounded-xl bg-surface-elevated border border-sky-500/30 flex items-center justify-between gap-3">
              <div className="flex items-center gap-2.5">
                <div className="w-8 h-8 rounded-lg bg-sky-500/15 flex items-center justify-center text-sky-400">
                  <FileCheck2 className="w-4 h-4" />
                </div>
                <div>
                  <p className="text-sm font-semibold text-text-primary">
                    {uploadItems.length} Item{uploadItems.length > 1 ? "s" : ""} Selected
                  </p>
                  <p className="text-xs text-text-muted">
                    Total payload: <span className="font-mono">{formatBytes(totalBytes)}</span>
                  </p>
                </div>
              </div>
              <span className="px-2.5 py-1 rounded-full text-xs font-medium bg-sky-500/10 text-sky-400 border border-sky-500/20">
                Rclone Ready
              </span>
            </div>

            {skippedCount > 0 && (
              <div className="flex items-center gap-2 p-3 rounded-xl bg-amber-500/10 border border-amber-500/30 text-xs text-amber-300">
                <AlertCircle className="w-4 h-4 flex-shrink-0" />
                <span>{skippedCount} incomplete item(s) skipped automatically.</span>
              </div>
            )}

            <div className="space-y-1.5">
              <p className="text-xs uppercase tracking-wider text-text-muted font-semibold">
                Selected Items ({uploadItems.length})
              </p>
              <div className="max-h-44 overflow-y-auto space-y-1.5 pr-1 rounded-xl">
                {uploadItems.map((it, idx) => {
                  const uploaded =
                    (it.torrentHash && completedRcloneUploads[it.torrentHash]) ||
                    (it.name && completedRcloneUploads[it.name]);
                  return (
                    <div
                      key={it.filePath || it.torrentHash || idx}
                      className="flex items-center justify-between gap-3 p-2.5 rounded-lg bg-surface-elevated/60 border border-glass-border text-xs"
                    >
                      <div className="min-w-0 flex-1">
                        <p className="font-medium text-text-primary truncate" title={it.name}>
                          {it.name}
                        </p>
                        <p className="text-text-muted font-mono text-[11px] mt-0.5">
                          {formatBytes(it.size || 0)}
                        </p>
                      </div>
                      {uploaded && (
                        <span className="inline-flex items-center gap-1 text-[11px] font-medium text-sky-400 bg-sky-500/10 px-2 py-0.5 rounded-md border border-sky-500/20 flex-shrink-0">
                          <CheckCircle2 className="w-3 h-3" />
                          {uploaded.remote}
                        </span>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>

            <div className="space-y-1.5">
              <p className="text-xs uppercase tracking-wider text-text-muted font-semibold">
                Target Remote
              </p>
              <div className="relative">
                <Server className="w-4 h-4 text-sky-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                <select
                  value={effectiveRemote}
                  onChange={(e) => {
                    setSelectedRemote(e.target.value);
                    setTargetPath("");
                    setUserEditedPath(false);
                  }}
                  disabled={batchUploadMutation.isPending}
                  className="w-full min-h-[42px] pl-10 pr-4 rounded-xl bg-surface-elevated border border-glass-border text-sm text-text-primary focus:outline-none focus:ring-2 focus:ring-accent/40"
                >
                  {remotes.map((r) => (
                    <option key={r.name} value={r.name}>
                      {r.name}
                      {r.type ? ` (${r.type})` : ""}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            <div className="space-y-1.5">
              <p className="text-xs uppercase tracking-wider text-text-muted font-semibold">
                {isS3Remote ? "Target Bucket / Folder (Wajib untuk S3)" : "Target Folder in Remote"}
              </p>
              <div className="flex items-center gap-2">
                <input
                  type="text"
                  value={displayTargetPath}
                  onChange={(e) => {
                    setUserEditedPath(true);
                    setTargetPath(e.target.value);
                  }}
                  disabled={batchUploadMutation.isPending}
                  placeholder={isS3Remote ? "Nama bucket S3 (misal: cloud)" : "Optional subpath (empty = root)"}
                  className="flex-1 min-h-[42px] px-3.5 rounded-xl bg-surface-elevated border border-glass-border text-sm font-mono text-text-primary placeholder:text-text-muted focus:outline-none focus:ring-2 focus:ring-accent/40"
                />
                <button
                  type="button"
                  onClick={() => setShowFolderPicker(true)}
                  disabled={batchUploadMutation.isPending || !effectiveRemote}
                  className="min-h-[42px] px-3.5 inline-flex items-center gap-1.5 rounded-xl bg-surface-elevated border border-glass-border hover:border-accent/40 text-xs font-medium text-accent transition-colors flex-shrink-0"
                >
                  <FolderOpen className="w-4 h-4 text-warning" />
                  <span>Browse</span>
                </button>
              </div>

              {isS3Remote && (
                <div className="flex items-center flex-wrap gap-1.5">
                  {s3BucketsLoading ? (
                    <span className="text-[11px] text-text-muted inline-flex items-center gap-1">
                      <Loader2 className="w-3 h-3 animate-spin" /> Memuat bucket...
                    </span>
                  ) : (
                    s3Buckets.map((b) => (
                      <button
                        key={b.name}
                        type="button"
                        onClick={() => {
                          setUserEditedPath(true);
                          setTargetPath(b.name);
                        }}
                        className="px-2 py-0.5 rounded-md text-[11px] font-mono bg-sky-500/10 text-sky-400 border border-sky-500/25 hover:bg-sky-500/20 transition-colors"
                      >
                        {b.name}
                      </button>
                    ))
                  )}
                </div>
              )}

              {missingS3Bucket && (
                <p className="text-[11px] text-amber-400">
                  Remote S3 memerlukan nama bucket tujuan agar upload tidak gagal.
                </p>
              )}
            </div>

            <label className="flex items-center gap-3 min-h-[40px] px-1 cursor-pointer">
              <input
                type="checkbox"
                checked={setAsDefault}
                onChange={(e) => setSetAsDefault(e.target.checked)}
                disabled={batchUploadMutation.isPending}
                className="w-4 h-4 rounded accent-accent"
              />
              <span className="text-xs sm:text-sm text-text-secondary">
                Set as default rclone destination
              </span>
            </label>

            <button
              type="button"
              onClick={handleUpload}
              disabled={
                batchUploadMutation.isPending ||
                uploadItems.length === 0 ||
                !effectiveRemote ||
                missingS3Bucket
              }
              className="w-full min-h-[44px] flex items-center justify-center gap-2 rounded-xl bg-sky-600 hover:bg-sky-500 disabled:opacity-50 disabled:cursor-not-allowed text-white font-medium text-sm transition-colors shadow-lg shadow-sky-500/20"
            >
              {batchUploadMutation.isPending ? (
                <>
                  <Loader2 className="w-4 h-4 animate-spin" />
                  Starting Rclone Batch Upload...
                </>
              ) : (
                <>
                  <Upload className="w-4 h-4" />
                  Upload {uploadItems.length} Item{uploadItems.length > 1 ? "s" : ""} to{" "}
                  {effectiveRemote}
                </>
              )}
            </button>
          </div>
        )}
      </Modal>

      {effectiveRemote && (
        <RcloneFolderPickerModal
          open={showFolderPicker}
          onClose={() => setShowFolderPicker(false)}
          remote={effectiveRemote}
          remoteType={effectiveRemoteObj?.type}
          initialPath={cleanTargetPath}
          onSelect={(path) => {
            setUserEditedPath(true);
            setTargetPath(path);
          }}
        />
      )}
    </>
  );
}
