import type { Request, Response } from "express";
import { createHash } from "node:crypto";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { HttpError } from "../errors.js";
import type { RustFoundationBridge, RustFoundationResponse } from "./rust-foundation-bridge.js";

const RESPONSE_HEADERS = [
  "content-type", "content-length", "content-disposition", "cache-control",
  "x-content-type-options", "x-rudder-archive-sha256",
] as const;

/** Node retains authentication and HTTP transport; all artifact selection,
 * validation, projection and archive creation belong to the Rust capability.
 * Never revive the legacy reader after a native failure. */
export async function sendWorkspaceBackupRead(
  req: Request,
  res: Response,
  bridge: RustFoundationBridge | undefined,
  orgId: string,
  input: { backupId: string; operation: "files" | "file" | "download"; path: string },
): Promise<void> {
  if (!bridge?.workspaceBackupRead) throw new HttpError(503, "Rust workspace backup reads are unavailable");
  const controller = new AbortController();
  const disconnected = () => controller.abort();
  req.once("aborted", disconnected);
  res.once("close", disconnected);
  try {
    let response: globalThis.Response;
    try {
      response = await bridge.workspaceBackupRead(req, orgId, input, controller.signal);
    } catch {
      throw new HttpError(503, "Rust workspace backup reads are unavailable");
    }
    if (!response.ok) {
      // Consume failures before sending headers. Never propagate download
      // headers on an error or turn a truncated native error into success.
      const payload = await response.json() as { error?: unknown };
      if (typeof payload.error !== "string") throw new HttpError(503, "Rust workspace backup reads are unavailable");
      res.status(response.status).json({ error: payload.error });
      return;
    }
    if (!response.body) throw new HttpError(503, "Rust workspace backup reads are unavailable");
    res.status(response.status);
    for (const name of RESPONSE_HEADERS) {
      const value = response.headers.get(name);
      if (value !== null) res.setHeader(name, value);
    }
    await pipeline(Readable.fromWeb(response.body as Parameters<typeof Readable.fromWeb>[0]), res);
  } finally {
    req.off("aborted", disconnected);
    res.off("close", disconnected);
    controller.abort();
  }
}

const WORKSPACE_BACKUP_LIST_STREAM_CONTENT_TYPE = "application/x-rudder-workspace-backup-list+ndjson";

export async function readWorkspaceBackupListResponse(response: globalThis.Response): Promise<RustFoundationResponse> {
  const contentType = response.headers.get("content-type") ?? "application/json";
  if (response.status !== 200) {
    return {
      status: response.status,
      contentType,
      body: Buffer.from(await response.arrayBuffer()),
    };
  }

  const mediaType = contentType.split(";", 1)[0]?.trim().toLowerCase();
  if (mediaType !== WORKSPACE_BACKUP_LIST_STREAM_CONTENT_TYPE) {
    throw new Error("Rust workspace backup list response used an unexpected content type");
  }
  const reader = response.body?.getReader();
  if (!reader) throw new Error("Rust workspace backup list stream has no body");

  const decoder = new TextDecoder("utf-8", { fatal: true });
  const lineParts: string[] = [];
  const backups: Record<string, unknown>[] = [];
  const digest = createHash("sha256");
  let ended = false;

  const acceptLine = (line: string) => {
    if (line.length === 0 || ended) throw new Error("Rust workspace backup list stream has an invalid frame sequence");
    const frame = JSON.parse(line) as unknown;
    if (!frame || typeof frame !== "object" || Array.isArray(frame)) {
      throw new Error("Rust workspace backup list stream frame is not an object");
    }
    const record = frame as Record<string, unknown>;
    if (record.type === "backup") {
      if (Object.keys(record).length !== 2
        || !("backup" in record)
        || !record.backup
        || typeof record.backup !== "object"
        || Array.isArray(record.backup)) {
        throw new Error("Rust workspace backup list stream contains an invalid backup frame");
      }
      digest.update(`${line}\n`, "utf8");
      backups.push(record.backup as Record<string, unknown>);
      return;
    }
    if (record.type === "end") {
      if (Object.keys(record).length !== 3
        || typeof record.count !== "number"
        || !Number.isSafeInteger(record.count)
        || record.count !== backups.length
        || typeof record.sha256 !== "string"
        || !/^[a-f0-9]{64}$/.test(record.sha256)
        || digest.digest("hex") !== record.sha256) {
        throw new Error("Rust workspace backup list stream terminal integrity check failed");
      }
      ended = true;
      return;
    }
    throw new Error("Rust workspace backup list stream contains an unknown frame");
  };

  const acceptText = (text: string) => {
    let start = 0;
    for (let index = 0; index < text.length; index += 1) {
      if (text.charCodeAt(index) !== 10) continue;
      lineParts.push(text.slice(start, index));
      acceptLine(lineParts.join(""));
      lineParts.length = 0;
      start = index + 1;
    }
    if (start < text.length) lineParts.push(text.slice(start));
  };

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      acceptText(decoder.decode(value, { stream: true }));
    }
    acceptText(decoder.decode());
    if (lineParts.length > 0 || !ended) {
      throw new Error("Rust workspace backup list stream ended before its complete terminal frame");
    }
    return {
      status: response.status,
      contentType: "application/json",
      body: Buffer.from(JSON.stringify({ backups }), "utf8"),
    };
  } catch (error) {
    await reader.cancel(error).catch(() => undefined);
    throw error;
  }
}
