import { createHash, randomUUID } from "node:crypto";
import { mkdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { extname, join } from "node:path";
import type { Attachment, AttachmentSource } from "./types.ts";

export function attachmentKey(source: AttachmentSource, directory?: string): string {
  return createHash("sha256").update(JSON.stringify([
    source.channel, source.conversationId, source.messageId, source.attachmentId, directory, ...(source.revision === undefined ? [] : [source.revision])
  ])).digest("hex");
}

export function imageMediaType(data: Uint8Array) {
  const header = Buffer.from(data.subarray(0, 12));
  const signature = header.toString("hex");
  if (signature.startsWith("89504e470d0a1a0a")) return "image/png";
  if (signature.startsWith("ffd8ff")) return "image/jpeg";
  if (header.subarray(0, 6).toString("ascii").match(/^GIF8[79]a$/)) return "image/gif";
  if (header.subarray(0, 4).toString("ascii") === "RIFF" &&
      header.subarray(8, 12).toString("ascii") === "WEBP") return "image/webp";
}

function suffix(attachment: Attachment, data: Uint8Array): string {
  const mime = imageMediaType(data);
  if (mime) return mime === "image/jpeg" ? ".jpg" : "." + mime.slice(6);
  const header = Buffer.from(data.subarray(0, 5));
  if (header.toString("ascii") === "%PDF-") return ".pdf";
  return extname(attachment.name ?? "").match(/^\.[a-zA-Z0-9]{1,8}$/)?.[0].toLowerCase() ?? ".bin";
}

export async function hasMaterial(path: string, bytes: number): Promise<boolean> {
  const file = await stat(path).catch(() => undefined);
  return file?.isFile() === true && file.size === bytes;
}

export async function writeMaterial(directory: string, source: AttachmentSource, attachment: Attachment,
  bytes: Uint8Array): Promise<string> {
  const path = join(directory, attachmentKey(source) + suffix(attachment, bytes));
  const staging = path + "." + randomUUID() + ".tmp";
  await mkdir(directory, { recursive: true });
  try {
    await writeFile(staging, bytes, { flag: "wx", mode: 0o600 });
    await rename(staging, path);
    return path;
  } finally {
    await rm(staging, { force: true });
  }
}
