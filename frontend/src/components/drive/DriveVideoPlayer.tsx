import { useCallback, useEffect, useState, type CSSProperties } from "react";
import { Video, VideoPlayer, VideoSkin, usePlayer } from "@videojs/react/video";
import "@videojs/react/video/skin.css";
import { AlertTriangle, Check, Copy, Download, Film, RefreshCw } from "lucide-react";

interface DriveVideoPlayerProps {
  src: string;
  title: string;
  fileName: string;
  mimeType?: string;
  onDownload?: () => void;
  onCopyStreamUrl?: () => void;
  onRetry?: () => Promise<void> | void;
  copiedStreamUrl?: boolean;
}

const SKIN_STYLE = {
  "--media-accent-color": "#6366f1",
  "--media-accent-text-color": "#ffffff",
  "--media-border-color": "rgba(255, 255, 255, 0.1)",
  "--media-border-radius": "1rem",
  "--media-controls-before-start": "visible",
} as CSSProperties;

function getFormatLabel(fileName: string, mimeType?: string): string {
  const ext = fileName.split(".").pop()?.trim().toUpperCase();
  if (ext && ext.length <= 5 && ext !== fileName.toUpperCase()) {
    return ext;
  }
  if (mimeType && mimeType.includes("/")) {
    return mimeType.split("/")[1].toUpperCase();
  }
  return "VIDEO";
}

function describeMediaError(code?: number | null, message?: string | null, format?: string): string {
  if (code === 4) {
    return `Browser tidak mendukung container/codec ${format || "video ini"} secara langsung (misalnya MKV dengan audio AC3/DTS/EAC3 atau codec HEVC/x265 pada sebagian browser).`;
  }
  if (code === 3) {
    return `Terjadi kesalahan decoding pada stream ${format || "video"} di browser ini.`;
  }
  if (code === 2) {
    return "Koneksi stream terputus atau token akses kedaluwarsa saat memuat video.";
  }
  return message || `Video ${format || ""} tidak dapat diputar langsung di browser.`;
}

function PlayerErrorObserver({
  onStoreError,
}: {
  onStoreError: (err: { code?: number; message?: string } | null) => void;
}) {
  const playerError = usePlayer((s) => s.error);
  const code = playerError?.code;
  const message = playerError?.message;

  useEffect(() => {
    if (playerError && (code || message)) {
      onStoreError({ code, message });
    }
  }, [playerError, code, message, onStoreError]);

  return null;
}

export function DriveVideoPlayer({
  src,
  title,
  fileName,
  mimeType,
  onDownload,
  onCopyStreamUrl,
  onRetry,
  copiedStreamUrl = false,
}: DriveVideoPlayerProps) {
  const [reloadKey, setReloadKey] = useState(0);
  const [mediaError, setMediaError] = useState<{ code?: number; message?: string } | null>(null);

  const formatLabel = getFormatLabel(fileName, mimeType);
  const isMkv = formatLabel === "MKV";

  const handleStoreError = useCallback((err: { code?: number; message?: string } | null) => {
    setMediaError((prev) =>
      prev?.code === err?.code && prev?.message === err?.message ? prev : err
    );
  }, []);

  const handleRetry = async () => {
    setMediaError(null);
    if (onRetry) {
      await onRetry();
    }
    setReloadKey((k) => k + 1);
  };

  return (
    <div className="w-full space-y-2.5">
      <div className="w-full rounded-2xl overflow-hidden bg-black shadow-xl">
        <VideoPlayer key={`${src}-${reloadKey}`} title={title}>
          <PlayerErrorObserver onStoreError={handleStoreError} />
          <VideoSkin
            className="w-full aspect-video max-h-[68vh] bg-black"
            style={SKIN_STYLE}
          >
            <Video
              src={src}
              playsInline
              preload="metadata"
              crossOrigin="anonymous"
              onLoadedMetadata={() => setMediaError(null)}
              onError={(e) => {
                const err = e.currentTarget.error;
                setMediaError({
                  code: err?.code,
                  message: err?.message || undefined,
                });
              }}
            />
          </VideoSkin>
        </VideoPlayer>
      </div>

      {/* Compact Format & External Player Strip */}
      <div className="flex flex-wrap items-center justify-between gap-2 px-1 text-xs">
        <div className="flex items-center gap-2 min-w-0">
          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-accent/15 text-accent border border-accent/25 font-mono text-[11px] font-semibold">
            <Film className="w-3 h-3" />
            {formatLabel}
          </span>
          <span className="text-[11px] text-text-muted truncate">
            Video.js Player{isMkv ? " · Jika audio MKV bisu, gunakan VLC / MPV" : ""}
          </span>
        </div>

        {onCopyStreamUrl && (
          <button
            type="button"
            onClick={onCopyStreamUrl}
            className="inline-flex items-center gap-1.5 h-7 px-2.5 rounded-lg bg-surface-elevated border border-glass-border hover:bg-glass-hover text-[11px] font-medium text-text-secondary hover:text-text-primary transition-colors"
            title="Salin URL stream untuk diputar di VLC / MPV / PotPlayer / MX Player"
          >
            {copiedStreamUrl ? (
              <Check className="w-3 h-3 text-success" />
            ) : (
              <Copy className="w-3 h-3" />
            )}
            <span>{copiedStreamUrl ? "Stream URL Disalin" : "Copy Stream URL (VLC/MPV)"}</span>
          </button>
        )}
      </div>

      {/* Codec / Playback Recovery Notice if Browser Fails to Decode */}
      {mediaError && (
        <div className="rounded-xl border border-amber-500/30 bg-amber-500/10 p-3 text-xs space-y-2.5">
          <div className="flex items-start gap-2.5">
            <AlertTriangle className="w-4 h-4 text-amber-400 flex-shrink-0 mt-0.5" />
            <div className="space-y-0.5 min-w-0">
              <p className="font-semibold text-amber-200">
                Pemutaran di Browser Tidak Tersedia ({formatLabel})
              </p>
              <p className="text-amber-200/80 leading-relaxed">
                {describeMediaError(mediaError.code, mediaError.message, formatLabel)}{" "}
                Anda tetap dapat memutarnya lewat VLC / MPV dengan Stream URL atau mengunduh file secara langsung.
              </p>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={handleRetry}
              className="inline-flex items-center gap-1.5 h-8 px-3 rounded-lg bg-surface-elevated border border-glass-border hover:bg-glass-hover text-text-primary font-medium transition-colors"
            >
              <RefreshCw className="w-3.5 h-3.5" />
              <span>Coba Lagi</span>
            </button>
            {onCopyStreamUrl && (
              <button
                type="button"
                onClick={onCopyStreamUrl}
                className="inline-flex items-center gap-1.5 h-8 px-3 rounded-lg bg-surface-elevated border border-glass-border hover:bg-glass-hover text-text-primary font-medium transition-colors"
              >
                {copiedStreamUrl ? <Check className="w-3.5 h-3.5 text-success" /> : <Copy className="w-3.5 h-3.5" />}
                <span>{copiedStreamUrl ? "Disalin" : "Salin Link Stream (VLC/MPV)"}</span>
              </button>
            )}
            {onDownload && (
              <button
                type="button"
                onClick={onDownload}
                className="inline-flex items-center gap-1.5 h-8 px-3 rounded-lg bg-accent hover:bg-accent-hover text-white font-medium transition-colors"
              >
                <Download className="w-3.5 h-3.5" />
                <span>Download File</span>
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
