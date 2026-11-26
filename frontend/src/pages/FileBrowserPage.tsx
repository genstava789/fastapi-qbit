import { useState, useMemo, useEffect, useRef } from "react";
import { useNavigate } from "react-router-dom";
import {
  useTorrents,
  useLocalFiles,
  useDeleteLocalFile,
  useRenameLocalFile,
  useApi,
  useActiveInstance,
} from "@/hooks/useTorrents";
import { useQueryClient } from "@tanstack/react-query";
import { formatBytes, formatCompactDate, cn } from "@/lib/utils";
import {
  FolderOpen,
  File,
  ChevronRight,
  ArrowLeft,
  HardDrive,
  Copy,
  Trash2,
  MoreVertical,
  RefreshCw,
  X,
  UploadCloud,
  HardDriveDownload,
  Radio,
  Pencil,
  ArrowUpCircle,
  ArrowDownCircle,
  CloudDownload,
  Loader2,
  CheckSquare,
  AlertTriangle,
  Search,
  ArrowUpDown,
  Server,
  Download,
  Settings,
} from "lucide-react";
import { ListSkeleton, Skeleton, Modal, Input } from "@/components/ui";
import { useAppStore } from "@/stores/appStore";
import { useDriveAuthStatus, useDriveDownloads } from "@/hooks/useDrive";
import { useRcloneApi, useRcloneConfig, useRcloneFiles } from "@/hooks/useRclone";
import {
  DriveAuthModal,
  UploadToDriveModal,
  BatchUploadToDriveModal,
  UploadToRcloneModal,
  BatchUploadToRcloneModal,
  ActiveDriveDownloads,
} from "@/components/drive";
import { ActiveRcloneUploads } from "@/components/torrents";
import toast from "react-hot-toast";
import type {
  TorrentItem,
  DriveDownloadProgress,
  LocalFileItem,
  RcloneFileItem,
} from "@/types";

export interface LocalFileEntry {
  name: string;
  path: string;
  size: number;
  modified?: number;
  torrentHash?: string;
  torrent?: TorrentItem;
  isDriveCompleted?: boolean;
}

export interface FolderNode {
  name: string;
  path: string;
  isDirectory: boolean;
  size: number;
  modified?: number;
  children: FolderNode[];
  torrents: TorrentItem[];
  localFiles: LocalFileEntry[];
  activeDownloads?: DriveDownloadProgress[];
}

export type StatusFilter = "all" | "seeding" | "unseeded";
export type SortOption = "name" | "size" | "date";
export type SortDir = "asc" | "desc";

const sortLabels: Record<SortOption, string> = {
  name: "Name",
  size: "Size",
  date: "Date",
};

function buildFileTree(
  torrents: TorrentItem[],
  localFiles: LocalFileItem[],
  driveDownloads: DriveDownloadProgress[]
): FolderNode {
  const root: FolderNode = {
    name: "/",
    path: "/",
    isDirectory: true,
    size: 0,
    children: [],
    torrents: [],
    localFiles: [],
    activeDownloads: [],
  };

  const getOrCreatePathNode = (rawPath: string, modified?: number) => {
    const normalized = rawPath.replace(/\\/g, "/");
    const parts = normalized.split("/").filter(Boolean);
    let current = root;
    let currentPath = "";

    for (const part of parts) {
      currentPath += "/" + part;
      let child = current.children.find((c) => c.name === part);
      if (!child) {
        child = {
          name: part,
          path: currentPath,
          isDirectory: true,
          size: 0,
          modified: modified,
          children: [],
          torrents: [],
          localFiles: [],
          activeDownloads: [],
        };
        current.children.push(child);
      } else if (modified && (!child.modified || modified > child.modified)) {
        child.modified = modified;
      }
      current = child;
    }
    return current;
  };

  const addFolderSize = (rawPath: string, sizeToAdd: number) => {
    if (!sizeToAdd) return;
    const parts = rawPath.replace(/\\/g, "/").split("/").filter(Boolean);
    let current = root;
    root.size += sizeToAdd;
    for (const part of parts) {
      const child = current.children.find((c) => c.name === part);
      if (child) {
        child.size += sizeToAdd;
        current = child;
      }
    }
  };

  // 1. Files from server local disk (including completed Drive downloads on disk)
  for (const f of localFiles) {
    if (f.is_directory) {
      getOrCreatePathNode(f.path, f.modified);
    } else {
      const targetFolder = getOrCreatePathNode(f.parent_path);
      const matchingTorrent = torrents.find(
        (t) =>
          (f.torrent_hash && t.hash === f.torrent_hash) ||
          t.name.toLowerCase() === f.name.toLowerCase() ||
          (t.content_path && t.content_path.toLowerCase() === f.path.toLowerCase())
      );
      targetFolder.localFiles.push({
        name: f.name,
        path: f.path,
        size: f.size,
        modified: f.modified,
        torrentHash: f.torrent_hash || matchingTorrent?.hash,
        torrent: matchingTorrent,
      });
      addFolderSize(f.parent_path, f.size);
    }
  }

  // 2. Torrents from qBittorrent (merge with local files or add if standalone)
  for (const t of torrents) {
    const targetNode = getOrCreatePathNode(t.save_path);
    const existing = targetNode.localFiles.find(
      (f) =>
        f.name.toLowerCase() === t.name.toLowerCase() ||
        f.torrentHash === t.hash ||
        (f.torrent && f.torrent.hash === t.hash)
    );
    if (existing) {
      existing.torrent = t;
      existing.torrentHash = t.hash;
    } else {
      targetNode.localFiles.push({
        name: t.name,
        path: t.content_path || `${t.save_path.replace(/[/\\]+$/, "")}/${t.name}`,
        size: t.total_size,
        torrentHash: t.hash,
        torrent: t,
      });
      addFolderSize(t.save_path, t.total_size);
    }
  }

  // 3. Google Drive downloads (active & completed)
  for (const d of driveDownloads) {
    const dest = d.destination_path || "/downloads";
    const targetFolder = getOrCreatePathNode(dest);

    if (d.status === "downloading" || d.status === "pending") {
      if (!targetFolder.activeDownloads) targetFolder.activeDownloads = [];
      targetFolder.activeDownloads.push(d);
    } else if (d.status === "completed") {
      const existing = targetFolder.localFiles.find(
        (f) => f.name.toLowerCase() === d.filename.toLowerCase()
      );
      if (existing) {
        existing.isDriveCompleted = true;
      } else {
        const fullPath = `${dest.replace(/[/\\]+$/, "")}/${d.filename}`;
        targetFolder.localFiles.push({
          name: d.filename,
          path: fullPath,
          size: d.total_bytes || 0,
          isDriveCompleted: true,
        });
        addFolderSize(dest, d.total_bytes || 0);
      }
    }
  }

  return root;
}

function filterAndSortTree(
  node: FolderNode,
  status: StatusFilter,
  sortBy: SortOption,
  sortDir: SortDir = "asc"
): FolderNode | null {
  const multiplier = sortDir === "asc" ? 1 : -1;

  // 1. Filter local files
  let filteredLocalFiles = node.localFiles.filter((file) => {
    const isSeeding = file.torrent && file.torrent.progress >= 100;
    if (status === "seeding") {
      return isSeeding;
    }
    if (status === "unseeded") {
      return !isSeeding;
    }
    return true;
  });

  // 2. Sort local files
  filteredLocalFiles.sort((a, b) => {
    if (sortBy === "name") {
      return multiplier * a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" });
    }
    if (sortBy === "size") {
      return multiplier * (a.size - b.size);
    }
    if (sortBy === "date") {
      return multiplier * ((a.modified || 0) - (b.modified || 0));
    }
    return 0;
  });

  // 3. Filter and sort children folders recursively
  const filteredChildren: FolderNode[] = [];
  for (const child of node.children) {
    const filteredChild = filterAndSortTree(child, status, sortBy, sortDir);
    if (filteredChild) {
      filteredChildren.push(filteredChild);
    }
  }

  // Sort children folders
  filteredChildren.sort((a, b) => {
    if (sortBy === "name") {
      return multiplier * a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" });
    }
    if (sortBy === "size") {
      return multiplier * (a.size - b.size);
    }
    if (sortBy === "date") {
      return multiplier * ((a.modified || 0) - (b.modified || 0));
    }
    return multiplier * a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" });
  });

  // Active downloads (only show if status is "all" or "unseeded")
  const filteredDownloads = status === "seeding" ? [] : node.activeDownloads || [];

  const hasContent =
    filteredChildren.length > 0 ||
    filteredLocalFiles.length > 0 ||
    filteredDownloads.length > 0;

  // Root "/" always kept, subfolders kept only if they have matching items
  if (!hasContent && node.path !== "/") {
    return null;
  }

  const totalSize =
    filteredLocalFiles.reduce((acc, f) => acc + (f.size || 0), 0) +
    filteredChildren.reduce((acc, c) => acc + (c.size || 0), 0) +
    filteredDownloads.reduce((acc, d) => acc + (d.total_bytes || 0), 0);

  return {
    ...node,
    size: totalSize,
    children: filteredChildren,
    localFiles: filteredLocalFiles,
    activeDownloads: filteredDownloads,
  };
}

function findNodeByPath(root: FolderNode | null, targetPath: string): FolderNode | null {
  if (!root) return null;
  const normTarget = targetPath.replace(/\\/g, "/").replace(/\/+$/, "") || "/";
  const normRoot = root.path.replace(/\\/g, "/").replace(/\/+$/, "") || "/";
  if (normRoot.toLowerCase() === normTarget.toLowerCase()) return root;

  for (const child of root.children) {
    const found = findNodeByPath(child, targetPath);
    if (found) return found;
  }
  return null;
}

function getBreadcrumbs(path: string): Array<{ name: string; path: string }> {
  const normalized = path.replace(/\\/g, "/").replace(/\/+$/, "");
  if (!normalized || normalized === "/") {
    return [{ name: "Server", path: "/" }];
  }
  const parts = normalized.split("/").filter(Boolean);
  const crumbs: Array<{ name: string; path: string }> = [{ name: "Server", path: "/" }];
  let accumulated = "";
  for (const part of parts) {
    accumulated += "/" + part;
    crumbs.push({ name: part, path: accumulated });
  }
  return crumbs;
}

function collectAllFiles(node: FolderNode | null): LocalFileEntry[] {
  if (!node) return [];
  const list: LocalFileEntry[] = [...node.localFiles];
  for (const child of node.children) {
    list.push(...collectAllFiles(child));
  }
  return list;
}

interface ActionTarget {
  type: "folder" | "torrent" | "file";
  title: string;
  savePath: string;
  torrentHash?: string;
}

interface RenameFileModalProps {
  open: boolean;
  onClose: () => void;
  target: { path: string; name: string } | null;
}

function RenameFileModal({ open, onClose, target }: RenameFileModalProps) {
  const [newName, setNewName] = useState("");
  const renameMutation = useRenameLocalFile();

  useEffect(() => {
    if (target) {
      setNewName(target.name);
    }
  }, [target]);

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!target || !newName.trim() || newName.trim() === target.name) {
      onClose();
      return;
    }
    renameMutation.mutate(
      { path: target.path, newName: newName.trim() },
      {
        onSuccess: () => {
          onClose();
        },
      }
    );
  };

  return (
    <Modal open={open} onClose={onClose} title="Rename File / Folder" size="sm">
      <form onSubmit={handleSubmit} className="space-y-4">
        <div>
          <label className="text-xs uppercase tracking-wider text-text-muted font-semibold block mb-1.5">
            New Name
          </label>
          <Input
            value={newName}
            onChange={(e) => setNewName(e.target.value)}
            placeholder="Enter new name..."
            autoFocus
          />
          <p className="text-xs text-text-muted font-mono mt-1.5 truncate" title={target?.path}>
            Location: {target?.path}
          </p>
        </div>

        <div className="flex items-center justify-end gap-2.5 pt-2">
          <button
            type="button"
            onClick={onClose}
            className="min-h-[42px] px-4 rounded-xl text-sm text-text-secondary hover:bg-glass-hover transition-colors"
          >
            Cancel
          </button>
          <button
            type="submit"
            disabled={renameMutation.isPending || !newName.trim() || newName.trim() === target?.name}
            className="min-h-[42px] px-5 flex items-center justify-center gap-2 rounded-xl bg-accent hover:bg-accent-hover disabled:opacity-50 disabled:cursor-not-allowed text-white font-medium text-sm transition-all shadow-md shadow-accent/25"
          >
            {renameMutation.isPending ? (
              <>
                <Loader2 className="w-4 h-4 animate-spin" />
                Saving...
              </>
            ) : (
              <>
                <Pencil className="w-4 h-4" />
                Save Name
              </>
            )}
          </button>
        </div>
      </form>
    </Modal>
  );
}

export function FileBrowserPage() {
  const navigate = useNavigate();
  const { data: torrents, isLoading: torrentsLoading } = useTorrents();
  const { data: localFilesData, isLoading: localFilesLoading } = useLocalFiles();
  const { data: driveDownloads } = useDriveDownloads();
  const deleteLocalFileMutation = useDeleteLocalFile();
  const api = useApi();
  const instance = useActiveInstance();
  const qc = useQueryClient();

  const rcloneApi = useRcloneApi();
  const { data: rcloneConfig, isLoading: rcloneConfigLoading } = useRcloneConfig();
  const rcloneRemotes = useMemo(
    () =>
      rcloneConfig?.remotes_detail?.length
        ? rcloneConfig.remotes_detail
        : (rcloneConfig?.remotes || []).map((name) => ({ name, type: null })),
    [rcloneConfig]
  );
  const isRcloneConfigured = Boolean(rcloneConfig?.configured && rcloneRemotes.length > 0);

  const searchQuery = useAppStore((s) => s.searchQuery);
  const setSearchQuery = useAppStore((s) => s.setSearchQuery);
  const openAddTorrentWithPrefill = useAppStore(
    (s) => s.openAddTorrentWithPrefill
  );
  const setDeleteConfirmHash = useAppStore((s) => s.setDeleteConfirmHash);

  // Top-level Instance State: "root" (VPS + Rclone instances as separate folders), "vps", or "rclone"
  const [browseMode, setBrowseMode] = useState<"root" | "vps" | "rclone">("root");
  const [activeRemote, setActiveRemote] = useState<string>("");
  const [rclonePath, setRclonePath] = useState<string>("");
  const [rcloneActionItem, setRcloneActionItem] = useState<RcloneFileItem | null>(null);

  // Directory Navigation State for VPS local storage
  const [currentPath, setCurrentPath] = useState<string>("/downloads");
  const breadcrumbScrollRef = useRef<HTMLDivElement>(null);

  // Filter & Sort State
  const [filterStatus, setFilterStatus] = useState<StatusFilter>("all");
  const [sortBy, setSortBy] = useState<SortOption>("name");
  const [sortDir, setSortDir] = useState<SortDir>("asc");
  const [showSortMenu, setShowSortMenu] = useState(false);

  const setSorting = (option: SortOption) => {
    if (sortBy === option) {
      setSortDir((d) => (d === "asc" ? "desc" : "asc"));
    } else {
      setSortBy(option);
      setSortDir(option === "date" ? "desc" : "asc");
    }
    setShowSortMenu(false);
  };

  const {
    data: rcloneFilesData,
    isLoading: rcloneFilesLoading,
    isFetching: rcloneFilesFetching,
    isError: rcloneFilesError,
    error: rcloneFilesErrorObj,
    refetch: refetchRcloneFiles,
  } = useRcloneFiles(
    activeRemote,
    rclonePath,
    false,
    browseMode === "rclone" && !!activeRemote
  );

  const sortedRcloneItems = useMemo(() => {
    const raw = rcloneFilesData?.items || [];
    const q = searchQuery.toLowerCase().trim();
    const filtered = q
      ? raw.filter(
          (it) =>
            it.name.toLowerCase().includes(q) ||
            it.path.toLowerCase().includes(q)
        )
      : raw;

    const mult = sortDir === "asc" ? 1 : -1;
    const compare = (a: RcloneFileItem, b: RcloneFileItem) => {
      let diff = 0;
      if (sortBy === "name") {
        diff = a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" });
      } else if (sortBy === "size") {
        diff = (a.size || 0) - (b.size || 0);
      } else {
        const da = a.modified ? new Date(a.modified).getTime() : 0;
        const db = b.modified ? new Date(b.modified).getTime() : 0;
        diff = (Number.isFinite(da) ? da : 0) - (Number.isFinite(db) ? db : 0);
      }
      if (diff !== 0) return mult * diff;
      return a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" });
    };

    const dirs = filtered.filter((it) => it.is_directory).sort(compare);
    const files = filtered.filter((it) => !it.is_directory).sort(compare);
    return { dirs, files, all: [...dirs, ...files] };
  }, [rcloneFilesData, searchQuery, sortBy, sortDir]);

  const handleDownloadRcloneFile = (file: RcloneFileItem) => {
    if (!rcloneApi || !activeRemote) return;
    const url = rcloneApi.getDownloadUrl(activeRemote, file.path);
    const link = document.createElement("a");
    link.href = url;
    link.download = file.name;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    toast.success(`Downloading ${file.name} from ${activeRemote}...`);
  };

  // Multi-select State
  const [isSelectMode, setIsSelectMode] = useState(false);
  const [selectedPaths, setSelectedPaths] = useState<Set<string>>(new Set());
  const [batchDeleteModalOpen, setBatchDeleteModalOpen] = useState(false);
  const [isBatchDeleting, setIsBatchDeleting] = useState(false);

  // Single Item Delete Modal (for folder or file)
  const [itemToDelete, setItemToDelete] = useState<{
    type: "folder" | "file";
    name: string;
    path: string;
  } | null>(null);

  // Action Target & Modals
  const [actionTarget, setActionTarget] = useState<ActionTarget | null>(null);
  const [renameModalTarget, setRenameModalTarget] = useState<{ path: string; name: string } | null>(null);
  const { data: driveAuth } = useDriveAuthStatus();
  const [driveAuthModalOpen, setDriveAuthModalOpen] = useState(false);
  const [uploadDrivePath, setUploadDrivePath] = useState<string | null>(null);
  const [uploadTorrentHash, setUploadTorrentHash] = useState<string | null>(null);
  const [batchUploadModalOpen, setBatchUploadModalOpen] = useState(false);
  const [batchUploadItems, setBatchUploadItems] = useState<Array<{ filePath: string; name: string; size?: number; torrentHash?: string }>>([]);
  const [uploadRclonePath, setUploadRclonePath] = useState<string | null>(null);
  const [uploadRcloneHash, setUploadRcloneHash] = useState<string | null>(null);
  const [batchRcloneModalOpen, setBatchRcloneModalOpen] = useState(false);

  const handleUploadToDrive = (target: ActionTarget) => {
    setActionTarget(null);
    if (!driveAuth?.authenticated) {
      toast("Please connect Google Drive first", { icon: "🔐" });
      setDriveAuthModalOpen(true);
    } else {
      setUploadDrivePath(target.savePath);
      setUploadTorrentHash(target.torrentHash || null);
    }
  };

  const handleUploadToRclone = (target: ActionTarget) => {
    setActionTarget(null);
    if (!isRcloneConfigured) {
      toast("rclone.conf belum terpasang di Settings", { icon: "⚙️" });
    }
    setUploadRclonePath(target.savePath);
    setUploadRcloneHash(target.torrentHash || null);
  };

  const rawTree = useMemo(() => {
    const q = searchQuery.toLowerCase().trim();
    const filteredTorrents = (torrents || []).filter(
      (t) =>
        !q ||
        t.name.toLowerCase().includes(q) ||
        t.save_path.toLowerCase().includes(q)
    );
    const filteredFiles = (localFilesData?.files || []).filter(
      (f) =>
        !q ||
        f.name.toLowerCase().includes(q) ||
        f.path.toLowerCase().includes(q)
    );
    const filteredDownloads = (driveDownloads || []).filter(
      (d) =>
        !q ||
        d.filename.toLowerCase().includes(q) ||
        d.destination_path.toLowerCase().includes(q)
    );

    if (
      filteredTorrents.length === 0 &&
      filteredFiles.length === 0 &&
      filteredDownloads.length === 0
    ) {
      return null;
    }

    return buildFileTree(filteredTorrents, filteredFiles, filteredDownloads);
  }, [searchQuery, torrents, localFilesData, driveDownloads]);

  // Apply quick filter pills and sort order
  const filteredTree = useMemo(() => {
    if (!rawTree) return null;
    return filterAndSortTree(rawTree, filterStatus, sortBy, sortDir);
  }, [rawTree, filterStatus, sortBy, sortDir]);

  // Resolve directory node based on currentPath (or fallback to /downloads or root)
  const currentNode = useMemo(() => {
    if (!filteredTree) return null;
    return (
      findNodeByPath(filteredTree, currentPath) ||
      findNodeByPath(filteredTree, "/downloads") ||
      filteredTree
    );
  }, [filteredTree, currentPath]);

  const effectivePath = currentNode?.path || "/";
  const breadcrumbs = useMemo(() => getBreadcrumbs(effectivePath), [effectivePath]);

  useEffect(() => {
    if (breadcrumbScrollRef.current) {
      breadcrumbScrollRef.current.scrollLeft = breadcrumbScrollRef.current.scrollWidth;
    }
  }, [effectivePath]);

  const isSearching = !!searchQuery.trim();

  // All files across the entire filtered tree (used when searching or for total stats)
  const allFilteredFiles = useMemo(() => {
    return collectAllFiles(filteredTree);
  }, [filteredTree]);

  // Files currently visible to the user in this view
  const visibleFiles = useMemo(() => {
    if (isSearching) {
      return allFilteredFiles;
    }
    return currentNode?.localFiles || [];
  }, [isSearching, allFilteredFiles, currentNode]);

  // All selectable items in the current view (files and folders)
  const currentViewItems = useMemo(() => {
    if (isSearching) {
      return visibleFiles.map((f) => ({ path: f.path, name: f.name, isDirectory: false }));
    }
    const folders = (currentNode?.children || []).map((f) => ({
      path: f.path,
      name: f.name,
      isDirectory: true,
    }));
    const files = (currentNode?.localFiles || []).map((f) => ({
      path: f.path,
      name: f.name,
      isDirectory: false,
    }));
    return [...folders, ...files];
  }, [isSearching, visibleFiles, currentNode]);

  const allVisibleSelected =
    currentViewItems.length > 0 &&
    currentViewItems.every((item) => selectedPaths.has(item.path));

  const toggleSelectPath = (path: string) => {
    setSelectedPaths((prev) => {
      const next = new Set(prev);
      if (next.has(path)) {
        next.delete(path);
      } else {
        next.add(path);
      }
      return next;
    });
  };

  const toggleSelectAll = () => {
    if (allVisibleSelected) {
      setSelectedPaths(new Set());
    } else {
      setSelectedPaths(new Set(currentViewItems.map((item) => item.path)));
    }
  };

  const exitSelectMode = () => {
    setIsSelectMode(false);
    setSelectedPaths(new Set());
  };

  const handleConfirmDeleteSingle = () => {
    if (!itemToDelete) return;
    deleteLocalFileMutation.mutate(itemToDelete.path, {
      onSuccess: () => {
        if (currentPath === itemToDelete.path || currentPath.startsWith(itemToDelete.path + "/")) {
          const parent = itemToDelete.path.substring(0, itemToDelete.path.lastIndexOf("/")) || "/";
          setCurrentPath(parent);
        }
        setItemToDelete(null);
      },
    });
  };

  const handleGoUp = () => {
    if (browseMode === "rclone") {
      if (!rclonePath) {
        setBrowseMode("root");
        return;
      }
      const parent = rclonePath.includes("/")
        ? rclonePath.slice(0, rclonePath.lastIndexOf("/"))
        : "";
      setRclonePath(parent);
      return;
    }
    if (effectivePath === "/") {
      setBrowseMode("root");
      return;
    }
    const parentPath = effectivePath.substring(0, effectivePath.lastIndexOf("/")) || "/";
    setCurrentPath(parentPath);
  };

  const prepareSelectedUploadItems = () => {
    const itemsToUpload = allFilteredFiles
      .filter((f) => selectedPaths.has(f.path))
      .map((f) => ({
        filePath: f.path,
        name: f.name,
        size: f.size,
        torrentHash: f.torrentHash || f.torrent?.hash,
      }));

    const selectedFolders = (currentNode?.children || [])
      .filter((f) => selectedPaths.has(f.path))
      .map((f) => ({
        filePath: f.path,
        name: f.name,
        size: f.size,
      }));

    return [...itemsToUpload, ...selectedFolders];
  };

  const handleBatchUploadToDrive = () => {
    if (!driveAuth?.authenticated) {
      toast("Please connect Google Drive first", { icon: "🔐" });
      setDriveAuthModalOpen(true);
      return;
    }

    const allItemsToUpload = prepareSelectedUploadItems();
    if (allItemsToUpload.length === 0) return;
    setBatchUploadItems(allItemsToUpload);
    setBatchUploadModalOpen(true);
  };

  const handleBatchUploadToRclone = () => {
    if (!isRcloneConfigured) {
      toast("rclone.conf belum terpasang di Settings", { icon: "⚙️" });
    }
    const allItemsToUpload = prepareSelectedUploadItems();
    if (allItemsToUpload.length === 0) return;
    setBatchUploadItems(allItemsToUpload);
    setBatchRcloneModalOpen(true);
  };

  const executeBatchDelete = async () => {
    if (!api || selectedPaths.size === 0) return;
    setIsBatchDeleting(true);

    const selectedFileEntries = allFilteredFiles.filter((f) =>
      selectedPaths.has(f.path)
    );

    const torrentHashes = Array.from(
      new Set(
        selectedFileEntries
          .map((f) => f.torrentHash || f.torrent?.hash)
          .filter(Boolean) as string[]
      )
    );
    const nonTorrentPaths = selectedFileEntries
      .filter((f) => !f.torrentHash && !f.torrent?.hash)
      .map((f) => f.path);

    const remainingFolderPaths = Array.from(selectedPaths).filter(
      (path) => !selectedFileEntries.some((f) => f.path === path)
    );

    let successCount = 0;
    let failCount = 0;

    // Delete torrents atomically with deleteFiles=true to stop seeding and remove files
    if (torrentHashes.length > 0) {
      try {
        await api.bulkDeleteTorrents(torrentHashes, true);
        successCount += torrentHashes.length;
      } catch {
        failCount += torrentHashes.length;
      }
    }

    // Delete standalone local files
    for (const path of nonTorrentPaths) {
      try {
        await api.deleteLocalFile(path);
        successCount++;
      } catch {
        failCount++;
      }
    }

    // Delete selected folders
    for (const folderPath of remainingFolderPaths) {
      try {
        await api.deleteLocalFile(folderPath);
        successCount++;
      } catch {
        failCount++;
      }
    }

    setIsBatchDeleting(false);
    setBatchDeleteModalOpen(false);

    if (successCount > 0) {
      toast.success(`${successCount} item(s) deleted`);
      qc.invalidateQueries({ queryKey: ["local-files", instance?.id] });
      qc.invalidateQueries({ queryKey: ["server-paths", instance?.id] });
      qc.invalidateQueries({ queryKey: ["torrents", instance?.id] });
    }
    if (failCount > 0) {
      toast.error(`Failed to delete ${failCount} item(s)`);
    }

    if (Array.from(selectedPaths).some((p) => currentPath === p || currentPath.startsWith(p + "/"))) {
      const parent = currentPath.substring(0, currentPath.lastIndexOf("/")) || "/";
      setCurrentPath(parent);
    }

    exitSelectMode();
  };

  const copyPath = (path: string) => {
    navigator.clipboard.writeText(path);
    toast.success("Path copied");
  };

  const isLoading = torrentsLoading && localFilesLoading;

  return (
    <div className="space-y-4">
      <div>
        <h1 className="text-2xl font-bold text-text-primary">File Browser</h1>
        <p className="text-sm text-text-secondary mt-1">
          Browse local VPS server storage and configured Rclone remotes as separate storage folders, with direct downloads and cloud uploads.
        </p>
      </div>

      {/* Active Background Downloads & Rclone Uploads */}
      <ActiveDriveDownloads />
      <ActiveRcloneUploads />

      {/* Storage Instance Quick Switcher (Root | VPS | Rclone Remotes) */}
      <div className="flex items-center gap-1.5 overflow-x-auto no-scrollbar pb-0.5">
        <button
          type="button"
          onClick={() => {
            setBrowseMode("root");
            exitSelectMode();
          }}
          className={cn(
            "inline-flex items-center gap-1.5 h-8 px-3 rounded-xl text-xs font-medium border transition-colors flex-shrink-0",
            browseMode === "root"
              ? "bg-accent/15 text-accent border-accent/30"
              : "bg-surface-elevated text-text-secondary border-glass-border hover:text-text-primary hover:bg-glass-hover"
          )}
        >
          <FolderOpen className="w-3.5 h-3.5" />
          <span>All Storage</span>
        </button>

        <button
          type="button"
          onClick={() => {
            setBrowseMode("vps");
            setCurrentPath("/downloads");
            exitSelectMode();
          }}
          className={cn(
            "inline-flex items-center gap-1.5 h-8 px-3 rounded-xl text-xs font-medium border transition-colors flex-shrink-0",
            browseMode === "vps"
              ? "bg-accent/15 text-accent border-accent/30"
              : "bg-surface-elevated text-text-secondary border-glass-border hover:text-text-primary hover:bg-glass-hover"
          )}
        >
          <HardDrive className="w-3.5 h-3.5" />
          <span>VPS Local</span>
        </button>

        {rcloneRemotes.map((rem) => {
          const active = browseMode === "rclone" && activeRemote === rem.name;
          return (
            <button
              key={rem.name}
              type="button"
              onClick={() => {
                setBrowseMode("rclone");
                setActiveRemote(rem.name);
                setRclonePath("");
                exitSelectMode();
              }}
              className={cn(
                "inline-flex items-center gap-1.5 h-8 px-3 rounded-xl text-xs font-medium border transition-colors flex-shrink-0",
                active
                  ? "bg-sky-500/15 text-sky-400 border-sky-500/30"
                  : "bg-surface-elevated text-text-secondary border-glass-border hover:text-sky-400 hover:bg-glass-hover"
              )}
            >
              <Server className="w-3.5 h-3.5" />
              <span>{rem.name}</span>
              {rem.type && (
                <span className="text-[10px] opacity-70 font-mono">({rem.type})</span>
              )}
            </button>
          );
        })}
      </div>

      {/* ── MODE 1: ROOT STORAGE INSTANCES (Separate folders for VPS & Rclone Remotes) ── */}
      {browseMode === "root" && (
        <div className="space-y-3">
          <div className="glass rounded-2xl border border-glass-border overflow-hidden divide-y divide-glass-border/40">
            {/* VPS Local Server Folder */}
            <div
              onClick={() => {
                setBrowseMode("vps");
                setCurrentPath("/downloads");
              }}
              className="flex items-center justify-between gap-3 px-4 py-3.5 min-h-[60px] hover:bg-glass-hover/60 transition-colors cursor-pointer group"
            >
              <div className="flex items-center gap-3 min-w-0 flex-1">
                <div className="w-10 h-10 rounded-xl bg-accent/15 border border-accent/25 flex items-center justify-center text-accent flex-shrink-0">
                  <HardDrive className="w-5 h-5" />
                </div>
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2 flex-wrap">
                    <p className="text-sm font-semibold text-text-primary group-hover:text-accent transition-colors">
                      VPS Local Server
                    </p>
                    <span className="px-2 py-0.5 rounded-full text-[10px] font-semibold bg-accent/15 text-accent border border-accent/25">
                      Local VPS
                    </span>
                  </div>
                  <p className="text-xs text-text-muted font-mono mt-0.5 truncate">
                    {isLoading
                      ? "Scanning local storage..."
                      : `/downloads · ${formatBytes(filteredTree?.size || 0)} · ${allFilteredFiles.length} file${allFilteredFiles.length !== 1 ? "s" : ""}`}
                  </p>
                </div>
              </div>
              <ChevronRight className="w-4 h-4 text-text-muted group-hover:text-text-primary transition-colors flex-shrink-0" />
            </div>

            {/* Rclone Remote Folders */}
            {rcloneConfigLoading ? (
              <div className="px-4 py-4 flex items-center gap-3 text-xs text-text-muted">
                <Loader2 className="w-4 h-4 animate-spin text-sky-400" />
                <span>Memeriksa rclone remotes...</span>
              </div>
            ) : isRcloneConfigured ? (
              rcloneRemotes.map((rem) => (
                <div
                  key={rem.name}
                  onClick={() => {
                    setBrowseMode("rclone");
                    setActiveRemote(rem.name);
                    setRclonePath("");
                  }}
                  className="flex items-center justify-between gap-3 px-4 py-3.5 min-h-[60px] hover:bg-glass-hover/60 transition-colors cursor-pointer group"
                >
                  <div className="flex items-center gap-3 min-w-0 flex-1">
                    <div className="w-10 h-10 rounded-xl bg-sky-500/15 border border-sky-500/25 flex items-center justify-center text-sky-400 flex-shrink-0">
                      <Server className="w-5 h-5" />
                    </div>
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2 flex-wrap">
                        <p className="text-sm font-semibold text-text-primary group-hover:text-sky-400 transition-colors">
                          {rem.name}
                        </p>
                        <span className="px-2 py-0.5 rounded-full text-[10px] font-semibold bg-sky-500/15 text-sky-400 border border-sky-500/25">
                          Rclone{rem.type ? ` · ${rem.type}` : ""}
                        </span>
                      </div>
                      <p className="text-xs text-text-muted font-mono mt-0.5 truncate">
                        {rem.name}: · Browse &amp; direct download remote files
                      </p>
                    </div>
                  </div>
                  <ChevronRight className="w-4 h-4 text-text-muted group-hover:text-text-primary transition-colors flex-shrink-0" />
                </div>
              ))
            ) : (
              <div className="flex items-center justify-between gap-3 px-4 py-3.5 bg-surface-elevated/40">
                <div className="flex items-center gap-3 min-w-0">
                  <div className="w-10 h-10 rounded-xl bg-surface-elevated border border-glass-border flex items-center justify-center text-text-muted flex-shrink-0">
                    <Server className="w-5 h-5" />
                  </div>
                  <div className="min-w-0">
                    <p className="text-sm font-medium text-text-secondary">
                      Rclone Remotes Belum Tersedia
                    </p>
                    <p className="text-xs text-text-muted mt-0.5">
                      Pasang <span className="font-mono">rclone.conf</span> di Settings untuk browsing dan download langsung dari remote.
                    </p>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => navigate("/settings")}
                  className="inline-flex items-center gap-1.5 h-8 px-3 rounded-lg bg-accent hover:bg-accent-hover text-white text-xs font-medium flex-shrink-0 transition-colors"
                >
                  <Settings className="w-3.5 h-3.5" />
                  <span>Settings</span>
                </button>
              </div>
            )}
          </div>
        </div>
      )}

      {/* ── MODE 2: RCLONE REMOTE BROWSER (with Direct Download) ── */}
      {browseMode === "rclone" && (
        <div className="space-y-3">
          {/* Toolbar: Item count, Refresh & Sort */}
          <div className="flex items-center justify-between gap-2 text-xs text-text-muted">
            <div className="flex items-center gap-2">
              <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-sky-500/10 text-sky-400 border border-sky-500/25 font-medium">
                <Server className="w-3.5 h-3.5" />
                <span>{activeRemote}:</span>
                {rcloneFilesData?.remote_type && (
                  <span className="opacity-75">({rcloneFilesData.remote_type})</span>
                )}
              </span>
              <span>
                {sortedRcloneItems.all.length} item{sortedRcloneItems.all.length !== 1 ? "s" : ""}
              </span>
            </div>

            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={() => refetchRcloneFiles()}
                disabled={rcloneFilesFetching}
                className="min-w-[32px] h-8 px-2 flex items-center justify-center rounded-lg bg-surface-elevated border border-glass-border text-text-secondary hover:text-text-primary hover:bg-glass-hover disabled:opacity-50"
                title="Refresh remote folder"
              >
                <RefreshCw className={cn("w-3.5 h-3.5", rcloneFilesFetching && "animate-spin")} />
              </button>

              <div className="relative">
                <button
                  type="button"
                  onClick={() => setShowSortMenu(!showSortMenu)}
                  className="flex items-center gap-1 h-8 px-2.5 rounded-lg bg-surface-elevated border border-glass-border hover:bg-glass-hover transition-colors text-text-secondary hover:text-text-primary text-[11px] sm:text-xs font-medium"
                >
                  <ArrowUpDown className="w-3 h-3 text-text-muted" />
                  <span>{sortLabels[sortBy]}</span>
                  <span className="text-[10px] text-accent font-bold">
                    {sortDir === "asc" ? "↑" : "↓"}
                  </span>
                </button>
                {showSortMenu && (
                  <>
                    <div className="fixed inset-0 z-40" onClick={() => setShowSortMenu(false)} />
                    <div className="absolute right-0 top-9 z-50 min-w-[150px] bg-surface-overlay border border-glass-border rounded-xl shadow-2xl py-1 text-xs animate-fadeIn">
                      {(
                        [
                          ["name", "Name"],
                          ["size", "Size"],
                          ["date", "Date"],
                        ] as [SortOption, string][]
                      ).map(([opt, label]) => (
                        <button
                          key={opt}
                          type="button"
                          onClick={() => setSorting(opt)}
                          className={cn(
                            "w-full px-3 py-2 text-left hover:bg-glass-hover transition-colors flex items-center justify-between",
                            sortBy === opt ? "text-accent font-semibold bg-accent/5" : "text-text-secondary"
                          )}
                        >
                          <span>{label}</span>
                          {sortBy === opt && (
                            <span className="text-[10px] text-accent font-bold">
                              {opt === "date"
                                ? sortDir === "desc"
                                  ? "Newest"
                                  : "Oldest"
                                : sortDir === "asc"
                                  ? "A-Z / Min"
                                  : "Z-A / Max"}
                            </span>
                          )}
                        </button>
                      ))}
                    </div>
                  </>
                )}
              </div>
            </div>
          </div>

          {/* Breadcrumb + Up button */}
          <div className="flex items-center gap-1.5 min-w-0 py-1">
            <button
              type="button"
              onClick={handleGoUp}
              className="flex items-center gap-1 min-h-[30px] px-2 rounded-lg bg-surface-elevated border border-glass-border text-text-secondary hover:text-text-primary hover:bg-glass-hover transition-colors flex-shrink-0 text-xs font-medium"
              title="Go up"
            >
              <ArrowLeft className="w-3.5 h-3.5" />
              <span className="hidden xs:inline">Up</span>
            </button>

            <div className="flex items-center gap-1 overflow-x-auto no-scrollbar py-0.5 text-xs flex-1 min-w-0">
              <button
                type="button"
                onClick={() => setBrowseMode("root")}
                className="flex items-center gap-1 min-h-[30px] px-2.5 rounded-lg font-medium text-text-secondary hover:text-text-primary hover:bg-glass-hover flex-shrink-0"
              >
                <FolderOpen className="w-3.5 h-3.5" />
                <span>Storage</span>
              </button>
              <ChevronRight className="w-3.5 h-3.5 text-text-muted flex-shrink-0 opacity-60" />
              <button
                type="button"
                onClick={() => setRclonePath("")}
                className={cn(
                  "flex items-center gap-1 min-h-[30px] px-2.5 rounded-lg font-medium flex-shrink-0",
                  !rclonePath
                    ? "bg-sky-500/15 text-sky-400 border border-sky-500/25"
                    : "text-text-secondary hover:text-text-primary hover:bg-glass-hover"
                )}
              >
                <Server className="w-3.5 h-3.5" />
                <span>{activeRemote}:</span>
              </button>
              {(rclonePath ? rclonePath.split("/").filter(Boolean) : []).map((seg, idx, arr) => {
                const targetPath = arr.slice(0, idx + 1).join("/");
                const isLast = idx === arr.length - 1;
                return (
                  <div key={targetPath} className="flex items-center gap-1 flex-shrink-0">
                    <ChevronRight className="w-3.5 h-3.5 text-text-muted flex-shrink-0 opacity-60" />
                    <button
                      type="button"
                      onClick={() => setRclonePath(targetPath)}
                      className={cn(
                        "min-h-[30px] px-2.5 rounded-lg font-medium transition-colors whitespace-nowrap max-w-[200px] truncate",
                        isLast
                          ? "bg-sky-500/15 text-sky-400 border border-sky-500/25"
                          : "text-text-secondary hover:text-text-primary hover:bg-glass-hover"
                      )}
                      title={seg}
                    >
                      {seg}
                    </button>
                  </div>
                );
              })}
            </div>
          </div>

          {/* Remote Contents */}
          {rcloneFilesLoading || rcloneFilesFetching ? (
            <ListSkeleton rows={6} />
          ) : rcloneFilesError ? (
            <div className="glass rounded-2xl border border-danger/30 bg-danger/5 p-6 text-center space-y-3">
              <AlertTriangle className="w-7 h-7 text-danger mx-auto" />
              <p className="text-sm font-semibold text-text-primary">
                Gagal memuat isi remote {activeRemote}:
              </p>
              <p className="text-xs text-text-secondary max-w-md mx-auto">
                {(rcloneFilesErrorObj as any)?.response?.data?.detail ||
                  (rcloneFilesErrorObj as any)?.message ||
                  "Unknown rclone error"}
              </p>
              <button
                type="button"
                onClick={() => refetchRcloneFiles()}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-accent text-white text-xs font-medium hover:bg-accent-hover"
              >
                <RefreshCw className="w-3.5 h-3.5" />
                <span>Coba Lagi</span>
              </button>
            </div>
          ) : sortedRcloneItems.all.length === 0 ? (
            <div className="glass rounded-2xl border border-glass-border py-14 text-center space-y-3">
              <FolderOpen className="w-10 h-10 mx-auto text-text-muted opacity-30" />
              <p className="text-text-secondary text-sm">
                {searchQuery ? `No files match "${searchQuery}"` : "This remote folder is empty"}
              </p>
            </div>
          ) : (
            <div className="glass rounded-2xl border border-glass-border overflow-hidden divide-y divide-glass-border/40">
              {/* Remote Folders */}
              {sortedRcloneItems.dirs.map((dir) => (
                <div
                  key={dir.path}
                  onClick={() => setRclonePath(dir.path)}
                  className="flex items-center justify-between gap-3 px-3 sm:px-4 py-2.5 min-h-[48px] hover:bg-glass-hover/60 transition-colors cursor-pointer group"
                >
                  <div className="flex items-center gap-3 min-w-0 flex-1">
                    <FolderOpen className="w-5 h-5 text-amber-400 flex-shrink-0" />
                    <div className="min-w-0 flex-1">
                      <p className="text-xs sm:text-sm font-medium text-text-primary break-words [overflow-wrap:anywhere] line-clamp-2 group-hover:text-sky-400 transition-colors">
                        {dir.name}
                      </p>
                      <p className="text-[11px] text-text-muted mt-0.5">
                        Folder{dir.modified ? ` · ${formatCompactDate(dir.modified)}` : ""}
                      </p>
                    </div>
                  </div>
                  <ChevronRight className="w-4 h-4 text-text-muted group-hover:text-text-primary flex-shrink-0" />
                </div>
              ))}

              {/* Remote Files with Direct Download */}
              {sortedRcloneItems.files.map((file) => (
                <div
                  key={file.path}
                  className="flex items-center justify-between gap-2.5 sm:gap-3 px-3 sm:px-4 py-2.5 min-h-[48px] hover:bg-glass-hover/40 transition-colors group"
                >
                  <div className="flex items-center gap-3 min-w-0 flex-1">
                    <File className="w-5 h-5 text-sky-400 flex-shrink-0" />
                    <div className="min-w-0 flex-1">
                      <p
                        className="text-xs sm:text-sm font-medium text-text-primary break-words [overflow-wrap:anywhere] line-clamp-2"
                        title={file.name}
                      >
                        {file.name}
                      </p>
                      <p className="text-[11px] text-text-muted font-mono mt-0.5 truncate">
                        {formatBytes(file.size)}
                        {file.modified ? ` · ${formatCompactDate(file.modified)}` : ""}
                      </p>
                    </div>
                  </div>

                  <div className="flex items-center gap-1 flex-shrink-0">
                    <button
                      type="button"
                      onClick={() => handleDownloadRcloneFile(file)}
                      className="inline-flex items-center gap-1.5 h-8 px-2.5 rounded-lg bg-sky-500/15 hover:bg-sky-500/25 text-sky-400 border border-sky-500/25 text-xs font-medium transition-colors"
                      title={`Download ${file.name}`}
                    >
                      <Download className="w-3.5 h-3.5" />
                      <span className="hidden sm:inline">Download</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => setRcloneActionItem(file)}
                      className="min-w-[34px] min-h-[34px] flex items-center justify-center rounded-lg text-text-muted hover:text-text-primary hover:bg-glass-hover transition-colors"
                      aria-label={`Actions for ${file.name}`}
                    >
                      <MoreVertical className="w-4 h-4" />
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* ── MODE 3: VPS LOCAL SERVER BROWSER ── */}
      {browseMode === "vps" && (
        <>
      {/* Stats Summary */}
      {isLoading ? (
        <Skeleton className="h-4 w-44" />
      ) : (
        <div className="flex items-center gap-4 text-xs sm:text-sm text-text-secondary">
          <span className="flex items-center gap-1.5 font-medium">
            <HardDrive className="w-4 h-4 text-accent" />
            {formatBytes(filteredTree?.size || 0)} total
          </span>
          <span className="text-text-muted">
            {allFilteredFiles.length} file{allFilteredFiles.length !== 1 ? "s" : ""} listed
          </span>
        </div>
      )}

      {/* ── TOOLBAR: Separate Select Button, Status Filters & Drive-Style Sort Dropdown ── */}
      {isSelectMode ? (
        /* Active Selection Bar: Sleek, compact & responsive */
        <div className="flex items-center justify-between gap-2 px-3 py-1.5 rounded-xl bg-accent/10 border border-accent/25 text-xs w-full animate-fadeIn overflow-x-auto no-scrollbar">
          <label className="flex items-center gap-2 cursor-pointer select-none font-medium text-text-primary flex-shrink-0">
            <input
              type="checkbox"
              checked={allVisibleSelected}
              onChange={toggleSelectAll}
              className="w-4 h-4 rounded accent-accent cursor-pointer flex-shrink-0"
            />
            <span className="text-xs">
              {selectedPaths.size > 0
                ? `${selectedPaths.size} selected`
                : `Select All (${currentViewItems.length})`}
            </span>
          </label>

          <div className="flex items-center gap-1.5 sm:gap-2 ml-auto flex-shrink-0">
            {selectedPaths.size > 0 && (
              <>
                <button
                  type="button"
                  onClick={handleBatchUploadToDrive}
                  className="inline-flex items-center gap-1.5 h-8 px-2.5 sm:px-3 rounded-lg bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-medium shadow-sm transition-colors flex-shrink-0"
                  title="Upload selected items to Google Drive"
                >
                  <UploadCloud className="w-3.5 h-3.5 flex-shrink-0" />
                  <span className="hidden sm:inline">Upload to Drive</span>
                  <span className="sm:hidden">Drive</span>
                  <span>({selectedPaths.size})</span>
                </button>
                <button
                  type="button"
                  onClick={handleBatchUploadToRclone}
                  className="inline-flex items-center gap-1.5 h-8 px-2.5 sm:px-3 rounded-lg bg-sky-600 hover:bg-sky-700 text-white text-xs font-medium shadow-sm transition-colors flex-shrink-0"
                  title="Upload selected items via Rclone"
                >
                  <Server className="w-3.5 h-3.5 flex-shrink-0" />
                  <span className="hidden sm:inline">Rclone</span>
                  <span>({selectedPaths.size})</span>
                </button>
                <button
                  type="button"
                  onClick={() => setBatchDeleteModalOpen(true)}
                  className="inline-flex items-center gap-1.5 h-8 px-2.5 sm:px-3 rounded-lg bg-rose-600 hover:bg-rose-700 text-white text-xs font-medium shadow-sm transition-colors flex-shrink-0"
                  title="Delete selected items from server"
                >
                  <Trash2 className="w-3.5 h-3.5 flex-shrink-0" />
                  <span>Delete ({selectedPaths.size})</span>
                </button>
              </>
            )}
            <button
              type="button"
              onClick={exitSelectMode}
              className="h-8 px-2.5 sm:px-3 rounded-lg bg-surface-elevated border border-glass-border hover:bg-glass-hover text-xs font-medium text-text-primary transition-colors flex-shrink-0"
            >
              Done
            </button>
          </div>
        </div>
      ) : (
        /* Normal Mode: Separated Select Button, Filter Pills & Sort Dropdown */
        <div className="flex flex-wrap items-center justify-between gap-2.5 text-xs text-text-muted w-full">
          {/* Left: Standalone Select Button & Status Filters */}
          <div className="flex items-center gap-2 flex-wrap">
            <button
              type="button"
              onClick={() => setIsSelectMode(true)}
              className="flex items-center gap-1.5 h-8 px-2.5 rounded-lg bg-surface-elevated border border-glass-border hover:bg-glass-hover transition-colors text-text-secondary hover:text-text-primary text-[11px] sm:text-xs font-medium flex-shrink-0"
              title="Select multiple files & folders"
            >
              <CheckSquare className="w-3.5 h-3.5 text-accent" />
              <span>Select</span>
            </button>

            {/* Status Filter Pills: All | Seeding | Unseeded */}
            <div className="inline-flex items-center gap-0.5 sm:gap-1 p-0.5 sm:p-1 rounded-xl bg-surface-elevated/80 border border-glass-border flex-shrink-0">
              <button
                type="button"
                onClick={() => setFilterStatus("all")}
                className={cn(
                  "h-7 px-2 sm:px-2.5 rounded-lg text-xs font-medium transition-all flex-shrink-0",
                  filterStatus === "all"
                    ? "bg-accent text-white shadow-sm font-semibold"
                    : "text-text-secondary hover:text-text-primary hover:bg-glass-hover"
                )}
              >
                All
              </button>
              <button
                type="button"
                onClick={() => setFilterStatus("seeding")}
                className={cn(
                  "h-7 px-2 sm:px-2.5 rounded-lg text-xs font-medium transition-all flex-shrink-0",
                  filterStatus === "seeding"
                    ? "bg-emerald-500 text-white shadow-sm font-semibold"
                    : "text-text-secondary hover:text-emerald-400 hover:bg-glass-hover"
                )}
              >
                Seeding
              </button>
              <button
                type="button"
                onClick={() => setFilterStatus("unseeded")}
                className={cn(
                  "h-7 px-2 sm:px-2.5 rounded-lg text-xs font-medium transition-all flex-shrink-0",
                  filterStatus === "unseeded"
                    ? "bg-amber-500 text-white shadow-sm font-semibold"
                    : "text-text-secondary hover:text-amber-400 hover:bg-glass-hover"
                )}
              >
                Unseeded
              </button>
            </div>

            <span className="text-[11px] text-text-muted hidden sm:inline">
              {currentViewItems.length} {currentViewItems.length === 1 ? "item" : "items"}
            </span>
          </div>

          {/* Right: Drive-Style Sort Dropdown Menu */}
          <div className="flex items-center gap-1.5 flex-shrink-0 ml-auto">
            <div className="relative">
              <button
                type="button"
                onClick={() => setShowSortMenu(!showSortMenu)}
                className="flex items-center gap-1 h-8 px-2.5 rounded-lg bg-surface-elevated border border-glass-border hover:bg-glass-hover transition-colors text-text-secondary hover:text-text-primary text-[11px] sm:text-xs font-medium"
                title="Sort files & folders"
              >
                <ArrowUpDown className="w-3 h-3 text-text-muted" />
                <span>{sortLabels[sortBy]}</span>
                <span className="text-[10px] text-accent font-bold">
                  {sortDir === "asc" ? "↑" : "↓"}
                </span>
              </button>

              {showSortMenu && (
                <>
                  <div className="fixed inset-0 z-40" onClick={() => setShowSortMenu(false)} />
                  <div className="absolute right-0 top-9 z-50 min-w-[150px] bg-surface-overlay border border-glass-border rounded-xl shadow-2xl py-1 text-xs animate-fadeIn">
                    {(
                      [
                        ["name", "Name"],
                        ["size", "Size"],
                        ["date", "Date"],
                      ] as [SortOption, string][]
                    ).map(([opt, label]) => (
                      <button
                        key={opt}
                        type="button"
                        onClick={() => setSorting(opt)}
                        className={cn(
                          "w-full px-3 py-2 text-left hover:bg-glass-hover transition-colors flex items-center justify-between",
                          sortBy === opt ? "text-accent font-semibold bg-accent/5" : "text-text-secondary"
                        )}
                      >
                        <span>{label}</span>
                        {sortBy === opt && (
                          <span className="text-[10px] text-accent font-bold">
                            {sortDir === "asc" ? "A-Z / Min" : "Z-A / Max"}
                          </span>
                        )}
                      </button>
                    ))}
                  </div>
                </>
              )}
            </div>
          </div>
        </div>
      )}

      {/* ── BREADCRUMB DIRECTORY NAVIGATION (Like /drive) ── */}
      {!isSearching && (
        <div className="flex items-center gap-1.5 min-w-0 py-1">
          <button
            type="button"
            onClick={handleGoUp}
            className="flex items-center gap-1 min-h-[30px] px-2 rounded-lg bg-surface-elevated border border-glass-border text-text-secondary hover:text-text-primary hover:bg-glass-hover transition-colors flex-shrink-0 text-xs font-medium"
            title={effectivePath === "/" ? "Back to Storage Instances" : "Go up one folder"}
            aria-label="Go up one folder"
          >
            <ArrowLeft className="w-3.5 h-3.5" />
            <span className="hidden xs:inline">Up</span>
          </button>

          <div
            ref={breadcrumbScrollRef}
            className="flex items-center gap-1 overflow-x-auto no-scrollbar scroll-smooth py-0.5 text-xs flex-1 min-w-0"
          >
            <button
              type="button"
              onClick={() => setBrowseMode("root")}
              className="flex items-center gap-1 min-h-[30px] px-2.5 rounded-lg font-medium text-text-secondary hover:text-text-primary hover:bg-glass-hover flex-shrink-0"
            >
              <FolderOpen className="w-3.5 h-3.5" />
              <span>Storage</span>
            </button>
            <ChevronRight className="w-3.5 h-3.5 text-text-muted flex-shrink-0 opacity-60" />
            {breadcrumbs.map((crumb, idx) => {
              const isLast = idx === breadcrumbs.length - 1;
              return (
                <div key={crumb.path} className="flex items-center gap-1 flex-shrink-0">
                  {idx > 0 && (
                    <ChevronRight className="w-3.5 h-3.5 text-text-muted flex-shrink-0 opacity-60" />
                  )}
                  <button
                    type="button"
                    onClick={() => setCurrentPath(crumb.path)}
                    className={cn(
                      "flex items-center gap-1.5 min-h-[30px] px-2.5 rounded-lg font-medium transition-colors flex-shrink-0 whitespace-nowrap max-w-[200px] sm:max-w-[300px] truncate",
                      isLast
                        ? "bg-accent/15 text-accent border border-accent/25"
                        : "text-text-secondary hover:text-text-primary hover:bg-glass-hover"
                    )}
                    title={crumb.name}
                  >
                    {idx === 0 && <HardDrive className="w-3.5 h-3.5 flex-shrink-0" />}
                    <span className="truncate">{crumb.name}</span>
                  </button>
                </div>
              );
            })}
          </div>

          {effectivePath !== "/" && currentNode && (
            <button
              type="button"
              onClick={() => {
                setActionTarget({
                  type: "folder",
                  title: currentNode.name,
                  savePath: currentNode.path,
                });
              }}
              className="min-w-[30px] h-[30px] flex items-center justify-center rounded-lg bg-surface-elevated border border-glass-border text-text-secondary hover:text-text-primary hover:bg-glass-hover transition-colors flex-shrink-0"
              title={`Folder options for ${currentNode.name}`}
              aria-label="Folder options"
            >
              <MoreVertical className="w-3.5 h-3.5" />
            </button>
          )}
        </div>
      )}

      {/* Search Filter Active Notice */}
      {isSearching && (
        <div className="flex items-center justify-between gap-2 px-3 py-2 rounded-xl bg-accent/10 border border-accent/25 text-xs">
          <div className="flex items-center gap-2 truncate">
            <Search className="w-3.5 h-3.5 text-accent flex-shrink-0" />
            <span className="text-text-secondary">
              Searching for: <strong className="text-text-primary font-semibold">"{searchQuery}"</strong> ({visibleFiles.length} result{visibleFiles.length !== 1 ? "s" : ""})
            </span>
          </div>
          <button
            type="button"
            onClick={() => setSearchQuery("")}
            className="flex items-center gap-1 px-2 py-0.5 rounded-md hover:bg-accent/20 text-accent font-medium transition-colors flex-shrink-0"
          >
            <X className="w-3 h-3" />
            <span>Clear search</span>
          </button>
        </div>
      )}

      {/* ── RESPONSIVE DRIVE-STYLE DIRECTORY LIST (Flush Left, No Void, Divided Rows) ── */}
      {isLoading ? (
        <ListSkeleton rows={6} />
      ) : !filteredTree ? (
        <div className="glass rounded-2xl border border-glass-border py-14 text-center space-y-3">
          <FolderOpen className="w-10 h-10 mx-auto text-text-muted opacity-30" />
          <p className="text-text-secondary text-sm">No files found on server</p>
        </div>
      ) : isSearching ? (
        /* Search results view */
        <div className="glass rounded-2xl border border-glass-border overflow-hidden divide-y divide-glass-border/40">
          {visibleFiles.length === 0 ? (
            <div className="py-14 text-center space-y-3">
              <Search className="w-10 h-10 mx-auto text-text-muted opacity-30" />
              <p className="text-text-secondary text-sm">No files match "{searchQuery}"</p>
            </div>
          ) : (
            visibleFiles.map((file) => {
              const isSeeding = file.torrent && file.torrent.progress >= 100;
              const isDownloading = file.torrent && file.torrent.progress < 100;
              const isSelected = selectedPaths.has(file.path);

              return (
                <div
                  key={file.path}
                  onClick={() => {
                    if (isSelectMode) toggleSelectPath(file.path);
                  }}
                  className={cn(
                    "flex items-start justify-between gap-2.5 sm:gap-3 px-3 sm:px-4 py-2.5 min-h-[48px] transition-colors group",
                    isSelectMode ? "cursor-pointer" : "",
                    isSelected
                      ? "bg-accent/15 border-l-2 border-l-accent"
                      : "hover:bg-glass-hover/40 border-l-2 border-l-transparent"
                  )}
                >
                  <div className="flex items-start gap-2.5 sm:gap-3 min-w-0 flex-1">
                    {isSelectMode && (
                      <input
                        type="checkbox"
                        checked={isSelected}
                        onChange={(e) => {
                          e.stopPropagation();
                          toggleSelectPath(file.path);
                        }}
                        onClick={(e) => e.stopPropagation()}
                        className="mt-0.5 w-4 h-4 rounded accent-accent cursor-pointer flex-shrink-0"
                      />
                    )}

                    <span className="mt-0.5 flex-shrink-0 flex items-center justify-center">
                      {isSeeding ? (
                        <ArrowUpCircle className="w-4 h-4 sm:w-5 sm:h-5 text-emerald-400" />
                      ) : isDownloading ? (
                        <ArrowDownCircle className="w-4 h-4 sm:w-5 sm:h-5 text-sky-400" />
                      ) : file.isDriveCompleted ? (
                        <CloudDownload className="w-4 h-4 sm:w-5 sm:h-5 text-purple-400" />
                      ) : (
                        <File className="w-4 h-4 sm:w-5 sm:h-5 text-text-secondary" />
                      )}
                    </span>

                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5 sm:gap-2 min-w-0 flex-wrap">
                        <p
                          className="text-xs sm:text-sm font-medium text-text-primary break-words [overflow-wrap:anywhere] line-clamp-2 leading-snug group-hover:text-accent transition-colors"
                          title={file.name}
                        >
                          {file.name}
                        </p>

                        {isSeeding ? (
                          <span className="inline-flex items-center gap-1 px-1.5 sm:px-2 py-0.5 rounded-full text-[10px] font-semibold bg-emerald-500/15 text-emerald-400 border border-emerald-500/30 flex-shrink-0">
                            <Radio className="w-2.5 h-2.5 animate-pulse" />
                            Seeding
                          </span>
                        ) : isDownloading ? (
                          <span className="inline-flex items-center gap-1 px-1.5 sm:px-2 py-0.5 rounded-full text-[10px] font-semibold bg-sky-500/15 text-sky-400 border border-sky-500/30 flex-shrink-0">
                            Downloading
                          </span>
                        ) : file.isDriveCompleted ? (
                          <span className="inline-flex items-center gap-1 px-1.5 sm:px-2 py-0.5 rounded-full text-[10px] font-semibold bg-purple-500/15 text-purple-400 border border-purple-500/30 flex-shrink-0">
                            From Drive
                          </span>
                        ) : (
                          <span className="inline-flex items-center gap-1 px-1.5 sm:px-2 py-0.5 rounded-full text-[10px] font-semibold bg-zinc-500/15 text-zinc-300 border border-zinc-500/30 flex-shrink-0">
                            Unseeded
                          </span>
                        )}
                      </div>

                      <p className="text-[11px] sm:text-xs text-text-muted font-mono leading-tight mt-0.5 truncate">
                        {formatBytes(file.size)}
                        {isSeeding ? (
                          <>
                            {" "}• Ratio {(file.torrent?.ratio ?? 0).toFixed(2)}
                            {file.torrent?.upload_speed && file.torrent.upload_speed > 0 ? (
                              <> • ↑ {formatBytes(file.torrent.upload_speed)}/s</>
                            ) : null}
                          </>
                        ) : isDownloading ? (
                          <>
                            {" "}• {file.torrent!.progress.toFixed(1)}%
                            {file.torrent?.download_speed && file.torrent.download_speed > 0 ? (
                              <> • ↓ {formatBytes(file.torrent.download_speed)}/s</>
                            ) : null}
                          </>
                        ) : (
                          <> • Local Storage</>
                        )}
                        <span className="text-text-muted/80 ml-1.5">
                          in {file.path.substring(0, file.path.lastIndexOf("/")) || "/"}
                        </span>
                      </p>
                    </div>
                  </div>

                  {!isSelectMode && (
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        setActionTarget({
                          type: "file",
                          title: file.name,
                          savePath: file.path,
                          torrentHash: file.torrentHash || file.torrent?.hash,
                        });
                      }}
                      className="min-w-[34px] min-h-[34px] flex items-center justify-center rounded-lg text-text-muted hover:text-text-primary hover:bg-glass-hover transition-colors flex-shrink-0 mt-0.5"
                      aria-label={`Actions for ${file.name}`}
                    >
                      <MoreVertical className="w-4 h-4" />
                    </button>
                  )}
                </div>
              );
            })
          )}
        </div>
      ) : (
        /* Directory view: Subfolders first, then files */
        <div className="glass rounded-2xl border border-glass-border overflow-hidden divide-y divide-glass-border/40">
          {/* Active downloads placeholder in current directory */}
          {currentNode?.activeDownloads?.map((d) => (
            <div
              key={d.task_id}
              className="flex items-start justify-between gap-2.5 sm:gap-3 px-3 sm:px-4 py-2.5 min-h-[48px] bg-sky-500/[0.04] hover:bg-sky-500/[0.08] border-l-2 border-l-sky-400 transition-colors"
            >
              <div className="flex items-start gap-2.5 sm:gap-3 min-w-0 flex-1">
                <span className="mt-0.5 flex-shrink-0 flex items-center justify-center">
                  <HardDriveDownload className="w-4 h-4 sm:w-5 sm:h-5 text-sky-400 animate-bounce" />
                </span>
                <div className="min-w-0 flex-1">
                  <p className="text-xs sm:text-sm font-medium text-text-primary break-words [overflow-wrap:anywhere] line-clamp-2 leading-snug">
                    {d.filename}
                  </p>
                  <p className="text-[11px] sm:text-xs text-text-muted font-mono leading-tight mt-0.5 truncate">
                    {d.total_bytes > 0 ? formatBytes(d.total_bytes) : "Unknown size"} ·{" "}
                    <span className="text-sky-400 font-semibold">
                      {d.progress_percent.toFixed(1)}%
                    </span>
                    <span className="text-text-muted ml-1.5">
                      (Downloading from Drive{d.speed_bytes_sec > 0 ? ` • ${formatBytes(d.speed_bytes_sec)}/s` : ""})
                    </span>
                  </p>
                </div>
              </div>

              <div className="flex items-center gap-1.5 flex-shrink-0 mt-0.5">
                <span className="px-2 py-0.5 rounded text-[10px] font-medium bg-sky-500/15 text-sky-400 border border-sky-500/20 animate-pulse">
                  {d.progress_percent >= 100 ? "100.0%" : `${d.progress_percent.toFixed(1)}%`}
                </span>
              </div>
            </div>
          ))}

          {/* Subfolders in current directory */}
          {currentNode?.children?.map((folder) => {
            const isFolderSelected = selectedPaths.has(folder.path);
            return (
              <div
                key={folder.path}
                onClick={() => {
                  if (isSelectMode) {
                    toggleSelectPath(folder.path);
                  } else {
                    setCurrentPath(folder.path);
                  }
                }}
                className={cn(
                  "flex items-center justify-between gap-2.5 sm:gap-3 px-3 sm:px-4 py-2.5 min-h-[48px] transition-colors group cursor-pointer",
                  isFolderSelected
                    ? "bg-accent/15 border-l-2 border-l-accent"
                    : "hover:bg-glass-hover/60 border-l-2 border-l-transparent"
                )}
              >
                <div className="flex items-center gap-2.5 sm:gap-3 min-w-0 flex-1">
                  {isSelectMode && (
                    <input
                      type="checkbox"
                      checked={isFolderSelected}
                      onChange={(e) => {
                        e.stopPropagation();
                        toggleSelectPath(folder.path);
                      }}
                      onClick={(e) => e.stopPropagation()}
                      className="w-4 h-4 rounded accent-accent cursor-pointer flex-shrink-0"
                    />
                  )}
                  <FolderOpen className="w-5 h-5 text-amber-400 flex-shrink-0" />
                  <div className="min-w-0 flex-1">
                    <p className="text-xs sm:text-sm font-medium text-text-primary break-words [overflow-wrap:anywhere] line-clamp-2 leading-snug group-hover:text-accent transition-colors">
                      {folder.name}
                    </p>
                    <p className="text-[11px] text-text-muted leading-tight mt-0.5">
                      Folder · {formatBytes(folder.size)} · {folder.children.length + folder.localFiles.length} item{folder.children.length + folder.localFiles.length !== 1 ? "s" : ""}
                    </p>
                  </div>
                </div>

                {!isSelectMode && (
                  <div className="flex items-center gap-1 flex-shrink-0">
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        setActionTarget({
                          type: "folder",
                          title: folder.name,
                          savePath: folder.path,
                        });
                      }}
                      className="min-w-[34px] min-h-[34px] flex items-center justify-center rounded-lg text-text-muted hover:text-text-primary hover:bg-glass-hover transition-colors flex-shrink-0"
                      aria-label={`Actions for folder ${folder.name}`}
                    >
                      <MoreVertical className="w-4 h-4" />
                    </button>
                    <ChevronRight className="w-4 h-4 text-text-muted group-hover:text-text-primary transition-colors" />
                  </div>
                )}
              </div>
            );
          })}

          {/* Files in current directory */}
          {currentNode?.localFiles?.map((file) => {
            const isSeeding = file.torrent && file.torrent.progress >= 100;
            const isDownloading = file.torrent && file.torrent.progress < 100;
            const isSelected = selectedPaths.has(file.path);

            return (
              <div
                key={file.path}
                onClick={() => {
                  if (isSelectMode) toggleSelectPath(file.path);
                }}
                className={cn(
                  "flex items-start justify-between gap-2.5 sm:gap-3 px-3 sm:px-4 py-2.5 min-h-[48px] transition-colors group",
                  isSelectMode ? "cursor-pointer" : "",
                  isSelected
                    ? "bg-accent/15 border-l-2 border-l-accent"
                    : "hover:bg-glass-hover/40 border-l-2 border-l-transparent"
                )}
              >
                <div className="flex items-start gap-2.5 sm:gap-3 min-w-0 flex-1">
                  {isSelectMode && (
                    <input
                      type="checkbox"
                      checked={isSelected}
                      onChange={(e) => {
                        e.stopPropagation();
                        toggleSelectPath(file.path);
                      }}
                      onClick={(e) => e.stopPropagation()}
                      className="mt-0.5 w-4 h-4 rounded accent-accent cursor-pointer flex-shrink-0"
                    />
                  )}

                  <span className="mt-0.5 flex-shrink-0 flex items-center justify-center">
                    {isSeeding ? (
                      <ArrowUpCircle className="w-4 h-4 sm:w-5 sm:h-5 text-emerald-400" />
                    ) : isDownloading ? (
                      <ArrowDownCircle className="w-4 h-4 sm:w-5 sm:h-5 text-sky-400" />
                    ) : file.isDriveCompleted ? (
                      <CloudDownload className="w-4 h-4 sm:w-5 sm:h-5 text-purple-400" />
                    ) : (
                      <File className="w-4 h-4 sm:w-5 sm:h-5 text-text-secondary" />
                    )}
                  </span>

                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5 sm:gap-2 min-w-0 flex-wrap">
                      <p
                        className="text-xs sm:text-sm font-medium text-text-primary break-words [overflow-wrap:anywhere] line-clamp-2 leading-snug group-hover:text-accent transition-colors"
                        title={file.name}
                      >
                        {file.name}
                      </p>

                      {isSeeding ? (
                        <span className="inline-flex items-center gap-1 px-1.5 sm:px-2 py-0.5 rounded-full text-[10px] font-semibold bg-emerald-500/15 text-emerald-400 border border-emerald-500/30 flex-shrink-0">
                          <Radio className="w-2.5 h-2.5 animate-pulse" />
                          Seeding
                        </span>
                      ) : isDownloading ? (
                        <span className="inline-flex items-center gap-1 px-1.5 sm:px-2 py-0.5 rounded-full text-[10px] font-semibold bg-sky-500/15 text-sky-400 border border-sky-500/30 flex-shrink-0">
                          Downloading
                        </span>
                      ) : file.isDriveCompleted ? (
                        <span className="inline-flex items-center gap-1 px-1.5 sm:px-2 py-0.5 rounded-full text-[10px] font-semibold bg-purple-500/15 text-purple-400 border border-purple-500/30 flex-shrink-0">
                          From Drive
                        </span>
                      ) : (
                        <span className="inline-flex items-center gap-1 px-1.5 sm:px-2 py-0.5 rounded-full text-[10px] font-semibold bg-zinc-500/15 text-zinc-300 border border-zinc-500/30 flex-shrink-0">
                          Unseeded
                        </span>
                      )}
                    </div>

                    <p className="text-[11px] sm:text-xs text-text-muted font-mono leading-tight mt-0.5 truncate">
                      {formatBytes(file.size)}
                      {isSeeding ? (
                        <>
                          {" "}• Ratio {(file.torrent?.ratio ?? 0).toFixed(2)}
                          {file.torrent?.upload_speed && file.torrent.upload_speed > 0 ? (
                            <> • ↑ {formatBytes(file.torrent.upload_speed)}/s</>
                          ) : null}
                        </>
                      ) : isDownloading ? (
                        <>
                          {" "}• {file.torrent!.progress.toFixed(1)}%
                          {file.torrent?.download_speed && file.torrent.download_speed > 0 ? (
                            <> • ↓ {formatBytes(file.torrent.download_speed)}/s</>
                          ) : null}
                        </>
                      ) : (
                        <> • Local Storage</>
                      )}
                    </p>
                  </div>
                </div>

                {!isSelectMode && (
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      setActionTarget({
                        type: "file",
                        title: file.name,
                        savePath: file.path,
                        torrentHash: file.torrentHash || file.torrent?.hash,
                      });
                    }}
                    className="min-w-[34px] min-h-[34px] flex items-center justify-center rounded-lg text-text-muted hover:text-text-primary hover:bg-glass-hover transition-colors flex-shrink-0 mt-0.5"
                    aria-label={`Actions for ${file.name}`}
                  >
                    <MoreVertical className="w-4 h-4" />
                  </button>
                )}
              </div>
            );
          })}

          {/* Empty Folder State */}
          {(!currentNode?.children || currentNode.children.length === 0) &&
            (!currentNode?.localFiles || currentNode.localFiles.length === 0) &&
            (!currentNode?.activeDownloads || currentNode.activeDownloads.length === 0) && (
              <div className="py-14 text-center space-y-3">
                <FolderOpen className="w-10 h-10 mx-auto text-text-muted opacity-30" />
                <p className="text-text-secondary text-sm">This folder is empty</p>
                {effectivePath !== "/" && (
                  <button
                    type="button"
                    onClick={handleGoUp}
                    className="inline-flex items-center gap-1.5 text-xs text-accent hover:underline font-medium"
                  >
                    <ArrowLeft className="w-3.5 h-3.5" />
                    <span>Go back to parent folder</span>
                  </button>
                )}
              </div>
            )}
        </div>
      )}

      {/* File/Folder Action Sheet */}
      {actionTarget && (
        <div className="fixed inset-0 z-50 flex items-end md:items-center justify-center p-0 md:p-4">
          <div
            className="fixed inset-0 bg-black/60 backdrop-blur-sm"
            onClick={() => setActionTarget(null)}
          />
          <div
            className="relative w-full md:max-w-md bg-surface-overlay border border-glass-border rounded-t-3xl md:rounded-2xl p-4 space-y-2 z-10 shadow-2xl"
            style={{
              paddingBottom: "calc(env(safe-area-inset-bottom, 0px) + 16px)",
            }}
          >
            <div className="flex items-center justify-between gap-3 pb-3 border-b border-glass-border">
              <div className="min-w-0">
                <p className="text-sm font-semibold text-text-primary truncate">
                  {actionTarget.title}
                </p>
                <p className="text-xs text-text-muted font-mono truncate">
                  {actionTarget.savePath}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setActionTarget(null)}
                className="min-w-[44px] min-h-[44px] flex items-center justify-center rounded-xl text-text-secondary hover:bg-glass-hover"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            {/* Rename File / Folder */}
            <button
              type="button"
              onClick={() => {
                const target = actionTarget;
                setActionTarget(null);
                setRenameModalTarget({
                  path: target.savePath,
                  name: target.title,
                });
              }}
              className="flex items-center gap-3 w-full px-4 min-h-[48px] rounded-xl text-sm font-medium text-text-primary hover:bg-glass-hover transition-colors"
            >
              <Pencil className="w-5 h-5 text-accent" />
              Rename
            </button>

            {/* Seed with Torrent / Magnet */}
            <button
              type="button"
              onClick={() => {
                const target = actionTarget;
                setActionTarget(null);
                openAddTorrentWithPrefill({
                  savePath: target.savePath,
                  reseedMode: true,
                  skipChecking: true,
                  title: target.title,
                });
              }}
              className="flex items-center gap-3 w-full px-4 min-h-[48px] rounded-xl text-sm font-medium text-accent bg-accent/10 hover:bg-accent/20 transition-colors"
            >
              <RefreshCw className="w-5 h-5" />
              Seed with Torrent / Magnet
            </button>

            {/* Upload to Google Drive */}
            <button
              type="button"
              onClick={() => handleUploadToDrive(actionTarget)}
              className="flex items-center gap-3 w-full px-4 min-h-[48px] rounded-xl text-sm font-medium text-text-primary hover:bg-glass-hover transition-colors"
            >
              <UploadCloud className="w-5 h-5 text-accent" />
              Upload to Google Drive
            </button>

            {/* Upload to Rclone Remote */}
            <button
              type="button"
              onClick={() => handleUploadToRclone(actionTarget)}
              className="flex items-center gap-3 w-full px-4 min-h-[48px] rounded-xl text-sm font-medium text-text-primary hover:bg-glass-hover transition-colors"
            >
              <Server className="w-5 h-5 text-sky-400" />
              Upload to Rclone Remote
            </button>

            {/* Copy Server Path */}
            <button
              type="button"
              onClick={() => {
                copyPath(actionTarget.savePath);
                setActionTarget(null);
              }}
              className="flex items-center gap-3 w-full px-4 min-h-[48px] rounded-xl text-sm font-medium text-text-primary hover:bg-glass-hover transition-colors"
            >
              <Copy className="w-5 h-5 text-text-secondary" />
              Copy Server Path
            </button>

            {/* Delete Option */}
            {actionTarget.torrentHash ? (
              <div className="pt-2 border-t border-glass-border">
                <button
                  type="button"
                  onClick={() => {
                    const hash = actionTarget.torrentHash!;
                    setActionTarget(null);
                    setDeleteConfirmHash(hash);
                  }}
                  className="flex items-center gap-3 w-full px-4 min-h-[48px] rounded-xl text-sm font-medium text-danger hover:bg-danger/10 transition-colors"
                >
                  <Trash2 className="w-5 h-5" />
                  Delete Torrent
                </button>
              </div>
            ) : actionTarget.type === "folder" ? (
              <div className="pt-2 border-t border-glass-border">
                <button
                  type="button"
                  onClick={() => {
                    const target = {
                      type: "folder" as const,
                      name: actionTarget.title,
                      path: actionTarget.savePath,
                    };
                    setActionTarget(null);
                    setItemToDelete(target);
                  }}
                  className="flex items-center gap-3 w-full px-4 min-h-[48px] rounded-xl text-sm font-medium text-danger hover:bg-danger/10 transition-colors"
                >
                  <Trash2 className="w-5 h-5" />
                  Delete Folder
                </button>
              </div>
            ) : actionTarget.type === "file" ? (
              <div className="pt-2 border-t border-glass-border">
                <button
                  type="button"
                  onClick={() => {
                    const target = {
                      type: "file" as const,
                      name: actionTarget.title,
                      path: actionTarget.savePath,
                    };
                    setActionTarget(null);
                    setItemToDelete(target);
                  }}
                  className="flex items-center gap-3 w-full px-4 min-h-[48px] rounded-xl text-sm font-medium text-danger hover:bg-danger/10 transition-colors"
                >
                  <Trash2 className="w-5 h-5" />
                  Delete Local File
                </button>
              </div>
            ) : null}
          </div>
        </div>
      )}

      {/* ── Single Delete Confirmation Modal (Folder or File) ── */}
      {itemToDelete && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
          <div
            className="fixed inset-0 bg-black/60 backdrop-blur-sm"
            onClick={() => !deleteLocalFileMutation.isPending && setItemToDelete(null)}
          />
          <div className="relative w-full max-w-sm glass bg-surface-overlay border border-glass-border rounded-2xl p-5 space-y-4 shadow-2xl z-10 animate-fadeIn">
            <div className="flex items-center gap-3 text-danger">
              <div className="w-9 h-9 rounded-xl bg-danger/15 flex items-center justify-center">
                <AlertTriangle className="w-5 h-5 text-danger" />
              </div>
              <h3 className="text-base font-semibold text-text-primary">
                Delete {itemToDelete.type === "folder" ? "Folder" : "File"}
              </h3>
            </div>
            <p className="text-xs sm:text-sm text-text-secondary leading-relaxed">
              Are you sure you want to permanently delete{" "}
              <span className="font-semibold text-text-primary break-all">
                &ldquo;{itemToDelete.name}&rdquo;
              </span>
              {itemToDelete.type === "folder" ? " and all its contents" : ""}{" "}
              from the server storage? This action cannot be undone.
            </p>
            <div className="flex items-center justify-end gap-2 pt-2">
              <button
                type="button"
                disabled={deleteLocalFileMutation.isPending}
                onClick={() => setItemToDelete(null)}
                className="min-h-[38px] px-4 rounded-xl text-sm text-text-secondary hover:bg-glass-hover disabled:opacity-50"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={handleConfirmDeleteSingle}
                disabled={deleteLocalFileMutation.isPending}
                className="min-h-[38px] px-4 rounded-xl text-sm font-medium bg-danger hover:bg-danger/80 text-white disabled:opacity-50 transition-colors flex items-center gap-2"
              >
                {deleteLocalFileMutation.isPending ? (
                  <>
                    <Loader2 className="w-4 h-4 animate-spin" />
                    <span>Deleting...</span>
                  </>
                ) : (
                  <span>Delete</span>
                )}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Batch Delete Confirmation Modal */}
      {batchDeleteModalOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
          <div
            className="fixed inset-0 bg-black/60 backdrop-blur-sm"
            onClick={() => !isBatchDeleting && setBatchDeleteModalOpen(false)}
          />
          <div className="relative w-full max-w-sm glass bg-surface-overlay border border-glass-border rounded-2xl p-5 space-y-4 shadow-2xl z-10">
            <div className="flex items-center gap-3 text-danger">
              <div className="w-9 h-9 rounded-xl bg-danger/15 flex items-center justify-center">
                <AlertTriangle className="w-5 h-5 text-danger" />
              </div>
              <h3 className="text-base font-semibold text-text-primary">
                Delete {selectedPaths.size} Item(s)
              </h3>
            </div>
            <p className="text-xs sm:text-sm text-text-secondary leading-relaxed">
              Are you sure you want to delete {selectedPaths.size} selected item(s) (files &amp; folders) from local server storage? This action cannot be undone.
            </p>
            <div className="flex items-center justify-end gap-2 pt-2">
              <button
                type="button"
                disabled={isBatchDeleting}
                onClick={() => setBatchDeleteModalOpen(false)}
                className="min-h-[38px] px-4 rounded-xl text-sm text-text-secondary hover:bg-glass-hover disabled:opacity-50"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={executeBatchDelete}
                disabled={isBatchDeleting}
                className="min-h-[38px] px-4 rounded-xl text-sm font-medium bg-danger hover:bg-danger/80 text-white disabled:opacity-50 transition-colors flex items-center gap-2"
              >
                {isBatchDeleting ? (
                  <>
                    <Loader2 className="w-4 h-4 animate-spin" />
                    <span>Deleting...</span>
                  </>
                ) : (
                  <span>Delete ({selectedPaths.size})</span>
                )}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Rename File / Folder Modal */}
      <RenameFileModal
        open={!!renameModalTarget}
        onClose={() => setRenameModalTarget(null)}
        target={renameModalTarget}
      />

      {/* Google Drive Auth Modal */}
      <DriveAuthModal
        open={driveAuthModalOpen}
        onClose={() => setDriveAuthModalOpen(false)}
      />

      {/* Single Upload to Drive Modal */}
      {uploadDrivePath && (
        <UploadToDriveModal
          open={!!uploadDrivePath}
          onClose={() => {
            setUploadDrivePath(null);
            setUploadTorrentHash(null);
          }}
          filePath={uploadDrivePath}
          torrentHash={uploadTorrentHash || undefined}
        />
      )}

      {/* Batch Upload to Drive Modal */}
      {batchUploadModalOpen && (
        <BatchUploadToDriveModal
          open={batchUploadModalOpen}
          onClose={() => {
            setBatchUploadModalOpen(false);
            setBatchUploadItems([]);
          }}
          items={batchUploadItems}
          onSuccess={() => {
            exitSelectMode();
          }}
        />
      )}

      {/* Single Upload to Rclone Modal */}
      {uploadRclonePath && (
        <UploadToRcloneModal
          open={!!uploadRclonePath}
          onClose={() => {
            setUploadRclonePath(null);
            setUploadRcloneHash(null);
          }}
          filePath={uploadRclonePath}
          torrentHash={uploadRcloneHash || undefined}
        />
      )}

      {/* Batch Upload to Rclone Modal */}
      {batchRcloneModalOpen && (
        <BatchUploadToRcloneModal
          open={batchRcloneModalOpen}
          onClose={() => {
            setBatchRcloneModalOpen(false);
            setBatchUploadItems([]);
          }}
          items={batchUploadItems}
          onSuccess={() => {
            exitSelectMode();
          }}
        />
      )}
        </>
      )}

      {/* Rclone Remote File Action Sheet */}
      {rcloneActionItem && (
        <div className="fixed inset-0 z-50 flex items-end md:items-center justify-center p-0 md:p-4">
          <div
            className="fixed inset-0 bg-black/60 backdrop-blur-sm"
            onClick={() => setRcloneActionItem(null)}
          />
          <div
            className="relative w-full md:max-w-md bg-surface-overlay border border-glass-border rounded-t-3xl md:rounded-2xl p-4 space-y-2 z-10 shadow-2xl"
            style={{
              paddingBottom: "calc(env(safe-area-inset-bottom, 0px) + 16px)",
            }}
          >
            <div className="flex items-center justify-between gap-3 pb-3 border-b border-glass-border">
              <div className="min-w-0">
                <p className="text-sm font-semibold text-text-primary truncate">
                  {rcloneActionItem.name}
                </p>
                <p className="text-xs text-text-muted font-mono truncate">
                  {activeRemote}:{rcloneActionItem.path}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setRcloneActionItem(null)}
                className="min-w-[44px] min-h-[44px] flex items-center justify-center rounded-xl text-text-secondary hover:bg-glass-hover"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <button
              type="button"
              onClick={() => {
                const target = rcloneActionItem;
                setRcloneActionItem(null);
                handleDownloadRcloneFile(target);
              }}
              className="flex items-center gap-3 w-full px-4 min-h-[48px] rounded-xl text-sm font-medium text-sky-400 bg-sky-500/10 hover:bg-sky-500/20 transition-colors"
            >
              <Download className="w-5 h-5" />
              Download File
            </button>

            <button
              type="button"
              onClick={() => {
                copyPath(`${activeRemote}:${rcloneActionItem.path}`);
                setRcloneActionItem(null);
              }}
              className="flex items-center gap-3 w-full px-4 min-h-[48px] rounded-xl text-sm font-medium text-text-primary hover:bg-glass-hover transition-colors"
            >
              <Copy className="w-5 h-5 text-text-secondary" />
              Copy Remote Path
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
