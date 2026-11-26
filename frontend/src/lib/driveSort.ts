import type { DriveFileItem } from "@/types";

export type DriveSortField = "name" | "size" | "date";
export type DriveSortDir = "asc" | "desc";

export function getDefaultDriveSortDir(field: DriveSortField): DriveSortDir {
  return field === "date" ? "desc" : "asc";
}

function getModifiedTimestamp(modifiedTime: string | null | undefined): number {
  if (!modifiedTime) return 0;
  const ts = new Date(modifiedTime).getTime();
  return Number.isFinite(ts) ? ts : 0;
}

export function sortDriveItems(
  items: DriveFileItem[],
  field: DriveSortField,
  dir: DriveSortDir
): DriveFileItem[] {
  const multiplier = dir === "asc" ? 1 : -1;
  return [...items].sort((a, b) => {
    let diff = 0;
    if (field === "name") {
      diff = a.name.localeCompare(b.name, undefined, { sensitivity: "base" });
    } else if (field === "size") {
      diff = (a.size ?? 0) - (b.size ?? 0);
    } else {
      diff = getModifiedTimestamp(a.modifiedTime) - getModifiedTimestamp(b.modifiedTime);
    }

    if (diff !== 0) {
      return multiplier * diff;
    }

    return a.name.localeCompare(b.name, undefined, { sensitivity: "base" });
  });
}
