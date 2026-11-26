import { useState } from "react";
import { Modal } from "@/components/ui/Modal";
import { useRcloneFiles, useCreateRcloneFolder } from "@/hooks/useRclone";
import {
  FolderOpen,
  ChevronRight,
  Plus,
  Loader2,
  Check,
  Home,
} from "lucide-react";
import { cn } from "@/lib/utils";

interface RcloneFolderPickerModalProps {
  open: boolean;
  onClose: () => void;
  remote: string;
  remoteType?: string | null;
  initialPath?: string;
  onSelect: (path: string) => void;
}

export function RcloneFolderPickerModal({
  open,
  onClose,
  remote,
  remoteType,
  initialPath = "",
  onSelect,
}: RcloneFolderPickerModalProps) {
  const [currentPath, setCurrentPath] = useState(initialPath);
  const [showNewFolder, setShowNewFolder] = useState(false);
  const [newFolderName, setNewFolderName] = useState("");
  const isS3Remote = remoteType?.toLowerCase() === "s3";
  const requiresBucket = isS3Remote && !currentPath;

  const { data, isLoading } = useRcloneFiles(remote, currentPath, true, open && !!remote);
  const createFolder = useCreateRcloneFolder();

  const folders = (data?.items || []).filter((item) => item.is_directory);
  const segments = currentPath ? currentPath.split("/").filter(Boolean) : [];

  const handleCreateFolder = () => {
    const clean = newFolderName.trim().replace(/^\/+|\/+$/g, "");
    if (!clean) return;
    const nextPath = currentPath ? `${currentPath}/${clean}` : clean;
    createFolder.mutate(
      { remote, path: nextPath },
      {
        onSuccess: () => {
          setNewFolderName("");
          setShowNewFolder(false);
        },
      }
    );
  };

  return (
    <Modal open={open} onClose={onClose} title={`Select Folder (${remote}:)`} size="md">
      <div className="space-y-4">
        {/* Breadcrumb */}
        <div className="flex items-center gap-1 flex-wrap text-sm">
          <button
            type="button"
            onClick={() => setCurrentPath("")}
            className={cn(
              "flex items-center gap-1 min-h-[32px] px-2 rounded-lg transition-colors",
              !currentPath
                ? "bg-accent/15 text-accent font-medium"
                : "text-text-secondary hover:text-accent hover:bg-accent/10"
            )}
          >
            <Home className="w-3.5 h-3.5" />
            <span>{remote}:</span>
          </button>
          {segments.map((seg, idx) => {
            const target = segments.slice(0, idx + 1).join("/");
            const isLast = idx === segments.length - 1;
            return (
              <div key={target} className="flex items-center gap-1">
                <ChevronRight className="w-3.5 h-3.5 text-text-muted" />
                <button
                  type="button"
                  onClick={() => setCurrentPath(target)}
                  className={cn(
                    "min-h-[32px] px-2 rounded-lg transition-colors truncate max-w-[150px]",
                    isLast
                      ? "bg-accent/15 text-accent font-medium"
                      : "text-text-secondary hover:text-accent hover:bg-accent/10"
                  )}
                >
                  {seg}
                </button>
              </div>
            );
          })}
        </div>

        {/* Folder List */}
        <div className="min-h-[200px] max-h-[300px] overflow-y-auto rounded-xl border border-glass-border bg-surface-elevated p-1 space-y-0.5">
          {isLoading ? (
            <div className="flex items-center justify-center h-[200px]">
              <Loader2 className="w-6 h-6 text-text-muted animate-spin" />
            </div>
          ) : folders.length > 0 ? (
            folders.map((folder) => (
              <button
                key={folder.path}
                type="button"
                onClick={() => setCurrentPath(folder.path)}
                className="flex items-center gap-3 w-full min-h-[44px] px-3 rounded-xl text-sm text-text-primary hover:bg-glass-hover transition-all text-left"
              >
                <FolderOpen className="w-4 h-4 text-warning flex-shrink-0" />
                <span className="truncate flex-1">{folder.name}</span>
                <ChevronRight className="w-4 h-4 text-text-muted flex-shrink-0" />
              </button>
            ))
          ) : (
            <div className="flex items-center justify-center h-[200px] text-text-muted text-sm">
              No subfolders here
            </div>
          )}
        </div>

        {/* Create New Folder */}
        {showNewFolder ? (
          <div className="flex items-center gap-2">
            <input
              type="text"
              placeholder="Folder name..."
              value={newFolderName}
              onChange={(e) => setNewFolderName(e.target.value)}
              onKeyDown={(e) => e.key === "Enter" && handleCreateFolder()}
              autoFocus
              className="flex-1 min-h-[44px] px-4 py-2 rounded-xl text-sm bg-surface-elevated border border-glass-border text-text-primary placeholder:text-text-muted focus:outline-none focus:ring-2 focus:ring-accent/40"
            />
            <button
              type="button"
              onClick={handleCreateFolder}
              disabled={createFolder.isPending || !newFolderName.trim()}
              className="min-w-[44px] min-h-[44px] flex items-center justify-center rounded-xl bg-accent hover:bg-accent-hover disabled:opacity-50 text-white transition-colors"
            >
              {createFolder.isPending ? (
                <Loader2 className="w-4 h-4 animate-spin" />
              ) : (
                <Check className="w-4 h-4" />
              )}
            </button>
          </div>
        ) : (
          <button
            type="button"
            onClick={() => setShowNewFolder(true)}
            className="flex items-center gap-2 min-h-[44px] px-3 rounded-xl text-sm text-accent hover:bg-accent/10 transition-colors"
          >
            <Plus className="w-4 h-4" />
            Create New Folder
          </button>
        )}

        {/* Confirm Select */}
        <button
          type="button"
          disabled={requiresBucket}
          onClick={() => {
            onSelect(currentPath);
            onClose();
          }}
          className="w-full min-h-[44px] flex items-center justify-center gap-2 rounded-xl bg-accent hover:bg-accent-hover disabled:opacity-50 disabled:cursor-not-allowed text-white font-medium text-sm transition-colors"
        >
          {requiresBucket
            ? "Pilih bucket S3 terlebih dahulu"
            : `Select "${currentPath ? `${remote}:${currentPath}` : `${remote}: (Root)`}"`}
        </button>
      </div>
    </Modal>
  );
}
