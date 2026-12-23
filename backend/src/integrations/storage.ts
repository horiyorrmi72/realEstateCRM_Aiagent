import { randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import type { Readable } from "node:stream";
import { env } from "../config/env";

/**
 * File storage behind an interface so the local-disk implementation can be
 * swapped for S3/GCS without touching modules.
 *
 * Keys are always "<visibility>/<organizationId>/<namespace>/<uuid><ext>":
 * generated server-side (never from user input) and partitioned per tenant.
 * "public" objects are served at /media/... (catalog photos); "private"
 * objects are only reachable through authenticated download routes.
 */
export type Visibility = "public" | "private";

export interface FileStorage {
  put(key: string, data: Buffer): Promise<void>;
  read(key: string): Readable;
  delete(key: string): Promise<void>;
  publicUrl(key: string): string;
}

const SAFE_EXT = /^\.[a-z0-9]{1,8}$/;

export const buildKey = (visibility: Visibility, organizationId: string, namespace: string, originalName: string) => {
  const ext = path.extname(originalName).toLowerCase();
  return `${visibility}/${organizationId}/${namespace}/${randomUUID()}${SAFE_EXT.test(ext) ? ext : ""}`;
};

class LocalDiskStorage implements FileStorage {
  private readonly root = path.resolve(env.UPLOAD_DIR);

  private resolve(key: string) {
    const full = path.resolve(this.root, key);
    // Defense in depth against path traversal even though keys are server-generated.
    if (!full.startsWith(this.root + path.sep)) throw new Error("Invalid storage key");
    return full;
  }

  async put(key: string, data: Buffer) {
    const full = this.resolve(key);
    await fs.mkdir(path.dirname(full), { recursive: true });
    await fs.writeFile(full, data, { flag: "wx" });
  }

  read(key: string) {
    return createReadStream(this.resolve(key));
  }

  async delete(key: string) {
    await fs.rm(this.resolve(key), { force: true });
  }

  publicUrl(key: string) {
    if (!key.startsWith("public/")) throw new Error("Only public objects have URLs");
    return `${env.PUBLIC_BASE_URL.replace(/\/$/, "")}/media/${key.slice("public/".length)}`;
  }
}

export const storage: FileStorage = new LocalDiskStorage();

/** Directory served statically at /media (public objects only). */
export const publicMediaDir = () => path.resolve(env.UPLOAD_DIR, "public");
