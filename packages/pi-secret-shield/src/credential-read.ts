import { constants, createReadStream } from "node:fs";
import { access, open, readFile, realpath } from "node:fs/promises";
import { basename, join } from "node:path";
import { parseEnv } from "node:util";
import { detectSupportedImageMimeTypeFromFile, getAgentDir, type ReadOperations } from "@earendil-works/pi-coding-agent";
import { nameLike } from "./known-values.ts";
import { isProtectedPath } from "./preflight.ts";

const MAX_METADATA_SOURCE_BYTES = 1024 * 1024;

function protectedPath(path: string): boolean {
  return isProtectedPath(path) || path === join(getAgentDir(), "auth.json");
}

export async function credentialPath(path: string): Promise<string | undefined> {
  if (protectedPath(path)) return path;
  try {
    const target = await realpath(path);
    if (protectedPath(target)) return target;
    if (basename(target) === "auth.json" && target === await realpath(join(getAgentDir(), "auth.json"))) return target;
    return undefined;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

function describeShape(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(describeShape);
  if (value === null) return "[null]";
  if (typeof value !== "object") return `[${typeof value}]`;
  // A key is an attribute when it reads as a name. An opaque key (an account token used as an index) is a value.
  let opaque = 0;
  return Object.fromEntries(Object.entries(value).map(([key, entry]) =>
    [key.length < 16 || nameLike(key) ? key : `[opaque key ${++opaque}]`, describeShape(entry)]));
}

async function credentialMetadata(path: string): Promise<Buffer> {
  const isJson = /\.json(?:\.bak)?$/i.test(path);
  const isDotenv = /^\.env(?:\.|$)/i.test(basename(path));
  if (!isJson && !isDotenv) {
    return Buffer.from("Credential file exists. Use its application's status command for entry metadata.\n");
  }
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > MAX_METADATA_SOURCE_BYTES) {
      throw new Error("Credential metadata requires a regular file no larger than 1 MiB.");
    }
    const buffer = Buffer.alloc(MAX_METADATA_SOURCE_BYTES + 1);
    let size = 0;
    while (size < buffer.length) {
      const { bytesRead } = await file.read(buffer, size, buffer.length - size, null);
      if (bytesRead === 0) break;
      size += bytesRead;
    }
    if (size > MAX_METADATA_SOURCE_BYTES) throw new Error("Credential file grew beyond the 1 MiB metadata limit.");
    const text = buffer.toString("utf8", 0, size);
    let data: unknown;
    try {
      data = isJson ? JSON.parse(text) : parseEnv(text);
    } catch {
      throw new Error(`Credential metadata unavailable: invalid ${isJson ? "JSON" : "dotenv"}.`);
    }
    return Buffer.from(JSON.stringify(describeShape(data), null, 2));
  } finally {
    await file.close();
  }
}

export const credentialReadOperations: ReadOperations = {
  access: (path) => access(path, constants.R_OK),
  async detectImageMimeType(path) {
    return (await credentialPath(path)) ? undefined : detectSupportedImageMimeTypeFromFile(path);
  },
  async readFile(path) {
    const credential = await credentialPath(path);
    return credential ? credentialMetadata(credential) : readFile(path);
  },
  async *createReadStream(path, options) {
    const credential = await credentialPath(path);
    if (credential) {
      options.signal?.throwIfAborted();
      yield await credentialMetadata(credential);
    } else {
      yield* createReadStream(path, { signal: options.signal });
    }
  },
};
