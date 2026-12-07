/**
 * Share-by-URL — encode the active project into a gzipped base64url blob
 * that can be pasted into the location hash. The hash stays client-side
 * (never transmitted to the server). Receivers hit the same origin with
 * `#share=<blob>` and get a confirm dialog to import it as a new project.
 *
 * Size cap: 2 MB raw manifest to keep URLs under typical browser limits
 * (Chrome: ~2 MB for location.hash; most paste targets tolerate this).
 * Gzip shrinks typical Strudel projects ~4-8x.
 *
 * #2248 — the short form, `/s/<id>#<key>`, carries the same gzipped manifest,
 * sealed with a key that stays in the link and stored by id (see shareCrypto.ts).
 * Copy Private Link tries it first and falls back to the long link.
 */
import {
  listWorkspaceFiles,
  getFolderOrder,
  getSubfolderOrder,
  createProject,
  touchProject,
  switchProject,
  resetFileStore,
  createWorkspaceFile,
  setFolderOrder,
  setSubfolderOrder,
  withStructBatch,
  type ProjectMeta,
  type WorkspaceLanguage,
} from "@stave/editor";

import { placeImport, SHARED_DIR, type Placement } from "./importPlacement";
import { withoutAutoOpen } from "./quietAdds";
import { showPrompt } from "./dialogs/host";
import { addPrivateLink } from "./gallery/localShares";
import { currentGallerySession } from "./gallery/session";
import { turnstileSiteKey } from "./gallery/TurnstileWidget";
import { SHARE_LINK_NAME_HEADER, TURNSTILE_HEADER } from "./gallery/types";
import { fromBase64Url, MAX_SEALED_BYTES, openShare, parseShortShare, sealShare, toBase64Url } from "./shareCrypto";

export const SHARE_HASH_PREFIX = "#share=";
const MAX_RAW_BYTES = 2 * 1024 * 1024;

export interface ShareManifest {
  schemaVersion: 1;
  project: { name: string; sharedAt: number };
  files: Array<{ id: string; path: string; language: string; content: string }>;
  fileOrder: Record<string, string[]>;
  subfolderOrder: Record<string, string[]>;
}

async function gzip(bytes: Uint8Array): Promise<Uint8Array> {
  // CompressionStream is available in every modern browser (Safari 16.4+).
  const cs = new CompressionStream("gzip");
  const writer = cs.writable.getWriter();
  void writer.write(bytes as unknown as BufferSource);
  void writer.close();
  const reader = cs.readable.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) { chunks.push(value); total += value.byteLength; }
  }
  const merged = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) { merged.set(c, off); off += c.byteLength; }
  return merged;
}

async function gunzip(bytes: Uint8Array): Promise<Uint8Array> {
  const ds = new DecompressionStream("gzip");
  const writer = ds.writable.getWriter();
  void writer.write(bytes as unknown as BufferSource);
  void writer.close();
  const reader = ds.readable.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) { chunks.push(value); total += value.byteLength; }
  }
  const merged = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) { merged.set(c, off); off += c.byteLength; }
  return merged;
}

/** The active project's manifest. Also the payload of a gallery entry (#2306). */
export function collectManifest(project: ProjectMeta): ShareManifest {
  const files = listWorkspaceFiles();

  const folderPaths = new Set<string>([""]);
  for (const f of files) {
    const i = f.path.lastIndexOf("/");
    folderPaths.add(i < 0 ? "" : f.path.slice(0, i));
  }
  const fileOrder: Record<string, string[]> = {};
  const subfolderOrder: Record<string, string[]> = {};
  const parentPaths = new Set<string>([""]);
  for (const fp of folderPaths) {
    const order = getFolderOrder(fp);
    if (order.length > 0) fileOrder[fp] = order;
    if (!fp) continue;
    const i = fp.lastIndexOf("/");
    parentPaths.add(i < 0 ? "" : fp.slice(0, i));
  }
  for (const pp of parentPaths) {
    const order = getSubfolderOrder(pp);
    if (order.length > 0) subfolderOrder[pp] = order;
  }

  return {
    schemaVersion: 1,
    project: { name: project.name, sharedAt: Date.now() },
    files: files.map((f) => ({
      id: f.id, path: f.path, language: f.language, content: f.content,
    })),
    fileOrder,
    subfolderOrder,
  };
}

/**
 * Build a share URL for the current project. Returns a full URL the
 * receiver can open; the compressed payload lives in the URL fragment,
 * so the server never sees it.
 */
export async function buildShareUrl(project: ProjectMeta): Promise<string> {
  const encoded = toBase64Url(await packProject(project));
  return `${window.location.origin}${appPath()}${SHARE_HASH_PREFIX}${encoded}`;
}

/** The project's manifest, gzipped. Throws past the 2 MB cap. */
async function packProject(project: ProjectMeta): Promise<Uint8Array> {
  const raw = new TextEncoder().encode(JSON.stringify(collectManifest(project)));
  if (raw.byteLength > MAX_RAW_BYTES) {
    throw new Error(
      `Project too large to share via URL (${(raw.byteLength / 1024).toFixed(0)}KB > 2MB). Export the project instead.`,
    );
  }
  return gzip(raw);
}

/**
 * The page the app lives on. A short link's `/s/<id>` is an address for one shared
 * project, not a place to build links from or return to.
 */
function appPath(): string {
  const { pathname } = window.location;
  return parseShortShare(pathname, "") ? "/" : pathname;
}

/** #2250 — `Error.name` when the store refused because of the per-visitor limit. */
export const SHARE_RATE_LIMITED = "ShareRateLimited";
/** #2364 — `Error.name` when the server refused the "are you human" check. */
export const SHARE_CHECK_REFUSED = "ShareCheckRefused";
/** #2364 — `Error.name` when the person closed the check: no link, and nothing to say. */
export const SHARE_CHECK_CANCELLED = "ShareCheckCancelled";
/** #2364 — `Error.name` when the person chose the long link over the check. */
export const SHARE_CHECK_SKIPPED = "ShareCheckSkipped";

/** #2364 — what the check in front of a short link answered: a token good for one send, or no token. */
export type ShareCheckAnswer = { token: string } | { skip: "cancel" | "long" };

async function tokenFrom(askCheck: () => Promise<ShareCheckAnswer>): Promise<string> {
  const answer = await askCheck();
  if ("token" in answer) return answer.token;
  const err = new Error("no short link without the check");
  err.name = answer.skip === "cancel" ? SHARE_CHECK_CANCELLED : SHARE_CHECK_SKIPPED;
  throw err;
}

/**
 * #2248 — a short link, `/s/<id>#<key>`. The project is sealed here with a fresh
 * key and only the sealed bytes are uploaded; the key stays in the link's `#` part,
 * which browsers never send. Throws when the store can't take it (offline, not set
 * up, too large) — the caller falls back to the long link.
 *
 * #2364 — on a site with the "are you human" check, `askCheck` is asked for a token
 * unless this page knows it is signed in. Still loading, or a failed lookup, counts
 * as not knowing. The server has the last word: if it reads no session after all
 * (the cookie ran out), it refuses and the check is asked for then. A token goes
 * out with one request, whatever that request's answer.
 */
export async function buildShortShareUrl(
  project: ProjectMeta,
  askCheck: () => Promise<ShareCheckAnswer>,
): Promise<string> {
  const { sealed, key } = await sealShare(await packProject(project));
  // The server would refuse this size too, but only after the person passed the check.
  if (sealed.byteLength > MAX_SEALED_BYTES) throw new Error("project too large for a short link");
  // #2321 — signed in, the link is also listed on the account (by its project
  // name) so My shares can show and revoke it on every device. #2329 — the key
  // never leaves this browser, signed in or not: only this browser's own list
  // (addPrivateLink below) can copy the link again.
  const session = currentGallerySession();
  const accountAuthorId = session.status === "ready" ? (session.session.user?.authorId ?? null) : null;
  const headers: Record<string, string> = { "Content-Type": "application/octet-stream" };
  if (accountAuthorId) {
    headers[SHARE_LINK_NAME_HEADER] = encodeURIComponent(project.name);
  }
  const send = (token: string | null) =>
    fetch("/api/share", {
      method: "POST",
      headers: token ? { ...headers, [TURNSTILE_HEADER]: token } : headers,
      body: sealed as BodyInit,
    });
  const checkHere = !!turnstileSiteKey();
  const checkFirst = checkHere && !accountAuthorId;
  let res = await send(checkFirst ? await tokenFrom(askCheck) : null);
  if (res.status === 403 && checkHere && !checkFirst) res = await send(await tokenFrom(askCheck));
  if (res.status === 403) {
    const err = new Error("the \"are you human\" check didn't pass");
    err.name = SHARE_CHECK_REFUSED;
    throw err;
  }
  if (res.status === 429) {
    // #2250 — the site's firewall caps short links per visitor. Named, so Copy
    // Share Link can say why it copied the long link instead.
    const err = new Error("too many short links from here in the last few minutes");
    err.name = SHARE_RATE_LIMITED;
    throw err;
  }
  if (!res.ok) throw new Error(`the share store answered ${res.status}`);
  const { id, manageToken, onAccount } = (await res.json()) as { id: string; manageToken?: string; onAccount?: boolean };
  const url = `${window.location.origin}/s/${id}#${key}`;
  // #2311 — remember it, so My shares can copy it again or revoke it. #2320 —
  // already on the account: marked so the claim doesn't send it again.
  if (manageToken) {
    try {
      addPrivateLink({
        id,
        url,
        projectName: project.name,
        createdAt: Date.now(),
        manageToken,
        ...(onAccount && accountAuthorId ? { claimedBy: accountAuthorId } : {}),
      });
    } catch (err) {
      console.warn("[stave] couldn't remember the share link:", err);
    }
  }
  return url;
}

/**
 * #2364 — copy a link that may have taken a while to make. Some browsers only let
 * a page write to the clipboard just after a click, and the upload (or the check)
 * can outlast that. So when the write is refused, show the link with a Copy button:
 * pressing it is a fresh click. False when the person closed that instead.
 */
export async function copyLink(url: string): Promise<boolean> {
  let description = "Your browser wants one more click before it copies this.";
  for (;;) {
    try {
      await navigator.clipboard.writeText(url);
      return true;
    } catch (err) {
      console.warn("[stave] the clipboard refused the link:", err);
    }
    const again = await showPrompt({ title: "Your link is ready", description, initialValue: url, confirmLabel: "Copy" });
    if (again === null) return false;
    description = "Your browser won't let Stave copy this. Select it and copy it yourself.";
  }
}

/**
 * Decode a share payload (base64url-gzip-json). Returns the raw manifest
 * for the caller to confirm + apply. Throws on malformed input.
 */
export async function decodeSharePayload(encoded: string): Promise<ShareManifest> {
  return unpackManifest(fromBase64Url(encoded));
}

async function unpackManifest(zipped: Uint8Array): Promise<ShareManifest> {
  const raw = await gunzip(zipped);
  const json = new TextDecoder().decode(raw);
  const manifest = JSON.parse(json) as ShareManifest;
  if (manifest.schemaVersion !== 1) {
    throw new Error(`Unsupported share schema (${manifest.schemaVersion})`);
  }
  return manifest;
}

/**
 * Apply a decoded share manifest as a new project. Creates + switches
 * to the new project and seeds all files + orders in one struct batch.
 */
export async function applyShareManifest(manifest: ShareManifest): Promise<ProjectMeta> {
  const name = `${manifest.project.name} (shared)`;
  const meta = await createProject(name);
  resetFileStore();
  await switchProject(meta.id);
  await touchProject(meta.id);

  withStructBatch(() => {
    for (const f of manifest.files) {
      createWorkspaceFile(f.id, f.path, f.content, f.language as WorkspaceLanguage);
    }
    for (const [folder, ids] of Object.entries(manifest.fileOrder)) {
      setFolderOrder(folder, ids);
    }
    for (const [parent, names] of Object.entries(manifest.subfolderOrder)) {
      setSubfolderOrder(parent, names);
    }
  });

  return meta;
}

/**
 * Apply a decoded share manifest INTO the project that is open (#2671, the
 * opt-in "Add to this project" path). The share's files go under
 * `shared/<when it was shared>/`, keeping names, subfolders and order, in one
 * struct batch (one undo step). Returns where they went and which file to open.
 *
 * ⚠ Every file gets a NEW id (`placeImport`): `createWorkspaceFile` overwrites a
 * file with the same id, and a share of your own project carries your files'
 * ids — reusing them would silently replace the files it was made from.
 *
 * The files do not each open a tab (`withoutAutoOpen`); the caller opens
 * `placed.open`. Nothing is removed, so unlike the new-project path this leaves
 * the open project's own files untouched and risks no unsaved loss.
 */
export function addShareToOpenProject(manifest: ShareManifest): Placement {
  const placed = placeImport(
    {
      sharedAt: manifest.project.sharedAt,
      files: manifest.files,
      fileOrder: manifest.fileOrder,
      subfolderOrder: manifest.subfolderOrder,
    },
    listWorkspaceFiles().map((f) => f.path),
    getSubfolderOrder(SHARED_DIR),
    () => crypto.randomUUID(),
  );

  withoutAutoOpen(() =>
    withStructBatch(() => {
      for (const f of placed.files) {
        createWorkspaceFile(f.id, f.path, f.content, f.language as WorkspaceLanguage);
      }
      for (const [folder, ids] of Object.entries(placed.fileOrder)) {
        setFolderOrder(folder, ids);
      }
      for (const [parent, names] of Object.entries(placed.subfolderOrder)) {
        setSubfolderOrder(parent, names);
      }
    }),
  );

  return placed;
}

/**
 * Read a `#share=` fragment from the current URL. Returns the encoded
 * payload or null. Does NOT consume the fragment — caller should clear
 * it after the import confirmation completes.
 */
export function readShareFragment(): string | null {
  if (typeof window === "undefined") return null;
  const hash = window.location.hash || "";
  if (!hash.startsWith(SHARE_HASH_PREFIX)) return null;
  return hash.slice(SHARE_HASH_PREFIX.length);
}

/** A share the page was opened with: a long `#share=` link or a short `/s/<id>` one. */
export type IncomingShare =
  | { kind: "long"; encoded: string }
  | { kind: "short"; id: string; key: string | null };

export function readIncomingShare(): IncomingShare | null {
  if (typeof window === "undefined") return null;
  const short = parseShortShare(window.location.pathname, window.location.hash);
  if (short) return { kind: "short", ...short };
  const encoded = readShareFragment();
  return encoded ? { kind: "long", encoded } : null;
}

/** Fetch (for a short link) and decode a share. Throws a reason a person can act on. */
export async function loadIncomingShare(share: IncomingShare): Promise<ShareManifest> {
  if (share.kind === "long") return decodeSharePayload(share.encoded);
  if (!share.key) throw new Error("the link is missing its key; copy the whole link, including the part after #");
  const res = await fetch(`/api/share/${share.id}`);
  if (res.status === 404) throw new Error("this share link wasn't found");
  if (res.status === 503) throw new Error("short links aren't set up on this site");
  if (!res.ok) throw new Error(`the share store answered ${res.status}`);
  const sealed = new Uint8Array(await res.arrayBuffer());
  return unpackManifest(await openShare(sealed, share.key));
}

/** Clear the share from the URL without reloading (a short link goes back to the app's page). */
export function clearShareFragment(): void {
  if (typeof window === "undefined") return;
  const { origin, search } = window.location;
  window.history.replaceState(null, "", `${origin}${appPath()}${search}`);
}
