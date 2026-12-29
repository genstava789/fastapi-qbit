import { useState, useMemo, useEffect, useRef } from "react";
import { useSearchParams, useParams, useNavigate, useLocation } from "react-router-dom";
import {
  useDriveAuthStatus,
  useDriveFiles,
  useDriveBreadcrumb,
  useCreateDriveFolder,
  useDeleteDriveFile,
  useRenameDriveFile,
  useBatchDeleteDriveFiles,
} from "@/hooks/useDrive";
import {
  directExchangeAuthCode,
  downloadDriveFile,
  directGetFileMeta,
  syncSessionToEdgeWorker,
} from "@/api/gdriveDirect";
import { isGDriveAuthError } from "@/lib/gdriveToken";
import { useQueryClient } from "@tanstack/react-query";
import { useHealth } from "@/hooks/useTorrents";
import { formatBytes, formatCompactDate, cn } from "@/lib/utils";
import {
  getDefaultDriveSortDir,
  sortDriveItems,
  type DriveSortDir as SortDir,
  type DriveSortField as SortField,
} from "@/lib/driveSort";
import { UI_STRINGS } from "@/lib/strings";
import { ListSkeleton, Skeleton } from "@/components/ui";
import {
  DriveAuthModal,
  UploadToDriveModal,
  CopyToLocalServerModal,
  ActiveDriveDownloads,
} from "@/components/drive";
import {
  HardDrive,
  HardDriveDownload,
  FolderOpen,
  FolderPlus,
  File,
  Download,
  ExternalLink,
  Settings,
  ChevronRight,
  Home,
  Loader2,
  Search,
  X,
  UploadCloud,
  FileText,
  Film,
  Music,
  Image as ImageIcon,
  Archive,
  MoreVertical,
  Trash2,
  Edit2,
  Check,
  CheckSquare,
  ArrowLeft,
  AlertTriangle,
  ArrowUpDown,
  LayoutList,
  LayoutGrid,
  RefreshCw,
} from "lucide-react";
import toast from "react-hot-toast";
import type { DriveFileItem } from "@/types";

const S = UI_STRINGS.drive;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function getFileIcon(mimeType: string, compact = false) {
  const size = compact ? "w-4 h-4" : "w-5 h-5";
  if (mimeType.startsWith("video/"))
    return <Film className={cn(size, "text-purple-400 flex-shrink-0")} />;
  if (mimeType.startsWith("audio/"))
    return <Music className={cn(size, "text-emerald-400 flex-shrink-0")} />;
  if (mimeType.startsWith("image/"))
    return <ImageIcon className={cn(size, "text-pink-400 flex-shrink-0")} />;
  if (
    mimeType.includes("zip") ||
    mimeType.includes("tar") ||
    mimeType.includes("compressed") ||
    mimeType.includes("rar")
  ) {
    return <Archive className={cn(size, "text-amber-400 flex-shrink-0")} />;
  }
  if (
    mimeType.includes("pdf") ||
    mimeType.includes("document") ||
    mimeType.includes("text")
  ) {
    return <FileText className={cn(size, "text-blue-400 flex-shrink-0")} />;
  }
  return <File className={cn(size, "text-accent flex-shrink-0")} />;
}

type ViewMode = "list" | "grid";

// ---------------------------------------------------------------------------
// Main DrivePage Component
// ---------------------------------------------------------------------------

export function DrivePage() {
  const qc = useQueryClient();
  const { data: health, isError: healthError } = useHealth();
  const isBackendOnline = Boolean(health && !healthError);
  const [searchParams, setSearchParams] = useSearchParams();
  const navigate = useNavigate();
  const location = useLocation();

  // Single Source of Truth: derive folderId directly from URL params/query (?folder=...)
  const { folderId: routeFolderId } = useParams<{ folderId?: string }>();
  const folderId = (routeFolderId || searchParams.get("folder") || "root").trim() || "root";
  const highlightId = searchParams.get("highlight") || "";
  const urlSearchQuery = searchParams.get("q") || "";
  const isRootFolder = folderId === "root";
  const locationFolderName = (location.state as { folderName?: string } | null)?.folderName;

  const [authModalOpen, setAuthModalOpen] = useState(false);
  const [searchState, setSearchState] = useState<{ folderId: string; query: string }>({
    folderId,
    query: urlSearchQuery,
  });
  const searchQuery = searchState.folderId === folderId ? searchState.query : "";
  const setSearchQuery = (query: string) => setSearchState({ folderId, query });

  const [showNewFolderModal, setShowNewFolderModal] = useState(false);
  const [newFolderName, setNewFolderName] = useState("");
  const [uploadModalOpen, setUploadModalOpen] = useState(false);
  const [manualLocalPath, setManualLocalPath] = useState("");

  // Action Sheet & Dialogs state
  const [actionSheetItem, setActionSheetItem] = useState<DriveFileItem | null>(null);
  const [copyToServerItems, setCopyToServerItems] = useState<DriveFileItem[]>([]);
  const [itemToRename, setItemToRename] = useState<DriveFileItem | null>(null);
  const [renameValue, setRenameValue] = useState("");
  const [itemToDelete, setItemToDelete] = useState<DriveFileItem | null>(null);
  const [batchDeleteConfirmOpen, setBatchDeleteConfirmOpen] = useState(false);

  // Multi-select state scoped to active URL folderId (resets automatically on navigation)
  const [selectionState, setSelectionState] = useState<{
    folderId: string;
    active: boolean;
    ids: Set<string>;
  }>({ folderId, active: false, ids: new Set() });
  const isSelectMode = selectionState.folderId === folderId && selectionState.active;
  const selectedIds = useMemo(
    () => (selectionState.folderId === folderId ? selectionState.ids : new Set<string>()),
    [selectionState, folderId]
  );
  const setIsSelectMode = (active: boolean) =>
    setSelectionState((prev) => ({
      folderId,
      active,
      ids: prev.folderId === folderId ? prev.ids : new Set(),
    }));
  const setSelectedIds = (updater: Set<string> | ((prev: Set<string>) => Set<string>)) =>
    setSelectionState((prev) => {
      const currentIds = prev.folderId === folderId ? prev.ids : new Set<string>();
      const nextIds = typeof updater === "function" ? updater(currentIds) : updater;
      return {
        folderId,
        active: prev.folderId === folderId ? prev.active : false,
        ids: nextIds,
      };
    });

  // Sort & View state
  const [sortField, setSortField] = useState<SortField>("name");
  const [sortDir, setSortDir] = useState<SortDir>("asc");
  const [viewMode, setViewMode] = useState<ViewMode>("list");
  const [showSortMenu, setShowSortMenu] = useState(false);

  // Breadcrumb horizontal scroll ref
  const breadcrumbScrollRef = useRef<HTMLDivElement>(null);
  // Prevent duplicate single-use OAuth code exchange (e.g. React StrictMode double-invoke)
  const exchangedCodeRef = useRef<string | null>(null);

  const { data: authStatus, isLoading: authLoading } = useDriveAuthStatus();
  const isAuthenticated = !!authStatus?.authenticated;

  // Keep same-origin Cloudflare Edge Worker session hydrated so long-paused large downloads
  // can automatically refresh expired tokens & resume seamlessly without backend timeout.
  useEffect(() => {
    if (!isAuthenticated) return;
    void syncSessionToEdgeWorker();
  }, [isAuthenticated]);

  // Deep-link ?file=<fileId> from Torrent "Open File" -> open folder or highlight file directly in /drive
  useEffect(() => {
    const fileParam = searchParams.get("file");
    if (!fileParam || !isAuthenticated) return;
    let cancelled = false;
    directGetFileMeta(fileParam)
      .then((meta) => {
        if (cancelled) return;
        if (meta.mimeType === "application/vnd.google-apps.folder") {
          navigate(`/drive?folder=${encodeURIComponent(meta.id)}`, {
            replace: true,
            state: { folderName: meta.name },
          });
        } else {
          const parentId = meta.parents?.[0];
          const params = new URLSearchParams();
          if (parentId && parentId !== "root") {
            params.set("folder", parentId);
          }
          params.set("highlight", meta.id);
          navigate(`/drive?${params.toString()}`, { replace: true });
        }
      })
      .catch(() => {
        if (!cancelled) {
          toast.error("File tidak ditemukan di Google Drive");
        }
      });
    return () => {
      cancelled = true;
    };
  }, [searchParams, isAuthenticated, navigate]);

  // Auto-exchange OAuth code if redirected with ?code=...
  useEffect(() => {
    const code = searchParams.get("code");
    if (code && exchangedCodeRef.current !== code) {
      exchangedCodeRef.current = code;
      const redirectUri = `${window.location.origin}/drive`;
      toast.loading(S.oauthConnecting, { id: "gdrive-oauth" });
      directExchangeAuthCode(code, redirectUri)
        .then((res) => {
          if (res.success) {
            toast.success(S.oauthConnected, { id: "gdrive-oauth" });
            qc.invalidateQueries({ queryKey: ["drive-auth-status"] });
            qc.invalidateQueries({ queryKey: ["drive-files"] });
            qc.invalidateQueries({ queryKey: ["drive-storage"] });
          } else {
            toast.error(res.message || S.oauthFailed, { id: "gdrive-oauth" });
          }
        })
        .catch((err) => {
          toast.error(err instanceof Error ? err.message : S.authFailed, { id: "gdrive-oauth" });
        })
        .finally(() => {
          navigate("/drive", { replace: true });
        });
    }
  }, [searchParams, qc, navigate]);

  const {
    data: filesData,
    isLoading: filesLoading,
    isFetching: filesFetching,
    isError: filesError,
    error: filesErrorObj,
    refetch: refetchFiles,
  } = useDriveFiles(folderId, isAuthenticated);

  const { data: breadcrumbData, isFetching: breadcrumbFetching } = useDriveBreadcrumb(
    isAuthenticated && !isRootFolder ? folderId : undefined
  );

  const createFolder = useCreateDriveFolder();
  const deleteMutation = useDeleteDriveFile();
  const renameMutation = useRenameDriveFile();
  const batchDeleteMutation = useBatchDeleteDriveFiles();

  const normalizedBreadcrumbs = useMemo(() => {
    if (isRootFolder) return [];
    const source = filesData?.breadcrumbs ?? breadcrumbData ?? [];
    return source.filter(
      (c, idx) => !(idx === 0 && (c.id === "root" || c.name === "My Drive"))
    );
  }, [isRootFolder, filesData, breadcrumbData]);

  const currentFolderName = useMemo(() => {
    if (isRootFolder) return S.myDrive;
    if (normalizedBreadcrumbs.length > 0) {
      return normalizedBreadcrumbs[normalizedBreadcrumbs.length - 1].name;
    }
    if (filesData?.currentFolderName && filesData.currentFolderName !== "My Drive") {
      return filesData.currentFolderName;
    }
    return locationFolderName;
  }, [isRootFolder, normalizedBreadcrumbs, filesData, locationFolderName]);

  // Auto scroll breadcrumb to the right end when breadcrumb updates
  useEffect(() => {
    if (breadcrumbScrollRef.current) {
      breadcrumbScrollRef.current.scrollTo({
        left: breadcrumbScrollRef.current.scrollWidth,
        behavior: "smooth",
      });
    }
  }, [normalizedBreadcrumbs, folderId]);

  const navigateToFolder = (nextFolderId?: string, nextFolderName?: string) => {
    if (!nextFolderId || nextFolderId === "root") {
      if (routeFolderId) {
        navigate("/drive");
      } else {
        setSearchParams({});
      }
      return;
    }

    const navState = nextFolderName ? { folderName: nextFolderName } : undefined;
    if (routeFolderId) {
      navigate(`/drive?folder=${encodeURIComponent(nextFolderId)}`, { state: navState });
    } else {
      setSearchParams({ folder: nextFolderId }, { state: navState });
    }
  };

  const handleCreateFolder = () => {
    if (!newFolderName.trim()) return;
    createFolder.mutate(
      { name: newFolderName.trim(), parentId: isRootFolder ? undefined : folderId },
      {
        onSuccess: () => {
          setNewFolderName("");
          setShowNewFolderModal(false);
        },
      }
    );
  };

  const handleDownload = async (file: DriveFileItem) => {
    try {
      toast.loading(`Mempersiapkan download ${file.name}...`, { id: `dl-${file.id}` });
      const mode = await downloadDriveFile(file, (p) => {
        if (p.speed) {
          toast.loading(`Downloading ${file.name} (${p.percent}% - ${p.speed})...`, {
            id: `dl-${file.id}`,
          });
        }
      });
      toast.success(
        mode === "edge" ? `Memulai download: ${file.name}` : `Download ready: ${file.name}`,
        { id: `dl-${file.id}` }
      );
    } catch (err: any) {
      if (file.webContentLink) {
        window.open(file.webContentLink, "_blank", "noopener,noreferrer");
        toast.dismiss(`dl-${file.id}`);
      } else {
        toast.error(err?.message || `Gagal mendownload ${file.name}`, {
          id: `dl-${file.id}`,
        });
      }
    }
  };

  const handleOpenUploadToServerModal = () => {
    if (!isBackendOnline) {
      toast.error(
        "Backend VPS sedang offline. Fitur upload dari VPS memerlukan backend, tetapi browse & download Drive tetap berjalan normal."
      );
      return;
    }
    setUploadModalOpen(true);
  };

  const handleOpenCopyToServer = (items: DriveFileItem[]) => {
    if (!isBackendOnline) {
      toast.error(
        "Backend VPS sedang offline. Gunakan Download File untuk mengunduh langsung ke perangkat Anda."
      );
      return;
    }
    setCopyToServerItems(items);
  };

  const handlePreview = (file: DriveFileItem) => {
    navigate(`/file/${file.id}/${encodeURIComponent(file.name)}`, {
      state: {
        fromFolderId: isRootFolder ? undefined : folderId,
        fromFolderName: isRootFolder ? undefined : currentFolderName,
      },
    });
  };

  const handleStartRename = (file: DriveFileItem) => {
    setItemToRename(file);
    setRenameValue(file.name);
    setActionSheetItem(null);
  };

  const handleConfirmRename = () => {
    if (!itemToRename || !renameValue.trim()) return;
    renameMutation.mutate(
      { fileId: itemToRename.id, newName: renameValue.trim() },
      {
        onSuccess: () => {
          setItemToRename(null);
          setRenameValue("");
        },
      }
    );
  };

  const handleStartDelete = (file: DriveFileItem) => {
    setItemToDelete(file);
    setActionSheetItem(null);
  };

  const handleConfirmDelete = () => {
    if (!itemToDelete) return;
    deleteMutation.mutate(itemToDelete.id, {
      onSuccess: () => {
        setItemToDelete(null);
        setSelectedIds((prev) => {
          const next = new Set(prev);
          next.delete(itemToDelete.id);
          return next;
        });
      },
    });
  };

  const handleConfirmBatchDelete = () => {
    const ids = Array.from(selectedIds);
    if (ids.length === 0) return;
    batchDeleteMutation.mutate(ids, {
      onSuccess: () => {
        setSelectedIds(new Set());
        setBatchDeleteConfirmOpen(false);
        setIsSelectMode(false);
      },
    });
  };

  const toggleSelect = (id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const exitSelectMode = () => {
    setIsSelectMode(false);
    setSelectedIds(new Set());
  };

  const setSorting = (field: SortField) => {
    if (sortField === field) {
      setSortDir((d) => (d === "asc" ? "desc" : "asc"));
    } else {
      setSortField(field);
      setSortDir(getDefaultDriveSortDir(field));
    }
    setShowSortMenu(false);
  };

  // Filter & sort files & folders
  const filteredItems = useMemo(() => {
    if (!filesData?.files) return { folders: [], files: [], all: [] };
    const q = searchQuery.toLowerCase().trim();
    const all = q
      ? filesData.files.filter((f) => f.name.toLowerCase().includes(q))
      : filesData.files;

    const folders = sortDriveItems(
      all.filter((f) => f.mimeType === "application/vnd.google-apps.folder"),
      sortField,
      sortDir
    );
    const files = sortDriveItems(
      all.filter((f) => f.mimeType !== "application/vnd.google-apps.folder"),
      sortField,
      sortDir
    );

    return { folders, files, all: [...folders, ...files] };
  }, [filesData, searchQuery, sortField, sortDir]);

  const allVisibleSelected =
    filteredItems.all.length > 0 &&
    filteredItems.all.every((item) => selectedIds.has(item.id));

  const toggleSelectAll = () => {
    if (allVisibleSelected) {
      setSelectedIds(new Set());
    } else {
      setSelectedIds(new Set(filteredItems.all.map((item) => item.id)));
    }
  };

  // Up to parent folder logic
  const parentFolderTarget = useMemo(() => {
    if (isRootFolder) return undefined;
    if (filesData?.parentId) {
      return filesData.parentId === "root" ? undefined : filesData.parentId;
    }
    if (normalizedBreadcrumbs.length >= 2) {
      return normalizedBreadcrumbs[normalizedBreadcrumbs.length - 2].id;
    }
    return undefined;
  }, [isRootFolder, filesData, normalizedBreadcrumbs]);

  const handleGoUp = () => {
    navigateToFolder(parentFolderTarget);
  };

  if (authLoading) {
    return (
      <div className="space-y-4">
        <Skeleton className="h-8 w-40" />
        <Skeleton className="h-10 w-full rounded-xl" />
        <ListSkeleton rows={6} />
      </div>
    );
  }

  // Not authenticated state
  if (!isAuthenticated) {
    return (
      <div className="space-y-6 max-w-2xl mx-auto py-12 px-4">
        <div className="glass rounded-3xl p-8 sm:p-12 text-center space-y-6 border border-glass-border shadow-2xl">
          <div className="w-20 h-20 rounded-3xl bg-accent/15 flex items-center justify-center mx-auto text-accent">
            <HardDrive className="w-10 h-10" />
          </div>
          <div className="space-y-2">
            <h1 className="text-2xl font-bold text-text-primary">
              {S.connectTitle}
            </h1>
            <p className="text-text-secondary text-sm max-w-md mx-auto leading-relaxed">
              {S.connectSubtitle}
            </p>
          </div>
          <button
            type="button"
            onClick={() => setAuthModalOpen(true)}
            className="inline-flex items-center justify-center gap-2 px-6 min-h-[44px] rounded-xl bg-accent hover:bg-accent-hover text-white font-medium text-sm shadow-lg shadow-accent/25 transition-all"
          >
            <HardDrive className="w-5 h-5" />
            {S.connectButton}
          </button>
        </div>
        <DriveAuthModal open={authModalOpen} onClose={() => setAuthModalOpen(false)} />
      </div>
    );
  }

  // -------------------------------------------------------------------------
  // Authenticated View
  // -------------------------------------------------------------------------

  return (
    <div className="space-y-3">
      {/* ── Active Background Downloads to Local Server (only when backend online) ── */}
      {isBackendOnline && <ActiveDriveDownloads />}

      {/* ── Tier 1: Page Header Row (No 'Connected' badge, distinct FolderPlus icon) ── */}
      <div className="flex items-center justify-between gap-3">
        <div className="flex items-center gap-2.5 min-w-0">
          <div className="w-8 h-8 rounded-lg bg-accent/15 flex items-center justify-center text-accent flex-shrink-0">
            <HardDrive className="w-4 h-4" />
          </div>
          <h1 className="text-lg sm:text-xl font-bold text-text-primary truncate">
            {S.title}
          </h1>
          {!isBackendOnline && (
            <span
              className="hidden sm:inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-medium bg-emerald-500/10 text-emerald-400 border border-emerald-500/25 flex-shrink-0"
              title="Backend VPS sedang offline — browsing dan download Google Drive berjalan mandiri secara langsung"
            >
              Standalone
            </span>
          )}
        </div>

        {/* Action Buttons: distinct FolderPlus and Upload buttons */}
        <div className="flex items-center gap-1.5 sm:gap-2 flex-shrink-0">
          {/* Create Folder button with FolderPlus icon */}
          <button
            type="button"
            onClick={() => setShowNewFolderModal(true)}
            className="min-h-[36px] px-2.5 sm:px-3 flex items-center justify-center gap-1.5 rounded-xl bg-surface-elevated border border-glass-border hover:bg-glass-hover text-text-primary text-xs sm:text-sm font-medium transition-colors"
            title={S.newFolderTitle}
            aria-label={S.newFolderTitle}
          >
            <FolderPlus className="w-4 h-4 text-amber-400 flex-shrink-0" />
            <span className="hidden sm:inline">{S.newFolder}</span>
          </button>

          {/* Upload server file */}
          <button
            type="button"
            onClick={handleOpenUploadToServerModal}
            className={cn(
              "min-h-[36px] px-2.5 sm:px-3 flex items-center justify-center gap-1.5 rounded-xl bg-accent hover:bg-accent-hover text-white text-xs sm:text-sm font-medium transition-colors shadow-sm shadow-accent/20",
              !isBackendOnline && "opacity-60"
            )}
            title={
              isBackendOnline
                ? S.uploadTitle
                : "Upload dari VPS tidak tersedia saat backend offline"
            }
          >
            <UploadCloud className="w-4 h-4 flex-shrink-0" />
            <span className="hidden sm:inline">{S.upload}</span>
          </button>

          {/* Refresh button */}
          <button
            type="button"
            onClick={() => refetchFiles()}
            disabled={filesFetching}
            className="min-w-[36px] min-h-[36px] flex items-center justify-center rounded-xl bg-surface-elevated border border-glass-border text-text-muted hover:text-text-primary hover:bg-glass-hover transition-colors disabled:opacity-50"
            title={S.refreshTitle}
            aria-label={S.refreshAria}
          >
            <RefreshCw className={cn("w-3.5 h-3.5", filesFetching && "animate-spin")} />
          </button>

          {/* Settings button */}
          <button
            type="button"
            onClick={() => navigate("/drive-setting")}
            className="min-w-[36px] min-h-[36px] flex items-center justify-center rounded-xl bg-surface-elevated border border-glass-border text-text-muted hover:text-text-primary hover:bg-glass-hover transition-colors"
            title={S.settingsTitle}
            aria-label={S.settingsAria}
          >
            <Settings className="w-4 h-4" />
          </button>
        </div>
      </div>

      {/* ── Tier 2: Sticky Path Navigation (Dedicated Full-Width Row, Swipeable) ── */}
      <div className="sticky top-14 z-20 bg-surface/95 backdrop-blur-xl border-y border-glass-border py-2 space-y-2 -mx-4 px-4 sm:-mx-6 sm:px-6">
        {/* Full-width horizontally scrollable breadcrumb */}
        <div className="flex items-center gap-1.5 min-w-0">
          {/* Back/Up button ONLY when inside a sub-folder (hidden at My Drive root) */}
          {!isRootFolder && (
            <button
              type="button"
              onClick={handleGoUp}
              className="flex items-center gap-1 min-h-[30px] px-2 rounded-lg bg-surface-elevated border border-glass-border text-text-secondary hover:text-text-primary hover:bg-glass-hover transition-colors flex-shrink-0 text-xs font-medium"
              title={S.upTitle}
              aria-label={S.upTitle}
            >
              <ArrowLeft className="w-3.5 h-3.5" />
              <span className="hidden xs:inline">{S.upLabel}</span>
            </button>
          )}

          {/* Horizontally scrollable breadcrumb strip */}
          <div
            ref={breadcrumbScrollRef}
            className="flex items-center gap-1 overflow-x-auto no-scrollbar scroll-smooth py-0.5 text-xs flex-1 min-w-0"
          >
            <button
              type="button"
              onClick={() => navigateToFolder(undefined)}
              className={cn(
                "flex items-center gap-1.5 min-h-[30px] px-2.5 rounded-lg font-medium transition-colors flex-shrink-0",
                isRootFolder
                  ? "bg-accent/15 text-accent border border-accent/25"
                  : "text-text-secondary hover:text-text-primary hover:bg-glass-hover"
              )}
            >
              <Home className="w-3.5 h-3.5 flex-shrink-0" />
              <span>{S.myDrive}</span>
            </button>

            {!isRootFolder && normalizedBreadcrumbs.length > 0 ? (
              normalizedBreadcrumbs.map((crumb) => {
                const isCurrent = folderId === crumb.id;
                return (
                  <div key={crumb.id} className="flex items-center gap-1 flex-shrink-0">
                    <ChevronRight className="w-3.5 h-3.5 text-text-muted flex-shrink-0 opacity-60" />
                    <button
                      type="button"
                      onClick={() => navigateToFolder(crumb.id, crumb.name)}
                      className={cn(
                        "min-h-[30px] px-2.5 rounded-lg font-medium transition-colors whitespace-nowrap flex-shrink-0 max-w-[220px] sm:max-w-[320px] truncate",
                        isCurrent
                          ? "bg-accent/15 text-accent border border-accent/25"
                          : "text-text-secondary hover:text-text-primary hover:bg-glass-hover"
                      )}
                      title={crumb.name}
                    >
                      {crumb.name}
                    </button>
                  </div>
                );
              })
            ) : !isRootFolder ? (
              <div className="flex items-center gap-1 flex-shrink-0">
                <ChevronRight className="w-3.5 h-3.5 text-text-muted flex-shrink-0 opacity-60" />
                {currentFolderName ? (
                  <span className="min-h-[30px] px-2.5 rounded-lg font-medium bg-accent/15 text-accent border border-accent/25 flex items-center whitespace-nowrap max-w-[220px] sm:max-w-[320px] truncate">
                    {currentFolderName}
                  </span>
                ) : breadcrumbFetching || filesFetching ? (
                  <span className="h-[30px] w-24 rounded-lg bg-surface-elevated animate-pulse inline-block" />
                ) : null}
              </div>
            ) : null}
          </div>
        </div>

        {/* ── Tier 3: Search Bar & Mode Controls ── */}
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 pt-0.5">
          {/* Drive file search bar */}
          <div className="relative flex-1 min-w-0">
            <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-text-muted pointer-events-none" />
            <input
              type="text"
              placeholder={S.searchPlaceholder}
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              className="w-full h-9 pl-9 pr-8 rounded-xl text-xs sm:text-sm bg-surface-elevated border border-glass-border text-text-primary placeholder:text-text-muted focus:outline-none focus:ring-2 focus:ring-accent/40 transition-all"
            />
            {searchQuery && (
              <button
                type="button"
                onClick={() => setSearchQuery("")}
                className="absolute right-2 top-1/2 -translate-y-1/2 p-1 text-text-muted hover:text-text-primary rounded-lg transition-colors"
                aria-label={S.clearSearchAria}
              >
                <X className="w-3.5 h-3.5" />
              </button>
            )}
          </div>

          {/* Action Row: When Select Mode Active vs Normal Mode */}
          {isSelectMode ? (
            /* Active Select Mode Bar */
            <div className="flex items-center justify-between gap-2 px-3 py-1.5 rounded-xl bg-accent/10 border border-accent/25 text-xs w-full animate-fadeIn">
              <label className="flex items-center gap-1.5 cursor-pointer select-none text-[11px] sm:text-xs font-medium text-text-primary">
                <input
                  type="checkbox"
                  checked={allVisibleSelected}
                  onChange={toggleSelectAll}
                  className="w-3.5 h-3.5 rounded accent-accent cursor-pointer"
                />
                <span>
                  {selectedIds.size > 0
                    ? `${selectedIds.size} ${S.selectedSuffix}`
                    : `${S.allPrefix} (${filteredItems.all.length})`}
                </span>
              </label>

              <div className="flex items-center gap-1.5 ml-auto">
                {selectedIds.size > 0 && (
                  <>
                    <button
                      type="button"
                      onClick={() => {
                        const selectedItems = filteredItems.all.filter((item) =>
                          selectedIds.has(item.id)
                        );
                        handleOpenCopyToServer(selectedItems);
                      }}
                      className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-sky-500 hover:bg-sky-600 text-white text-[11px] font-medium shadow-sm transition-colors"
                      title="Copy selected items to local VPS server"
                    >
                      <HardDriveDownload className="w-3 h-3" />
                      <span>Copy to Server ({selectedIds.size})</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => setBatchDeleteConfirmOpen(true)}
                      className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-danger text-white text-[11px] font-medium shadow-sm hover:bg-danger/90 transition-colors"
                    >
                      <Trash2 className="w-3 h-3" />
                      <span>{S.deleteSelected} ({selectedIds.size})</span>
                    </button>
                  </>
                )}
                <button
                  type="button"
                  onClick={exitSelectMode}
                  className="px-2.5 py-1 rounded-lg bg-surface-elevated border border-glass-border hover:bg-glass-hover text-[11px] font-medium text-text-primary transition-colors"
                >
                  {S.done}
                </button>
              </div>
            </div>
          ) : (
            /* Normal Mode Toolbar Controls */
            <div className="flex items-center justify-between gap-2 text-xs text-text-muted w-full">
              {/* Left: Button to enter Select Mode and item count */}
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => setIsSelectMode(true)}
                  className="flex items-center gap-1.5 h-8 px-2.5 rounded-lg bg-surface-elevated border border-glass-border hover:bg-glass-hover transition-colors text-text-secondary hover:text-text-primary text-[11px] sm:text-xs font-medium"
                  title={S.selectTitle}
                >
                  <CheckSquare className="w-3.5 h-3.5 text-accent" />
                  <span>{S.select}</span>
                </button>
                <span className="text-[11px] text-text-muted">
                  {filteredItems.all.length} {S.itemsSuffix}
                </span>
              </div>

              {/* Right: Sort and View mode */}
              <div className="flex items-center gap-1.5 flex-shrink-0">
                {/* Sort Dropdown */}
                <div className="relative">
                  <button
                    type="button"
                    onClick={() => setShowSortMenu(!showSortMenu)}
                    className="flex items-center gap-1 h-8 px-2.5 rounded-lg bg-surface-elevated border border-glass-border hover:bg-glass-hover transition-colors text-text-secondary hover:text-text-primary text-[11px] sm:text-xs font-medium"
                    title={S.sortTitle}
                  >
                    <ArrowUpDown className="w-3 h-3 text-text-muted" />
                    <span>{S.sortFields[sortField]}</span>
                    <span className="text-[10px] text-accent font-bold">
                      {sortDir === "asc" ? "↑" : "↓"}
                    </span>
                  </button>

                  {showSortMenu && (
                    <>
                      <div className="fixed inset-0 z-40" onClick={() => setShowSortMenu(false)} />
                      <div className="absolute right-0 top-9 z-50 min-w-[150px] bg-surface-overlay border border-glass-border rounded-xl shadow-2xl py-1 text-xs">
                        {(
                          [
                            ["name", S.sortFields.name],
                            ["size", S.sortFields.size],
                            ["date", S.sortFields.date],
                          ] as [SortField, string][]
                        ).map(([f, label]) => (
                          <button
                            key={f}
                            type="button"
                            onClick={() => setSorting(f)}
                            className={cn(
                              "w-full px-3 py-2 text-left hover:bg-glass-hover transition-colors flex items-center justify-between",
                              sortField === f ? "text-accent font-semibold bg-accent/5" : "text-text-secondary"
                            )}
                          >
                            <span>{label}</span>
                            {sortField === f && (
                              <span className="text-[10px] text-accent font-bold">
                                {S.sortDirectionLabels[f][sortDir]}
                              </span>
                            )}
                          </button>
                        ))}
                      </div>
                    </>
                  )}
                </div>

                {/* View Mode Toggle: List vs Grid */}
                <div className="flex items-center rounded-lg border border-glass-border bg-surface-elevated p-0.5">
                  <button
                    type="button"
                    onClick={() => setViewMode("list")}
                    className={cn(
                      "p-1.5 rounded-md transition-colors",
                      viewMode === "list"
                        ? "bg-accent/15 text-accent shadow-sm"
                        : "text-text-muted hover:text-text-primary"
                    )}
                    title={S.listViewTitle}
                    aria-label={S.listViewAria}
                  >
                    <LayoutList className="w-3.5 h-3.5" />
                  </button>
                  <button
                    type="button"
                    onClick={() => setViewMode("grid")}
                    className={cn(
                      "p-1.5 rounded-md transition-colors",
                      viewMode === "grid"
                        ? "bg-accent/15 text-accent shadow-sm"
                        : "text-text-muted hover:text-text-primary"
                    )}
                    title={S.gridViewTitle}
                    aria-label={S.gridViewAria}
                  >
                    <LayoutGrid className="w-3.5 h-3.5" />
                  </button>
                </div>
              </div>
            </div>
          )}
        </div>
      </div>

      {/* ── Tier 4: Files & Folders Content List / Grid ── */}
      {filesLoading || filesFetching ? (
        <ListSkeleton rows={viewMode === "grid" ? 8 : 6} />
      ) : filesError ? (
        /* Error State */
        (() => {
          const isAuthFailure = isGDriveAuthError(filesErrorObj);
          const errorMessage = isAuthFailure
            ? S.authErrorDescription
            : (filesErrorObj as any)?.response?.data?.detail ||
              (filesErrorObj as any)?.message ||
              S.loadErrorFallback;

          return (
            <div className="glass rounded-2xl border border-danger/30 bg-danger/5 p-6 sm:p-8 text-center space-y-3">
              <div className="w-11 h-11 rounded-2xl bg-danger/15 flex items-center justify-center mx-auto text-danger">
                <AlertTriangle className="w-5 h-5" />
              </div>
              <div className="space-y-1">
                <h3 className="text-sm sm:text-base font-semibold text-text-primary">
                  {isAuthFailure ? S.authErrorTitle : S.loadErrorTitle}
                </h3>
                <p className="text-xs text-text-secondary max-w-sm mx-auto">
                  {errorMessage}
                </p>
              </div>
              <div className="flex items-center justify-center flex-wrap gap-2 pt-1">
                {isAuthFailure && (
                  <button
                    type="button"
                    onClick={() => setAuthModalOpen(true)}
                    className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-xl bg-accent text-white text-xs font-medium hover:bg-accent-hover transition-colors shadow-sm"
                  >
                    <HardDrive className="w-3.5 h-3.5" />
                    <span>{S.reconnectButton}</span>
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => refetchFiles()}
                  className={cn(
                    "inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-xs font-medium transition-colors",
                    isAuthFailure
                      ? "bg-surface-elevated border border-glass-border text-text-secondary hover:text-text-primary"
                      : "bg-accent text-white hover:bg-accent-hover"
                  )}
                >
                  <RefreshCw className="w-3.5 h-3.5" />
                  <span>{S.retry}</span>
                </button>
                <button
                  type="button"
                  onClick={() => navigate("/drive-setting")}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-surface-elevated border border-glass-border text-text-secondary hover:text-text-primary text-xs font-medium transition-colors"
                >
                  <Settings className="w-3.5 h-3.5" />
                  <span>{S.driveSettings}</span>
                </button>
              </div>
            </div>
          );
        })()
      ) : (
        <div>
          {filteredItems.folders.length === 0 && filteredItems.files.length === 0 ? (
            <div className="glass rounded-2xl border border-glass-border py-14 text-center space-y-3">
              <FolderOpen className="w-10 h-10 mx-auto text-text-muted opacity-30" />
              <p className="text-text-secondary text-sm">
                {searchQuery ? S.emptySearch : S.emptyFolder}
              </p>
              {!searchQuery && (
                <button
                  type="button"
                  onClick={() => setShowNewFolderModal(true)}
                  className="inline-flex items-center gap-1.5 text-xs text-accent hover:underline font-medium"
                >
                  <FolderPlus className="w-4 h-4" />
                  {S.createNewFolderLink}
                </button>
              )}
            </div>
          ) : viewMode === "list" ? (
            /* ── LIST VIEW ── */
            <div className="glass rounded-2xl border border-glass-border overflow-hidden divide-y divide-glass-border/40">
              {/* Folders */}
              {filteredItems.folders.map((folder) => {
                const isSelected = selectedIds.has(folder.id);
                return (
                  <div
                    key={folder.id}
                    onClick={() => {
                      if (isSelectMode) {
                        toggleSelect(folder.id);
                      } else {
                        navigateToFolder(folder.id, folder.name);
                      }
                    }}
                    className={cn(
                      "flex items-center justify-between gap-3 px-3 sm:px-4 py-2.5 min-h-[48px] transition-colors group cursor-pointer",
                      isSelected
                        ? "bg-accent/15 border-l-2 border-l-accent"
                        : "hover:bg-glass-hover/60 border-l-2 border-l-transparent"
                    )}
                  >
                    <div className="flex items-center gap-3 min-w-0 flex-1">
                      {/* Checkbox ONLY in Select Mode */}
                      {isSelectMode && (
                        <input
                          type="checkbox"
                          checked={isSelected}
                          onChange={(e) => {
                            e.stopPropagation();
                            toggleSelect(folder.id);
                          }}
                          onClick={(e) => e.stopPropagation()}
                          className="w-4 h-4 rounded accent-accent flex-shrink-0 cursor-pointer"
                        />
                      )}

                      <FolderOpen className="w-5 h-5 text-amber-400 flex-shrink-0" />

                      <div className="min-w-0 flex-1">
                        {/* Long name wraps onto 2 lines cleanly without being aggressively cut off */}
                        <p
                          className="text-xs sm:text-sm font-medium text-text-primary break-words [overflow-wrap:anywhere] line-clamp-2 leading-snug group-hover:text-accent transition-colors"
                          title={folder.name}
                        >
                          {folder.name}
                        </p>
                        <p className="text-[11px] text-text-muted leading-tight mt-0.5">
                          Folder{folder.modifiedTime ? ` · ${formatCompactDate(folder.modifiedTime)}` : ""}
                        </p>
                      </div>
                    </div>

                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        setActionSheetItem(folder);
                      }}
                      className="min-w-[34px] min-h-[34px] flex items-center justify-center rounded-lg text-text-muted hover:text-text-primary hover:bg-glass-hover transition-colors flex-shrink-0"
                      title={S.folderOptionsAria}
                      aria-label={S.folderOptionsAria}
                    >
                      <MoreVertical className="w-4 h-4" />
                    </button>
                  </div>
                );
              })}

              {/* Files */}
              {filteredItems.files.map((file) => {
                const isSelected = selectedIds.has(file.id);
                const isHighlighted = !!highlightId && highlightId === file.id;
                return (
                  <div
                    key={file.id}
                    onClick={() => {
                      if (isSelectMode) {
                        toggleSelect(file.id);
                      } else {
                        handlePreview(file);
                      }
                    }}
                    className={cn(
                      "flex items-center justify-between gap-3 px-3 sm:px-4 py-2.5 min-h-[48px] transition-colors group cursor-pointer",
                      isSelected
                        ? "bg-accent/15 border-l-2 border-l-accent"
                        : isHighlighted
                          ? "bg-emerald-500/10 border-l-2 border-l-emerald-400"
                          : "hover:bg-glass-hover/40 border-l-2 border-l-transparent"
                    )}
                  >
                    <div className="flex items-center gap-3 min-w-0 flex-1">
                      {/* Checkbox ONLY in Select Mode */}
                      {isSelectMode && (
                        <input
                          type="checkbox"
                          checked={isSelected}
                          onChange={(e) => {
                            e.stopPropagation();
                            toggleSelect(file.id);
                          }}
                          onClick={(e) => e.stopPropagation()}
                          className="w-4 h-4 rounded accent-accent flex-shrink-0 cursor-pointer"
                        />
                      )}

                      {getFileIcon(file.mimeType, false)}

                      <div className="min-w-0 flex-1">
                        {/* Long name wraps onto 2 lines cleanly without being aggressively cut off */}
                        <p
                          className="text-xs sm:text-sm font-medium text-text-primary break-words [overflow-wrap:anywhere] line-clamp-2 leading-snug group-hover:text-accent transition-colors"
                          title={file.name}
                        >
                          {file.name}
                        </p>
                        <p className="text-[11px] text-text-muted leading-tight mt-0.5">
                          {file.size !== null ? formatBytes(file.size) : "0 B"}
                          {file.modifiedTime ? ` · ${formatCompactDate(file.modifiedTime)}` : ""}
                        </p>
                      </div>
                    </div>

                    {/* Quick Desktop Actions + Mobile More Options */}
                    <div className="flex items-center gap-0.5 flex-shrink-0">
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          handleOpenCopyToServer([file]);
                        }}
                        className="hidden sm:flex min-w-[32px] min-h-[32px] items-center justify-center rounded-lg text-sky-400 hover:bg-sky-400/15 transition-colors opacity-0 group-hover:opacity-100"
                        title="Copy to Local Server (Pull to VPS)"
                      >
                        <HardDriveDownload className="w-3.5 h-3.5" />
                      </button>
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          handlePreview(file);
                        }}
                        className="hidden sm:flex min-w-[32px] min-h-[32px] items-center justify-center rounded-lg text-text-muted hover:text-text-primary hover:bg-glass-hover transition-colors opacity-0 group-hover:opacity-100"
                        title={S.openInDriveTitle}
                      >
                        <ExternalLink className="w-3.5 h-3.5" />
                      </button>
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          handleDownload(file);
                        }}
                        className="hidden sm:flex min-w-[32px] min-h-[32px] items-center justify-center rounded-lg text-accent hover:bg-accent/15 transition-colors opacity-0 group-hover:opacity-100"
                        title={S.downloadFileTitle}
                      >
                        <Download className="w-3.5 h-3.5" />
                      </button>
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          setActionSheetItem(file);
                        }}
                        className="min-w-[34px] min-h-[34px] flex items-center justify-center rounded-lg text-text-muted hover:text-text-primary hover:bg-glass-hover transition-colors flex-shrink-0"
                        title={S.moreOptionsAria}
                        aria-label={S.moreOptionsAria}
                      >
                        <MoreVertical className="w-4 h-4" />
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          ) : (
            /* ── GRID VIEW ── */
            <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 gap-2.5">
              {/* Folders */}
              {filteredItems.folders.map((folder) => {
                const isSelected = selectedIds.has(folder.id);
                return (
                  <div
                    key={folder.id}
                    onClick={() => {
                      if (isSelectMode) {
                        toggleSelect(folder.id);
                      } else {
                        navigateToFolder(folder.id, folder.name);
                      }
                    }}
                    className={cn(
                      "glass rounded-xl border cursor-pointer p-3 space-y-2 transition-all group hover:shadow-md",
                      isSelected
                        ? "border-accent bg-accent/15 ring-2 ring-accent/30"
                        : "border-glass-border hover:border-glass-border/80 hover:bg-glass-hover/40"
                    )}
                  >
                    <div className="flex items-start justify-between">
                      <div className="w-8 h-8 rounded-lg bg-amber-400/10 flex items-center justify-center">
                        <FolderOpen className="w-4 h-4 text-amber-400" />
                      </div>
                      <div className="flex items-center gap-0.5">
                        {isSelectMode ? (
                          <input
                            type="checkbox"
                            checked={isSelected}
                            onChange={(e) => {
                              e.stopPropagation();
                              toggleSelect(folder.id);
                            }}
                            onClick={(e) => e.stopPropagation()}
                            className="w-4 h-4 rounded accent-accent cursor-pointer"
                          />
                        ) : (
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              setActionSheetItem(folder);
                            }}
                            className="p-1 rounded-lg text-text-muted hover:text-text-primary hover:bg-glass-hover transition-colors"
                          >
                            <MoreVertical className="w-3.5 h-3.5" />
                          </button>
                        )}
                      </div>
                    </div>
                    <p
                      className="text-xs font-medium text-text-primary break-words [overflow-wrap:anywhere] line-clamp-2 leading-snug"
                      title={folder.name}
                    >
                      {folder.name}
                    </p>
                    <p className="text-[10px] text-text-muted leading-tight">
                      Folder{folder.modifiedTime ? ` · ${formatCompactDate(folder.modifiedTime)}` : ""}
                    </p>
                  </div>
                );
              })}

              {/* Files */}
              {filteredItems.files.map((file) => {
                const isSelected = selectedIds.has(file.id);
                const isHighlighted = !!highlightId && highlightId === file.id;
                return (
                  <div
                    key={file.id}
                    onClick={() => {
                      if (isSelectMode) {
                        toggleSelect(file.id);
                      } else {
                        handlePreview(file);
                      }
                    }}
                    className={cn(
                      "glass rounded-xl border cursor-pointer p-3 space-y-2 transition-all group hover:shadow-md",
                      isSelected
                        ? "border-accent bg-accent/15 ring-2 ring-accent/30"
                        : isHighlighted
                          ? "border-emerald-400 bg-emerald-500/10 ring-2 ring-emerald-400/30"
                          : "border-glass-border hover:border-glass-border/80 hover:bg-glass-hover/40"
                    )}
                  >
                    <div className="flex items-start justify-between">
                      <div className="w-8 h-8 rounded-lg bg-surface-elevated flex items-center justify-center">
                        {getFileIcon(file.mimeType, false)}
                      </div>
                      <div className="flex items-center gap-0.5">
                        {isSelectMode ? (
                          <input
                            type="checkbox"
                            checked={isSelected}
                            onChange={(e) => {
                              e.stopPropagation();
                              toggleSelect(file.id);
                            }}
                            onClick={(e) => e.stopPropagation()}
                            className="w-4 h-4 rounded accent-accent cursor-pointer"
                          />
                        ) : (
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              setActionSheetItem(file);
                            }}
                            className="p-1 rounded-lg text-text-muted hover:text-text-primary hover:bg-glass-hover transition-colors"
                          >
                            <MoreVertical className="w-3.5 h-3.5" />
                          </button>
                        )}
                      </div>
                    </div>
                    <p
                      className="text-xs font-medium text-text-primary break-words [overflow-wrap:anywhere] line-clamp-2 leading-snug"
                      title={file.name}
                    >
                      {file.name}
                    </p>
                    <p className="text-[10px] text-text-muted leading-tight">
                      {file.size !== null ? formatBytes(file.size) : "0 B"}
                      {file.modifiedTime ? ` · ${formatCompactDate(file.modifiedTime)}` : ""}
                    </p>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* ── Action Sheet Modal (Bottom Drawer on Mobile) ── */}
      {actionSheetItem && (
        <div className="fixed inset-0 z-50 flex items-end">
          <div
            className="fixed inset-0 bg-black/60 backdrop-blur-sm"
            onClick={() => setActionSheetItem(null)}
          />
          <div
            className="relative w-full bg-surface-overlay border-t border-glass-border rounded-t-3xl p-4 space-y-1.5 z-10 shadow-2xl animate-fadeIn"
            style={{ paddingBottom: "calc(env(safe-area-inset-bottom, 0px) + 16px)" }}
          >
            {/* Header info */}
            <div className="flex items-center justify-between gap-3 pb-2.5 border-b border-glass-border">
              <div className="min-w-0 flex-1">
                <p className="text-sm font-semibold text-text-primary break-words [overflow-wrap:anywhere] line-clamp-2">
                  {actionSheetItem.name}
                </p>
                <p className="text-xs text-text-muted mt-0.5">
                  {actionSheetItem.mimeType === "application/vnd.google-apps.folder"
                    ? "Folder"
                    : `${formatBytes(actionSheetItem.size || 0)} · ${formatCompactDate(actionSheetItem.modifiedTime)}`}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setActionSheetItem(null)}
                className="min-w-[36px] min-h-[36px] flex items-center justify-center rounded-xl text-text-secondary hover:bg-glass-hover"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            {/* Download file action */}
            {actionSheetItem.mimeType !== "application/vnd.google-apps.folder" && (
              <button
                type="button"
                onClick={() => {
                  const f = actionSheetItem;
                  setActionSheetItem(null);
                  handleDownload(f);
                }}
                className="flex items-center gap-3 w-full px-4 min-h-[44px] rounded-xl text-sm font-medium text-text-primary hover:bg-glass-hover transition-colors"
              >
                <Download className="w-5 h-5 text-accent" />
                <span>{S.downloadFile}</span>
              </button>
            )}

            {/* Copy to Local Server (Pull to VPS) */}
            <button
              type="button"
              onClick={() => {
                const item = actionSheetItem;
                setActionSheetItem(null);
                handleOpenCopyToServer([item]);
              }}
              className="flex items-center gap-3 w-full px-4 min-h-[44px] rounded-xl text-sm font-medium text-text-primary hover:bg-glass-hover transition-colors"
            >
              <HardDriveDownload className="w-5 h-5 text-sky-400" />
              <span>Copy to Local Server</span>
            </button>

            {/* Open in Drive */}
            <button
              type="button"
              onClick={() => {
                const f = actionSheetItem;
                setActionSheetItem(null);
                handlePreview(f);
              }}
              className="flex items-center gap-3 w-full px-4 min-h-[44px] rounded-xl text-sm font-medium text-text-primary hover:bg-glass-hover transition-colors"
            >
              <ExternalLink className="w-5 h-5 text-text-secondary" />
              <span>{S.openInDrive}</span>
            </button>

            {/* Rename */}
            <button
              type="button"
              onClick={() => handleStartRename(actionSheetItem)}
              className="flex items-center gap-3 w-full px-4 min-h-[44px] rounded-xl text-sm font-medium text-text-primary hover:bg-glass-hover transition-colors"
            >
              <Edit2 className="w-5 h-5 text-amber-400" />
              <span>{S.rename}</span>
            </button>

            {/* Select / Deselect & Enter Select Mode */}
            <button
              type="button"
              onClick={() => {
                toggleSelect(actionSheetItem.id);
                setIsSelectMode(true);
                setActionSheetItem(null);
              }}
              className="flex items-center gap-3 w-full px-4 min-h-[44px] rounded-xl text-sm font-medium text-text-primary hover:bg-glass-hover transition-colors"
            >
              <Check className="w-5 h-5 text-accent" />
              <span>
                {selectedIds.has(actionSheetItem.id)
                  ? S.deselectItem
                  : S.selectItem}
              </span>
            </button>

            {/* Delete */}
            <div className="pt-1.5 border-t border-glass-border">
              <button
                type="button"
                onClick={() => handleStartDelete(actionSheetItem)}
                className="flex items-center gap-3 w-full px-4 min-h-[44px] rounded-xl text-sm font-medium text-danger bg-danger/10 hover:bg-danger/20 transition-colors"
              >
                <Trash2 className="w-5 h-5" />
                <span>
                  {S.deleteItem}{" "}
                  {actionSheetItem.mimeType === "application/vnd.google-apps.folder"
                    ? S.folderLabel
                    : S.fileLabel}
                </span>
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ── Rename Modal ── */}
      {itemToRename && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
          <div
            className="fixed inset-0 bg-black/60 backdrop-blur-sm"
            onClick={() => setItemToRename(null)}
          />
          <div className="relative w-full max-w-sm glass bg-surface-overlay border border-glass-border rounded-2xl p-5 space-y-4 shadow-2xl z-10">
            <div className="flex items-center justify-between">
              <h3 className="text-base font-semibold text-text-primary">
                {S.renameTitlePrefix}{" "}
                {itemToRename.mimeType === "application/vnd.google-apps.folder"
                  ? S.folderLabel
                  : S.fileLabel}
              </h3>
              <button
                type="button"
                onClick={() => setItemToRename(null)}
                className="text-text-muted hover:text-text-primary"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <input
              type="text"
              value={renameValue}
              onChange={(e) => setRenameValue(e.target.value)}
              onKeyDown={(e) => e.key === "Enter" && handleConfirmRename()}
              autoFocus
              className="w-full min-h-[42px] px-4 py-2 rounded-xl text-sm bg-surface-elevated border border-glass-border text-text-primary focus:outline-none focus:ring-2 focus:ring-accent/40"
            />
            <div className="flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => setItemToRename(null)}
                className="min-h-[38px] px-4 rounded-xl text-sm text-text-secondary hover:bg-glass-hover"
              >
                {S.cancel}
              </button>
              <button
                type="button"
                onClick={handleConfirmRename}
                disabled={renameMutation.isPending || !renameValue.trim()}
                className="min-h-[38px] px-4 rounded-xl text-sm font-medium bg-accent hover:bg-accent-hover text-white disabled:opacity-50 transition-colors"
              >
                {renameMutation.isPending ? (
                  <Loader2 className="w-4 h-4 animate-spin" />
                ) : (
                  S.save
                )}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ── Single Delete Modal ── */}
      {itemToDelete && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
          <div
            className="fixed inset-0 bg-black/60 backdrop-blur-sm"
            onClick={() => setItemToDelete(null)}
          />
          <div className="relative w-full max-w-sm glass bg-surface-overlay border border-glass-border rounded-2xl p-5 space-y-4 shadow-2xl z-10">
            <div className="flex items-center gap-3 text-danger">
              <div className="w-9 h-9 rounded-xl bg-danger/15 flex items-center justify-center">
                <AlertTriangle className="w-5 h-5 text-danger" />
              </div>
              <h3 className="text-base font-semibold text-text-primary">{S.deleteConfirmTitle}</h3>
            </div>
            <p className="text-xs sm:text-sm text-text-secondary leading-relaxed">
              {S.deleteConfirmBodyPrefix}{" "}
              <span className="font-semibold text-text-primary break-all">
                &ldquo;{itemToDelete.name}&rdquo;
              </span>{" "}
              {S.deleteConfirmBodySuffix}
            </p>
            <div className="flex items-center justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => setItemToDelete(null)}
                className="min-h-[38px] px-4 rounded-xl text-sm text-text-secondary hover:bg-glass-hover"
              >
                {S.cancel}
              </button>
              <button
                type="button"
                onClick={handleConfirmDelete}
                disabled={deleteMutation.isPending}
                className="min-h-[38px] px-4 rounded-xl text-sm font-medium bg-danger hover:bg-danger/80 text-white disabled:opacity-50 transition-colors"
              >
                {deleteMutation.isPending ? (
                  <Loader2 className="w-4 h-4 animate-spin" />
                ) : (
                  S.deleteItem
                )}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ── Batch Delete Modal ── */}
      {batchDeleteConfirmOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
          <div
            className="fixed inset-0 bg-black/60 backdrop-blur-sm"
            onClick={() => setBatchDeleteConfirmOpen(false)}
          />
          <div className="relative w-full max-w-sm glass bg-surface-overlay border border-glass-border rounded-2xl p-5 space-y-4 shadow-2xl z-10">
            <div className="flex items-center gap-3 text-danger">
              <div className="w-9 h-9 rounded-xl bg-danger/15 flex items-center justify-center">
                <AlertTriangle className="w-5 h-5 text-danger" />
              </div>
              <h3 className="text-base font-semibold text-text-primary">
                {S.batchDeleteTitlePrefix} {selectedIds.size} {S.batchDeleteTitleSuffix}
              </h3>
            </div>
            <p className="text-xs sm:text-sm text-text-secondary leading-relaxed">
              {S.batchDeleteBody(selectedIds.size)}
            </p>
            <div className="flex items-center justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => setBatchDeleteConfirmOpen(false)}
                className="min-h-[38px] px-4 rounded-xl text-sm text-text-secondary hover:bg-glass-hover"
              >
                {S.cancel}
              </button>
              <button
                type="button"
                onClick={handleConfirmBatchDelete}
                disabled={batchDeleteMutation.isPending}
                className="min-h-[38px] px-4 rounded-xl text-sm font-medium bg-danger hover:bg-danger/80 text-white disabled:opacity-50 transition-colors"
              >
                {batchDeleteMutation.isPending ? (
                  <Loader2 className="w-4 h-4 animate-spin" />
                ) : (
                  `${S.deleteItem} (${selectedIds.size})`
                )}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ── Create New Folder Modal ── */}
      {showNewFolderModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
          <div
            className="fixed inset-0 bg-black/60 backdrop-blur-sm"
            onClick={() => setShowNewFolderModal(false)}
          />
          <div className="relative w-full max-w-sm glass bg-surface-overlay border border-glass-border rounded-2xl p-5 space-y-4 shadow-2xl z-10">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                <FolderPlus className="w-5 h-5 text-amber-400" />
                <h3 className="text-base font-semibold text-text-primary">{S.newFolder}</h3>
              </div>
              <button
                type="button"
                onClick={() => setShowNewFolderModal(false)}
                className="text-text-muted hover:text-text-primary"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <input
              type="text"
              placeholder={S.newFolderPlaceholder}
              value={newFolderName}
              onChange={(e) => setNewFolderName(e.target.value)}
              onKeyDown={(e) => e.key === "Enter" && handleCreateFolder()}
              autoFocus
              className="w-full min-h-[42px] px-4 py-2 rounded-xl text-sm bg-surface-elevated border border-glass-border text-text-primary placeholder:text-text-muted focus:outline-none focus:ring-2 focus:ring-accent/40"
            />
            <div className="flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => setShowNewFolderModal(false)}
                className="min-h-[38px] px-4 rounded-xl text-sm text-text-secondary hover:bg-glass-hover"
              >
                {S.cancel}
              </button>
              <button
                type="button"
                onClick={handleCreateFolder}
                disabled={createFolder.isPending || !newFolderName.trim()}
                className="min-h-[38px] px-4 rounded-xl text-sm font-medium bg-accent hover:bg-accent-hover text-white disabled:opacity-50 transition-colors"
              >
                {createFolder.isPending ? (
                  <Loader2 className="w-4 h-4 animate-spin" />
                ) : (
                  S.create
                )}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ── Upload Server File Dialog (From VPS path) ── */}
      {uploadModalOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
          <div
            className="fixed inset-0 bg-black/60 backdrop-blur-sm"
            onClick={() => setUploadModalOpen(false)}
          />
          <div className="relative w-full max-w-md glass bg-surface-overlay border border-glass-border rounded-2xl p-5 space-y-4 shadow-2xl z-10">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                <UploadCloud className="w-5 h-5 text-accent" />
                <h3 className="text-base font-semibold text-text-primary">{S.uploadServerTitle}</h3>
              </div>
              <button
                type="button"
                onClick={() => setUploadModalOpen(false)}
                className="text-text-muted hover:text-text-primary"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <p className="text-xs text-text-secondary leading-relaxed">
              {S.uploadServerDesc}
            </p>
            <input
              type="text"
              placeholder="/home/boxd/Downloads/file.iso"
              value={manualLocalPath}
              onChange={(e) => setManualLocalPath(e.target.value)}
              className="w-full min-h-[42px] px-4 py-2 rounded-xl text-sm font-mono bg-surface-elevated border border-glass-border text-text-primary placeholder:text-text-muted focus:outline-none focus:ring-2 focus:ring-accent/40"
            />
            <div className="flex items-center justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => setUploadModalOpen(false)}
                className="min-h-[38px] px-4 rounded-xl text-sm text-text-secondary hover:bg-glass-hover"
              >
                {S.cancel}
              </button>
              <button
                type="button"
                onClick={() => {
                  if (!manualLocalPath.trim()) {
                    toast.error(S.uploadServerMissingPath);
                    return;
                  }
                  setUploadModalOpen(false);
                }}
                className="min-h-[38px] px-4 rounded-xl text-sm font-medium bg-accent hover:bg-accent-hover text-white transition-colors"
              >
                {S.continueLabel}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Upload modal triggered by manual path */}
      {manualLocalPath && !uploadModalOpen && (
        <UploadToDriveModal
          open={!!manualLocalPath}
          onClose={() => setManualLocalPath("")}
          filePath={manualLocalPath}
        />
      )}

      {/* Copy to Local Server Modal */}
      {copyToServerItems.length > 0 && (
        <CopyToLocalServerModal
          open={copyToServerItems.length > 0}
          onClose={() => setCopyToServerItems([])}
          items={copyToServerItems}
          onSuccess={() => {
            setCopyToServerItems([]);
            exitSelectMode();
          }}
        />
      )}
      {/* Reconnect / Switch Google Drive Account Modal */}
      <DriveAuthModal open={authModalOpen} onClose={() => setAuthModalOpen(false)} />
    </div>
  );
}
