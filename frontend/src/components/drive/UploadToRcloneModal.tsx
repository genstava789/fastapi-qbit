import { useState } from "react";
import { useNavigate } from "react-router-dom";
import { Modal } from "@/components/ui/Modal";
import { RcloneFolderPickerModal } from "./RcloneFolderPickerModal";
import { useRcloneConfig, useRcloneFiles, useUploadToRclone } from "@/hooks/useRclone";
import { useAppStore } from "@/stores/appStore";
import {
  File,
  FolderOpen,
  Upload,
  Loader2,
  CheckCircle2,
  Server,
  AlertTriangle,
  Settings,
} from "lucide-react";

interface UploadToRcloneModalProps {
  open: boolean;
  onClose: () => void;
  filePath: string;
  torrentHash?: string;
}

export function UploadToRcloneModal({
  open,
  onClose,
  filePath,
  torrentHash,
}: UploadToRcloneModalProps) {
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

  const uploadMutation = useUploadToRclone();

  const fileName = filePath.split("/").pop() || filePath;
  const existingUpload =
    (torrentHash && completedRcloneUploads[torrentHash]) ||
    (fileName && completedRcloneUploads[fileName]);
  const cleanTargetPath = displayTargetPath.trim().replace(/^\/+|\/+$/g, "");
  const missingS3Bucket = isS3Remote && !cleanTargetPath;

  const handleUpload = () => {
    if (!isConfigured || !effectiveRemote || missingS3Bucket) return;
    if (setAsDefault) {
      setRcloneDefaultTarget(effectiveRemote, cleanTargetPath);
    }

    uploadMutation.mutate(
      {
        remote: effectiveRemote,
        remotePath: cleanTargetPath,
        filePath,
        torrentHash,
      },
      {
        onSuccess: () => {
          onClose();
        },
      }
    );
  };

  return (
    <>
      <Modal open={open} onClose={onClose} title="Upload to Rclone Remote">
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
                Upload ke rclone hanya dapat dijalankan setelah file{" "}
                <span className="font-mono text-text-primary">rclone.conf</span> yang valid
                dipasang di halaman Settings.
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
                className="min-h-[40px] px-4 inline-flex items-center gap-2 rounded-xl bg-accent hover:bg-accent-hover text-white text-sm font-medium transition-colors"
              >
                <Settings className="w-4 h-4" />
                Buka /settings
              </button>
            </div>
          </div>
        ) : (
          <div className="space-y-5">
            {existingUpload && (
              <div className="p-3 rounded-xl bg-emerald-500/10 border border-emerald-500/30 text-xs space-y-1">
                <div className="flex items-center gap-1.5 font-semibold text-emerald-300">
                  <CheckCircle2 className="w-4 h-4 flex-shrink-0" />
                  <span>Already uploaded via Rclone ({existingUpload.target_spec})</span>
                </div>
                <p className="text-text-secondary">
                  You can still proceed below to upload another copy to any configured remote.
                </p>
              </div>
            )}

            {/* File to Upload */}
            <div className="space-y-2">
              <p className="text-xs uppercase tracking-wider text-text-muted font-semibold">
                File to Upload
              </p>
              <div className="flex items-center gap-3 p-3 rounded-xl bg-surface-elevated border border-glass-border">
                <File className="w-5 h-5 text-accent flex-shrink-0" />
                <div className="min-w-0 flex-1">
                  <p className="text-sm text-text-primary font-medium truncate">{fileName}</p>
                  <p className="text-xs text-text-muted font-mono truncate">{filePath}</p>
                </div>
              </div>
            </div>

            {/* Target Remote */}
            <div className="space-y-2">
              <p className="text-xs uppercase tracking-wider text-text-muted font-semibold">
                Target Rclone Remote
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
                  className="w-full min-h-[44px] pl-10 pr-4 rounded-xl bg-surface-elevated border border-glass-border text-sm text-text-primary focus:outline-none focus:ring-2 focus:ring-accent/40"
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

            {/* Target Folder inside Remote */}
            <div className="space-y-2">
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
                  placeholder={
                    isS3Remote
                      ? "Nama bucket S3 (misal: cloud)"
                      : "Optional subpath (leave empty for root)"
                  }
                  className="flex-1 min-h-[44px] px-3.5 rounded-xl bg-surface-elevated border border-glass-border text-sm font-mono text-text-primary placeholder:text-text-muted focus:outline-none focus:ring-2 focus:ring-accent/40"
                />
                <button
                  type="button"
                  onClick={() => setShowFolderPicker(true)}
                  disabled={!effectiveRemote}
                  className="min-h-[44px] px-3.5 inline-flex items-center gap-1.5 rounded-xl bg-surface-elevated border border-glass-border hover:border-accent/40 text-xs font-medium text-accent transition-colors flex-shrink-0"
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

              <p className="text-[11px] text-text-muted font-mono">
                Destination: {effectiveRemote}:{cleanTargetPath}
              </p>
            </div>

            {/* Set as default checkbox */}
            <label className="flex items-center gap-3 min-h-[40px] px-1 cursor-pointer">
              <input
                type="checkbox"
                checked={setAsDefault}
                onChange={(e) => setSetAsDefault(e.target.checked)}
                className="w-4 h-4 rounded accent-accent"
              />
              <span className="text-sm text-text-secondary">
                Set as default rclone destination
              </span>
            </label>

            {/* Upload Button */}
            <button
              type="button"
              onClick={handleUpload}
              disabled={uploadMutation.isPending || !effectiveRemote || missingS3Bucket}
              className="w-full min-h-[44px] flex items-center justify-center gap-2 rounded-xl bg-sky-600 hover:bg-sky-500 disabled:opacity-50 disabled:cursor-not-allowed text-white font-medium text-sm transition-colors"
            >
              {uploadMutation.isPending ? (
                <>
                  <Loader2 className="w-4 h-4 animate-spin" />
                  Starting Rclone Upload...
                </>
              ) : (
                <>
                  <Upload className="w-4 h-4" />
                  {existingUpload ? "Re-upload to Rclone" : "Upload to Rclone"}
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
