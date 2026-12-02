import { useEffect } from "react";
import { Modal, Button, ProgressBar, Badge, TorrentDetailSkeleton } from "@/components/ui";
import {
  useTorrentDetail,
  usePauseTorrent,
  useResumeTorrent,
  useReannounceTorrent,
  useRecheckTorrent,
  useForceStartTorrent,
  useApi,
} from "@/hooks/useTorrents";
import { useAppStore } from "@/stores/appStore";
import {
  formatBytes,
  formatSpeed,
  formatEta,
  getTorrentStateLabel,
  getTorrentStateTooltip,
  isTorrentComplete,
  calculateTorrentRatio,
} from "@/lib/utils";
import {
  Play,
  Pause,
  Trash2,
  FileDown,
  FolderOpen,
  Hash,
  Download,
  Upload,
  HardDrive,
  Clock,
  Users,
  ArrowUpDown,
  Lock,
  Radio,
  RefreshCw,
  ShieldCheck,
  AlertTriangle,
  Zap,
} from "lucide-react";

interface TorrentDetailModalProps {
  hash: string | null;
  onClose: () => void;
}

export function TorrentDetailModal({ hash, onClose }: TorrentDetailModalProps) {
  const { data: torrent, isLoading } = useTorrentDetail(hash);
  const pauseMutation = usePauseTorrent();
  const resumeMutation = useResumeTorrent();
  const reannounceMutation = useReannounceTorrent();
  const recheckMutation = useRecheckTorrent();
  const forceStartMutation = useForceStartTorrent();
  const setDeleteConfirmHash = useAppStore((s) => s.setDeleteConfirmHash);
  const getTorrentRatio = useAppStore((s) => s.getTorrentRatio);
  const saveTorrentRatio = useAppStore((s) => s.saveTorrentRatio);
  const api = useApi();

  const cachedRatio = torrent ? getTorrentRatio(torrent.hash, torrent.name) : undefined;
  const ratio = torrent ? calculateTorrentRatio(torrent, cachedRatio) : "0.00";

  const torrentHash = torrent?.hash;
  const torrentName = torrent?.name;
  const torrentRatio = torrent?.ratio;

  useEffect(() => {
    if (!torrentHash) return;
    const r =
      typeof torrentRatio === "number" && !isNaN(torrentRatio)
        ? torrentRatio
        : parseFloat(ratio);
    if (!isNaN(r) && r > 0) {
      saveTorrentRatio(torrentHash, torrentName || "", r);
    }
  }, [torrentHash, torrentName, torrentRatio, ratio, saveTorrentRatio]);

  if (!hash) return null;

  return (
    <Modal open={!!hash} onClose={onClose} title="Torrent Details" size="lg">
      {isLoading || !torrent ? (
        <TorrentDetailSkeleton />
      ) : (
        <div className="space-y-5">
          {/* Title & Status */}
          <div>
            <h3 className="text-base font-semibold text-text-primary break-words">
              {torrent.name}
            </h3>
            <div className="flex flex-wrap items-center gap-2 mt-2">
              <Badge
                variant={
                  torrent.state.includes("paused")
                    ? "default"
                    : torrent.state.includes("UP") || torrent.state === "uploading"
                    ? "success"
                    : torrent.state === "downloading" || torrent.state === "forcedDL"
                    ? "accent"
                    : torrent.state === "error" || torrent.state === "missingFiles"
                    ? "danger"
                    : torrent.state.includes("stalled")
                    ? "warning"
                    : "info"
                }
                title={getTorrentStateTooltip(
                  torrent.state,
                  torrent.progress,
                  torrent.upload_speed,
                  torrent.error_message
                )}
              >
                {getTorrentStateLabel(torrent.state, torrent.progress, torrent.upload_speed)}
              </Badge>
              {torrent.is_private && (
                <Badge variant="info" title="Private tracker (DHT, PeX, dan LSD dinonaktifkan otomatis)">
                  <Lock className="w-3 h-3" />
                  Private
                </Badge>
              )}
              {torrent.force_start && (
                <Badge variant="warning" title="Force Start aktif (mengabaikan batas antrean)">
                  <Zap className="w-3 h-3" />
                  Force Start
                </Badge>
              )}
              {torrent.tracker_host && (
                <span className="text-xs text-text-secondary font-mono truncate max-w-[220px]">
                  {torrent.tracker_host}
                </span>
              )}
              <span className="text-xs text-text-muted font-mono">
                Ratio: {ratio}
              </span>
            </div>
          </div>

          {/* Error Diagnostics Banner */}
          {torrent.error_message && (
            <div className="p-3.5 rounded-xl bg-danger/10 border border-danger/30 flex items-start gap-2.5 text-xs">
              <AlertTriangle className="w-4 h-4 text-danger flex-shrink-0 mt-0.5" />
              <div className="min-w-0 flex-1">
                <p className="font-semibold text-danger">Error Detail</p>
                <p className="text-text-primary break-words mt-0.5 font-mono">
                  {torrent.error_message}
                </p>
              </div>
            </div>
          )}

          {/* Progress */}
          <div className="p-4 rounded-xl bg-surface-elevated/60 border border-glass-border space-y-2">
            <div className="flex justify-between text-xs text-text-secondary">
              <span>Progress</span>
              <span className="font-mono">{torrent.progress.toFixed(2)}%</span>
            </div>
            <ProgressBar value={torrent.progress} size="md" />
          </div>

          {/* Metrics Grid */}
          <div className="grid grid-cols-2 sm:grid-cols-3 gap-3 text-sm">
            <div className="p-3 rounded-xl bg-surface-elevated/40 border border-glass-border">
              <p className="text-xs text-text-muted flex items-center gap-1">
                <HardDrive className="w-3.5 h-3.5" /> Total Size
              </p>
              <p className="font-mono font-semibold text-text-primary mt-1">
                {formatBytes(torrent.total_size)}
              </p>
            </div>
            <div className="p-3 rounded-xl bg-surface-elevated/40 border border-glass-border">
              <p className="text-xs text-text-muted flex items-center gap-1">
                <Download className="w-3.5 h-3.5 text-accent" /> Downloaded
              </p>
              <p className="font-mono font-semibold text-accent mt-1">
                {formatBytes(torrent.downloaded)}
              </p>
              <p className="text-[11px] font-mono text-text-muted">
                {formatSpeed(torrent.download_speed)}
              </p>
            </div>
            <div className="p-3 rounded-xl bg-surface-elevated/40 border border-glass-border">
              <p className="text-xs text-text-muted flex items-center gap-1">
                <Upload className="w-3.5 h-3.5 text-success" /> Uploaded
              </p>
              <p className="font-mono font-semibold text-success mt-1">
                {formatBytes(torrent.uploaded)}
              </p>
              <p className="text-[11px] font-mono text-text-muted">
                {formatSpeed(torrent.upload_speed)}
              </p>
            </div>
            <div className="p-3 rounded-xl bg-surface-elevated/40 border border-glass-border">
              <p className="text-xs text-text-muted flex items-center gap-1">
                <Users className="w-3.5 h-3.5 text-info" /> Seeds & Leechers
              </p>
              <div className="mt-1 flex items-center gap-3 text-xs font-mono font-semibold">
                <span
                  className="text-success"
                  title={`Seeds: ${Math.max(torrent.num_seeds ?? 0, torrent.num_complete ?? 0)}`}
                >
                  {Math.max(torrent.num_seeds ?? 0, torrent.num_complete ?? 0)}{" "}
                  <span className="text-text-muted text-[11px] font-normal">seeds</span>
                </span>
                <span className="text-text-muted">·</span>
                <span
                  className="text-danger"
                  title={`Leechers: ${Math.max(torrent.num_leechs ?? 0, torrent.num_incomplete ?? 0)}`}
                >
                  {Math.max(torrent.num_leechs ?? 0, torrent.num_incomplete ?? 0)}{" "}
                  <span className="text-text-muted text-[11px] font-normal">leechers</span>
                </span>
              </div>
            </div>
            <div className="p-3 rounded-xl bg-surface-elevated/40 border border-glass-border">
              <p className="text-xs text-text-muted flex items-center gap-1">
                <Clock className="w-3.5 h-3.5" /> ETA
              </p>
              <p className="font-mono font-semibold text-text-primary mt-1">
                {isTorrentComplete(torrent)
                  ? "—"
                  : torrent.eta > 0 && torrent.eta < 8640000
                    ? formatEta(torrent.eta)
                    : "—"}
              </p>
            </div>
            <div className="p-3 rounded-xl bg-surface-elevated/40 border border-glass-border">
              <p className="text-xs text-text-muted flex items-center gap-1">
                <ArrowUpDown className="w-3.5 h-3.5 text-accent" /> Share Ratio
              </p>
              <p className="font-mono font-semibold text-text-primary mt-1">
                {ratio}
              </p>
            </div>
          </div>

          {/* Paths & Hash */}
          <div className="space-y-2 text-xs">
            <div className="flex items-start gap-2 p-3 rounded-lg bg-surface-elevated/30">
              <FolderOpen className="w-4 h-4 text-warning flex-shrink-0 mt-0.5" />
              <div className="min-w-0 flex-1">
                <p className="text-text-muted">Save Path</p>
                <p className="font-mono text-text-primary break-all mt-0.5">
                  {torrent.save_path}
                </p>
              </div>
            </div>
            <div className="flex items-start gap-2 p-3 rounded-lg bg-surface-elevated/30">
              <Hash className="w-4 h-4 text-info flex-shrink-0 mt-0.5" />
              <div className="min-w-0 flex-1">
                <p className="text-text-muted">Info Hash</p>
                <p className="font-mono text-text-primary break-all mt-0.5">
                  {torrent.hash}
                </p>
              </div>
            </div>
          </div>

          {/* Trackers */}
          {torrent.trackers && torrent.trackers.length > 0 && (
            <div className="space-y-2">
              <div className="flex items-center justify-between text-xs">
                <span className="font-semibold text-text-secondary flex items-center gap-1.5">
                  <Radio className="w-3.5 h-3.5 text-accent" />
                  Trackers ({torrent.trackers.length})
                </span>
                {typeof torrent.reannounce_in === "number" && torrent.reannounce_in > 0 && (
                  <span className="font-mono text-text-muted">
                    Next announce: {formatEta(torrent.reannounce_in)}
                  </span>
                )}
              </div>
              <div className="space-y-1.5 max-h-40 overflow-y-auto">
                {torrent.trackers.map((tr, idx) => (
                  <div
                    key={`${tr.url}-${idx}`}
                    className="p-2.5 rounded-lg bg-surface-elevated/40 border border-glass-border text-xs space-y-1"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-mono text-text-primary truncate flex-1">
                        {tr.host || tr.url}
                      </span>
                      <Badge
                        variant={
                          tr.status === 2
                            ? "success"
                            : tr.status === 4
                            ? "danger"
                            : tr.status === 3
                            ? "info"
                            : "default"
                        }
                      >
                        {tr.status_label}
                      </Badge>
                    </div>
                    <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-text-muted font-mono">
                      <span>
                        Seeds: {tr.num_seeds} · Peers: {tr.num_peers} · Leechs: {tr.num_leeches}
                      </span>
                      {tr.msg && (
                        <span className={tr.status === 4 ? "text-danger break-all" : "text-text-secondary break-all"}>
                          {tr.msg}
                        </span>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* Actions */}
          <div className="flex flex-wrap items-center justify-between gap-2 pt-3 border-t border-glass-border">
            <div className="flex flex-wrap items-center gap-2">
              {torrent.state.includes("paused") ? (
                <Button
                  variant="primary"
                  size="sm"
                  className="min-h-[44px] md:min-h-0"
                  icon={<Play className="w-4 h-4" />}
                  loading={resumeMutation.isPending}
                  onClick={() => resumeMutation.mutate(torrent.hash)}
                >
                  Resume
                </Button>
              ) : (
                <Button
                  variant="secondary"
                  size="sm"
                  className="min-h-[44px] md:min-h-0"
                  icon={<Pause className="w-4 h-4" />}
                  loading={pauseMutation.isPending}
                  onClick={() => pauseMutation.mutate(torrent.hash)}
                >
                  Pause
                </Button>
              )}
              <Button
                variant="secondary"
                size="sm"
                className="min-h-[44px] md:min-h-0"
                icon={<Radio className="w-4 h-4 text-accent" />}
                loading={reannounceMutation.isPending}
                onClick={() => reannounceMutation.mutate(torrent.hash)}
                title="Force tracker re-announce"
              >
                Reannounce
              </Button>
              <Button
                variant="secondary"
                size="sm"
                className="min-h-[44px] md:min-h-0"
                icon={<RefreshCw className="w-4 h-4 text-info" />}
                loading={recheckMutation.isPending}
                onClick={() => recheckMutation.mutate(torrent.hash)}
                title="Force local hash recheck"
              >
                Recheck
              </Button>
              <Button
                variant={torrent.force_start ? "primary" : "secondary"}
                size="sm"
                className="min-h-[44px] md:min-h-0"
                icon={<ShieldCheck className="w-4 h-4" />}
                loading={forceStartMutation.isPending}
                onClick={() =>
                  forceStartMutation.mutate({
                    hash: torrent.hash,
                    enable: !torrent.force_start,
                  })
                }
                title="Bypass queue limits (ideal for private tracker seeding)"
              >
                {torrent.force_start ? "Force: ON" : "Force Start"}
              </Button>
              {api && (
                <a
                  href={api.getExportUrl(torrent.hash)}
                  download
                  className="inline-flex items-center gap-1.5 px-3 min-h-[44px] md:min-h-0 py-1.5 text-xs font-medium rounded-lg glass glass-hover text-text-primary transition-all"
                >
                  <FileDown className="w-4 h-4" />
                  Export .torrent
                </a>
              )}
            </div>
            <Button
              variant="danger"
              size="sm"
              className="min-h-[44px] md:min-h-0"
              icon={<Trash2 className="w-4 h-4" />}
              onClick={() => {
                onClose();
                setDeleteConfirmHash(torrent.hash);
              }}
            >
              Delete
            </Button>
          </div>
        </div>
      )}
    </Modal>
  );
}

