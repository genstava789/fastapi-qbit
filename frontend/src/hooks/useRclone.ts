import { useMemo } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { RcloneApi } from "@/api/client";
import { useActiveInstance } from "@/hooks/useTorrents";
import toast from "react-hot-toast";

export function useRcloneApi() {
  const instance = useActiveInstance();
  return useMemo(() => {
    if (!instance) return null;
    return new RcloneApi(instance.url, instance.apiPrefix);
  }, [instance]);
}

export function useRcloneConfig() {
  const api = useRcloneApi();
  const instance = useActiveInstance();
  return useQuery({
    queryKey: ["rclone-config", instance?.id],
    queryFn: () => api!.getConfig(),
    enabled: !!api,
    staleTime: 10000,
    retry: 1,
  });
}

export function useRcloneFiles(
  remote?: string | null,
  path = "",
  dirsOnly = false,
  enabled = true
) {
  const api = useRcloneApi();
  const instance = useActiveInstance();
  return useQuery({
    queryKey: ["rclone-files", instance?.id, remote, path, dirsOnly],
    queryFn: () => api!.listFiles(remote!, path, dirsOnly),
    enabled: !!api && !!remote && enabled,
    staleTime: 5000,
    retry: 1,
  });
}

export function useCreateRcloneFolder() {
  const api = useRcloneApi();
  const qc = useQueryClient();
  const instance = useActiveInstance();
  return useMutation({
    mutationFn: ({ remote, path }: { remote: string; path: string }) =>
      api!.createFolder(remote, path),
    onSuccess: (_data, variables) => {
      toast.success("Remote folder created!");
      qc.invalidateQueries({
        queryKey: ["rclone-files", instance?.id, variables.remote],
      });
    },
    onError: (err: any) => {
      const msg = err?.response?.data?.detail || err?.message || "Failed to create folder";
      toast.error(msg);
    },
  });
}

export function useRcloneUploads() {
  const api = useRcloneApi();
  const instance = useActiveInstance();
  return useQuery({
    queryKey: ["rclone-uploads", instance?.id],
    queryFn: () => api!.listUploads(),
    enabled: !!api,
    refetchInterval: (query) => {
      const data = query.state.data;
      return data && data.length > 0 ? 2000 : false;
    },
  });
}

export function useClearCompletedRcloneUploads() {
  const api = useRcloneApi();
  const qc = useQueryClient();
  const instance = useActiveInstance();
  return useMutation({
    mutationFn: () => api!.clearCompletedUploads(),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["rclone-uploads", instance?.id] });
    },
  });
}

export function useUploadToRclone() {
  const api = useRcloneApi();
  const qc = useQueryClient();
  const instance = useActiveInstance();
  return useMutation({
    mutationFn: ({
      remote,
      remotePath,
      filePath,
      torrentHash,
    }: {
      remote: string;
      remotePath?: string;
      filePath?: string;
      torrentHash?: string;
    }) =>
      api!.startUpload({
        remote,
        remote_path: remotePath ?? "",
        file_path: filePath,
        torrent_hash: torrentHash,
      }),
    onSuccess: (_data, variables) => {
      toast.success(`Upload to rclone (${variables.remote}) started!`);
      qc.invalidateQueries({ queryKey: ["rclone-uploads", instance?.id] });
    },
    onError: (err: any) => {
      const msg = err?.response?.data?.detail || err?.message || "Rclone upload failed";
      toast.error(`Rclone upload failed: ${msg}`);
    },
  });
}

export function useBatchUploadToRclone() {
  const api = useRcloneApi();
  const qc = useQueryClient();
  const instance = useActiveInstance();
  return useMutation({
    mutationFn: async ({
      items,
      remote,
      remotePath,
    }: {
      items: Array<{ filePath?: string; torrentHash?: string; name: string }>;
      remote: string;
      remotePath?: string;
    }) => {
      if (!api) throw new Error("Rclone API is unavailable");
      const results: Array<{
        item: { filePath?: string; torrentHash?: string; name: string };
        upload_id?: string;
        error?: string;
      }> = [];
      for (const item of items) {
        try {
          const res = await api.startUpload({
            remote,
            remote_path: remotePath ?? "",
            file_path: item.filePath,
            torrent_hash: item.torrentHash,
          });
          results.push({ item, upload_id: res.upload_id });
        } catch (err: any) {
          const msg = err?.response?.data?.detail || err?.message || "Failed to upload";
          results.push({ item, error: msg });
        }
      }
      return results;
    },
    onSuccess: (results, variables) => {
      qc.invalidateQueries({ queryKey: ["rclone-uploads", instance?.id] });
      const successes = results.filter((r) => !r.error);
      const failures = results.filter((r) => r.error);
      if (failures.length === 0) {
        toast.success(`Started uploading ${successes.length} item(s) to ${variables.remote}!`);
      } else if (successes.length > 0) {
        toast.success(
          `Started uploading ${successes.length} item(s) to ${variables.remote} (${failures.length} failed)`
        );
      } else {
        toast.error(`Failed to start rclone batch upload: ${failures[0]?.error || "Unknown error"}`);
      }
    },
    onError: (err: any) => {
      const msg = err?.response?.data?.detail || err?.message || "Batch upload failed";
      toast.error(`Rclone batch upload failed: ${msg}`);
    },
  });
}
