import { describe, it, expect } from "vitest";
import { getDefaultDriveSortDir, sortDriveItems } from "./driveSort";
import type { DriveFileItem } from "@/types";

function makeDriveItem(overrides: Partial<DriveFileItem> & Pick<DriveFileItem, "id" | "name">): DriveFileItem {
  return {
    mimeType: "application/octet-stream",
    size: 0,
    modifiedTime: null,
    parents: null,
    parentId: null,
    webViewLink: null,
    webContentLink: null,
    iconLink: null,
    thumbnailLink: null,
    ...overrides,
  };
}

describe("driveSort", () => {
  const items: DriveFileItem[] = [
    makeDriveItem({ id: "1", name: "Old File.mkv", size: 300, modifiedTime: "2026-01-10T08:00:00Z" }),
    makeDriveItem({ id: "2", name: "Newest File.mkv", size: 100, modifiedTime: "2026-11-26T20:00:00Z" }),
    makeDriveItem({ id: "3", name: "Middle File.mkv", size: 200, modifiedTime: "2026-06-15T12:00:00Z" }),
  ];

  it("defaults date sort to descending (newest first) and name/size to ascending", () => {
    expect(getDefaultDriveSortDir("date")).toBe("desc");
    expect(getDefaultDriveSortDir("name")).toBe("asc");
    expect(getDefaultDriveSortDir("size")).toBe("asc");
  });

  it("sorts items by date descending with newest items at the top", () => {
    const sorted = sortDriveItems(items, "date", "desc");
    expect(sorted.map((item) => item.id)).toEqual(["2", "3", "1"]);
  });

  it("sorts items by date ascending with oldest items at the top", () => {
    const sorted = sortDriveItems(items, "date", "asc");
    expect(sorted.map((item) => item.id)).toEqual(["1", "3", "2"]);
  });

  it("handles missing or invalid modifiedTime gracefully when sorting by date desc", () => {
    const withMissing = [
      ...items,
      makeDriveItem({ id: "4", name: "No Date", modifiedTime: null }),
      makeDriveItem({ id: "5", name: "Invalid Date", modifiedTime: "not-a-date" }),
    ];
    const sorted = sortDriveItems(withMissing, "date", "desc");
    expect(sorted.map((item) => item.id)).toEqual(["2", "3", "1", "5", "4"]);
  });

  it("sorts items by name and size without mutating the original array", () => {
    const originalIds = items.map((item) => item.id);
    expect(sortDriveItems(items, "name", "asc").map((item) => item.id)).toEqual(["3", "2", "1"]);
    expect(sortDriveItems(items, "size", "asc").map((item) => item.id)).toEqual(["2", "3", "1"]);
    expect(sortDriveItems(items, "size", "desc").map((item) => item.id)).toEqual(["1", "3", "2"]);
    expect(items.map((item) => item.id)).toEqual(originalIds);
  });
});
