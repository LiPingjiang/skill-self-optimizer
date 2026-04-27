/**
 * JSONL (JSON Lines) file utilities for append-only trace storage.
 *
 * Follows the same pattern as OpenClaw's QueuedFileWriter: async append,
 * line-based reads, and rotation support.
 */
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";

/** Append a single JSON object as a line to a JSONL file. */
export async function appendJsonl(filePath: string, data: unknown): Promise<void> {
  const dir = path.dirname(filePath);
  await fsp.mkdir(dir, { recursive: true });
  const line = JSON.stringify(data) + "\n";
  await fsp.appendFile(filePath, line, "utf8");
}

/** Read all lines from a JSONL file, parsing each as JSON. */
export async function readJsonl<T>(filePath: string): Promise<T[]> {
  try {
    const content = await fsp.readFile(filePath, "utf8");
    const lines = content.trim().split("\n").filter(Boolean);
    const results: T[] = [];
    for (const line of lines) {
      try {
        results.push(JSON.parse(line) as T);
      } catch {
        // Skip malformed lines gracefully.
      }
    }
    return results;
  } catch (err) {
    if (isNodeError(err) && err.code === "ENOENT") {
      return [];
    }
    throw err;
  }
}

/** Get the file size in bytes, returning 0 if the file doesn't exist. */
export async function getFileSize(filePath: string): Promise<number> {
  try {
    const stat = await fsp.stat(filePath);
    return stat.size;
  } catch {
    return 0;
  }
}

/**
 * Rotate a JSONL file by renaming it with a timestamp suffix
 * and creating a fresh empty file.
 */
export async function rotateJsonl(filePath: string): Promise<string> {
  const ext = path.extname(filePath);
  const base = filePath.slice(0, -ext.length);
  const rotatedPath = `${base}.${Date.now()}${ext}`;
  await fsp.rename(filePath, rotatedPath);
  return rotatedPath;
}

/** Delete JSONL files older than the specified number of days. */
export async function pruneOldFiles(dir: string, retentionDays: number): Promise<number> {
  const cutoff = Date.now() - retentionDays * 24 * 60 * 60 * 1000;
  let pruned = 0;
  try {
    const entries = await fsp.readdir(dir);
    for (const entry of entries) {
      if (!entry.endsWith(".jsonl")) continue;
      const fullPath = path.join(dir, entry);
      const stat = await fsp.stat(fullPath);
      if (stat.mtimeMs < cutoff) {
        await fsp.unlink(fullPath);
        pruned++;
      }
    }
  } catch (err) {
    if (isNodeError(err) && err.code === "ENOENT") {
      return 0;
    }
    throw err;
  }
  return pruned;
}

/** Check if a file exists. */
export async function fileExists(filePath: string): Promise<boolean> {
  try {
    await fsp.access(filePath, fs.constants.F_OK);
    return true;
  } catch {
    return false;
  }
}

function isNodeError(err: unknown): err is NodeJS.ErrnoException {
  return err instanceof Error && "code" in err;
}
