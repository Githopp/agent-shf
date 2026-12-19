/**
 * Saved conversations on disk: ash keeps each conversation (its whole quest
 * tree) so a later run can list and resume it. One file per conversation
 * under <CONFIG_DIR>/conversations/<folder-hash>/<id>.json, plus a small
 * index.json per folder so a listing never parses the full trees. Everything
 * is private (directories 0700, files 0600) and written atomically (temp
 * file + rename). Files are kept forever; a file that cannot be read is left
 * out of listings, never deleted, and a missing or broken index is rebuilt
 * from the files — never fatal.
 */
import { createHash, randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { CONFIG_DIR } from "../core/settings.js";
import type { QuestTreeJson } from "./quests.js";

/** One row of agent:get-conversations: the small metadata a listing shows. */
export interface ConversationInfo {
  id: string;
  key?: string;
  createdAt: number;
  updatedAt: number;
  firstPrompt: string;
  prompts: number;
  sidequests: number;
}

/** One saved conversation file: the metadata plus the whole quest tree. */
export interface SavedConversation extends ConversationInfo {
  version: 1;
  folder: string;
  tree: QuestTreeJson;
}

const INDEX_FILE = "index.json";
/** A listing shows at most this many, newest first. */
const DEFAULT_LIMIT = 30;

/** The directory a folder's saved conversations live in: a hash of the
 *  folder path, so the layout never names the folder itself. */
export function conversationsDir(folder: string): string {
  const hash = createHash("sha256").update(path.resolve(folder)).digest("hex").slice(0, 32);
  return path.join(CONFIG_DIR, "conversations", hash);
}

/** Ids come over the bus; keep them inside the folder (no separators, and
 *  not the index file's name). */
function isSafeId(id: string): boolean {
  return /^[A-Za-z0-9._-]+$/.test(id) && id !== "index";
}

function safeId(id: string): string {
  if (!isSafeId(id)) throw new Error(`Invalid conversation id: ${id}`);
  return id;
}

/** Write a file atomically: a temp file in the same directory, then rename. */
function writeAtomic(file: string, text: string): void {
  const tmp = path.join(
    path.dirname(file),
    `.${path.basename(file)}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`,
  );
  fs.writeFileSync(tmp, text, { mode: 0o600 });
  fs.renameSync(tmp, file);
  fs.chmodSync(file, 0o600);
}

function ensurePrivateDir(dir: string): void {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.chmodSync(dir, 0o700);
}

function isInfo(value: unknown): value is ConversationInfo {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.id === "string" &&
    isSafeId(v.id) &&
    (v.key === undefined || typeof v.key === "string") &&
    typeof v.createdAt === "number" &&
    typeof v.updatedAt === "number" &&
    typeof v.firstPrompt === "string" &&
    typeof v.prompts === "number" &&
    typeof v.sidequests === "number"
  );
}

function infoOf(record: SavedConversation): ConversationInfo {
  return {
    id: record.id,
    ...(record.key !== undefined ? { key: record.key } : {}),
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    firstPrompt: record.firstPrompt,
    prompts: record.prompts,
    sidequests: record.sidequests,
  };
}

/** The index as stored, or null when missing or broken. */
function readIndex(dir: string): ConversationInfo[] | null {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(dir, INDEX_FILE), "utf-8")) as {
      version?: unknown;
      conversations?: unknown;
    };
    if (raw?.version !== 1 || !Array.isArray(raw.conversations)) return null;
    return raw.conversations.filter(isInfo);
  } catch {
    return null;
  }
}

function writeIndex(dir: string, conversations: ConversationInfo[]): void {
  writeAtomic(path.join(dir, INDEX_FILE), JSON.stringify({ version: 1, conversations }));
}

/** The conversation ids with a file in dir (the index file excepted). */
function conversationIds(dir: string): string[] {
  return fs
    .readdirSync(dir)
    .filter((name) => name.endsWith(".json") && name !== INDEX_FILE)
    .map((name) => name.slice(0, -".json".length));
}

/** A file's metadata, parsed from the full conversation file; null when the
 *  file cannot be read or parsed. */
function readInfoFile(dir: string, id: string): ConversationInfo | null {
  if (!isSafeId(id)) return null;
  try {
    const record = JSON.parse(fs.readFileSync(path.join(dir, `${id}.json`), "utf-8")) as SavedConversation;
    if (record?.version !== 1 || record.id !== id || !isInfo(record)) return null;
    return infoOf(record);
  } catch {
    return null;
  }
}

/** Every conversation file's metadata — the rebuild path for a missing or
 *  broken index. Unreadable files are left out, never deleted. */
function scanInfos(dir: string): ConversationInfo[] {
  const out: ConversationInfo[] = [];
  for (const id of conversationIds(dir)) {
    const info = readInfoFile(dir, id);
    if (info) out.push(info);
  }
  return out;
}

function readable(file: string): boolean {
  try {
    fs.accessSync(file, fs.constants.R_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Save a conversation: its file, then the folder's small index. The index is
 * a cache — a failed index write never fails the save, and the next listing
 * rebuilds it from the files.
 */
export function saveConversation(record: SavedConversation): void {
  const dir = conversationsDir(record.folder);
  ensurePrivateDir(path.dirname(dir));
  ensurePrivateDir(dir);
  writeAtomic(path.join(dir, `${safeId(record.id)}.json`), JSON.stringify(record));
  try {
    const index = readIndex(dir) ?? scanInfos(dir);
    const entry = infoOf(record);
    const at = index.findIndex((c) => c.id === record.id);
    if (at >= 0) index[at] = entry;
    else index.push(entry);
    writeIndex(dir, index);
  } catch {
    // The conversation file is saved; the listing repairs the index itself.
  }
}

/**
 * The saved conversations of `folder`, newest updatedAt first, at most
 * `limit` (30 by default). With `key`, only the conversations that key
 * started; `exclude` leaves one id out (the conversation open in the
 * caller). A listing reads the small index, never the full trees; files the
 * index does not cover are read once, and a file that cannot be read is left
 * out, not deleted.
 */
export function listConversations(
  folder: string,
  options: { key?: string; limit?: number; exclude?: string } = {},
): ConversationInfo[] {
  const dir = conversationsDir(folder);
  let ids: string[];
  try {
    ids = conversationIds(dir);
  } catch {
    return []; // no folder directory, no conversations
  }
  const present = new Set(ids);
  const byId = new Map<string, ConversationInfo>();
  const index = readIndex(dir);
  let changed = index === null;
  if (index) {
    for (const info of index) {
      if (!present.has(info.id) || !readable(path.join(dir, `${info.id}.json`))) {
        changed = true;
        continue;
      }
      byId.set(info.id, info);
    }
  }
  for (const id of ids) {
    if (byId.has(id)) continue;
    changed = true;
    const info = readInfoFile(dir, id);
    if (info) byId.set(id, info);
  }
  if (changed) {
    try {
      writeIndex(dir, [...byId.values()]);
    } catch {
      // A listing never fails over its index.
    }
  }
  let out = [...byId.values()];
  if (options.key !== undefined) out = out.filter((c) => c.key === options.key);
  if (options.exclude !== undefined) out = out.filter((c) => c.id !== options.exclude);
  out.sort((a, b) => b.updatedAt - a.updatedAt);
  return out.slice(0, options.limit ?? DEFAULT_LIMIT);
}

/** Load one saved conversation. Throws when the file cannot be read, parsed
 *  or makes no sense — the caller shows the error and changes nothing. */
export function loadConversation(folder: string, id: string): SavedConversation {
  const file = path.join(conversationsDir(folder), `${safeId(id)}.json`);
  let record: SavedConversation;
  try {
    record = JSON.parse(fs.readFileSync(file, "utf-8")) as SavedConversation;
  } catch (e) {
    throw new Error(`Cannot read the saved conversation: ${e instanceof Error ? e.message : String(e)}`);
  }
  if (
    record?.version !== 1 ||
    record.id !== id ||
    typeof record.folder !== "string" ||
    !isInfo(record) ||
    typeof record.tree !== "object" ||
    record.tree === null
  ) {
    throw new Error("Unsupported saved conversation file");
  }
  return record;
}
