// ---------------------------------------------------------------------------
// Google Drive is the file host for trip photos & documents.
//
// The OAuth access token comes from the Google sign-in (see AuthContext).
// Firebase does not refresh that token, so it lives ~1h; when Drive answers
// 401 we ask AuthContext to pop the Google dialog again and retry once.
// ---------------------------------------------------------------------------

import { DRIVE_FOLDER_ID } from "@/config";
import { renewDriveToken, requestDriveToken } from "@/api/googleToken";
import { t } from "@/lib/i18n";

const TOKEN_KEY = "pp_drive_token";
const DRIVE_SCOPE = "https://www.googleapis.com/auth/drive.file";

// Google shows the Drive permission as an *optional* checkbox on the consent
// screen (granular permissions). If the user clicks through without ticking it,
// sign-in still succeeds but the access token carries no drive.file scope and
// every Drive call returns 403 "insufficient authentication scopes".
const scopeHelp = () =>
  t(
    "Нет доступа к Google Drive. При входе через Google нужно поставить галочку " +
      '«…просмотр и изменение файлов Google Drive, открытых в этом приложении». ' +
      "Выйдите (значок выхода вверху справа) и войдите снова, отметив эту галочку."
  );

// Ask Google whether a token actually carries the drive.file scope.
export async function tokenGrantsDrive(t) {
  if (!t) return false;
  try {
    const res = await fetch(
      `https://www.googleapis.com/oauth2/v3/tokeninfo?access_token=${encodeURIComponent(t)}`
    );
    if (!res.ok) return false;
    const info = await res.json();
    return (info.scope || "").split(" ").includes(DRIVE_SCOPE);
  } catch {
    return false;
  }
}

const isScopeError = (status, body) =>
  status === 403 && /insufficient (authentication scopes|permission)/i.test(body || "");

let accessToken = null;
let expiresAt = 0;
let reauthorize = null; // async () => newToken, registered by AuthContext

try {
  // Kept across closing and reopening the app (the token lasts an hour and only
  // reaches Drive files this app made), so an upload within the hour does not ask
  // Google for a new one.
  const saved = JSON.parse(localStorage.getItem(TOKEN_KEY) || "null");
  if (saved && saved.token && saved.expiresAt > Date.now()) {
    accessToken = saved.token;
    expiresAt = saved.expiresAt;
  }
} catch {
  /* ignore */
}

export function setDriveToken(token, lifetimeSeconds = 3600) {
  accessToken = token || null;
  expiresAt = token ? Date.now() + (lifetimeSeconds - 120) * 1000 : 0;
  try {
    if (token) {
      localStorage.setItem(TOKEN_KEY, JSON.stringify({ token, expiresAt }));
    } else {
      localStorage.removeItem(TOKEN_KEY);
    }
  } catch {
    /* ignore */
  }
}

export function registerReauthorize(fn) {
  reauthorize = fn;
}

export function hasDriveAccess() {
  return !!accessToken && expiresAt > Date.now();
}

// True while the token is gone or close enough to expiry that the next upload
// would trip over it. AuthContext renews on this, well before it runs out.
export function driveTokenStale(marginMs = 10 * 60 * 1000) {
  return !accessToken || expiresAt - marginMs <= Date.now();
}

// Mint a fresh token in the background. Returns it, or null when Google wants
// to show the dialog after all.
export async function renewSilently() {
  const renewed = await renewDriveToken();
  if (!renewed?.access_token) {
    noteSilentRenewal(false);
    return null;
  }
  noteSilentRenewal(true);
  setDriveToken(renewed.access_token, renewed.expires_in || 3600);
  return renewed.access_token;
}

// Drive access from a tap: Google's consent window if it has to be (the Drive
// permission is only asked for here, when it is needed — not at every sign-in).
// Resolves { token } or { token: null, noScope: true } when the window was
// answered without ticking the Drive box.
export async function requestDriveAccess(hint) {
  const response = await requestDriveToken(hint);
  if (!response?.access_token) return { token: null };
  if (response.scope && !response.scope.split(" ").includes(DRIVE_SCOPE)) {
    return { token: null, noScope: true };
  }
  noteSilentRenewal(true);
  setDriveToken(response.access_token, response.expires_in || 3600);
  return { token: response.access_token };
}

// Whether "silent" renewal has ever worked on this device. It is not silent
// everywhere: where Google has no session to reuse (other browser profile,
// blocked cookies, consent not given yet) it opens a Google window instead.
// The app tries it in the background on open only until it fails once, so a
// device where it does not work is never greeted by a Google window on start.
// Uploads and exports still try it on demand (AuthContext.ensureDriveAccess).
const SILENT_KEY = "pp_silent_renewal";

function noteSilentRenewal(worked) {
  try {
    localStorage.setItem(SILENT_KEY, worked ? "ok" : "failed");
  } catch {
    /* ignore */
  }
}

export function backgroundRenewalAllowed() {
  try {
    return localStorage.getItem(SILENT_KEY) !== "failed";
  } catch {
    return true;
  }
}

async function token() {
  if (accessToken && expiresAt > Date.now()) return accessToken;
  const renewed = await renewSilently();
  if (renewed) return renewed;
  if (!reauthorize) throw new Error("Drive access is not available");
  const fresh = await reauthorize();
  if (!fresh) {
    throw new Error(
      t("Доступ к Google Drive не подтверждён. Нажмите ещё раз и в окне Google разрешите доступ, отметив галочку Drive.")
    );
  }
  return fresh;
}

async function driveFetch(url, options = {}, retry = true) {
  const t = await token();
  const res = await fetch(url, {
    ...options,
    headers: { ...(options.headers || {}), Authorization: `Bearer ${t}` },
  });
  if (res.status === 401 && retry) {
    const quiet = await renewSilently();
    if (quiet) return driveFetch(url, options, false);
  }
  if ((res.status === 401 || res.status === 403) && retry && reauthorize) {
    const fresh = await reauthorize();
    if (fresh && (res.status === 401 || (await tokenGrantsDrive(fresh)))) {
      return driveFetch(url, options, false);
    }
  }
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    if (isScopeError(res.status, body)) throw new Error(scopeHelp());
    throw new Error(`Drive ${res.status}: ${body.slice(0, 200)}`);
  }
  return res;
}

// For work nobody asked for (moving files, sharing folders): never opens a Google
// window — without a live token it throws, and a 401 is not retried.
async function quietFetch(url, options = {}) {
  if (!hasDriveAccess()) throw new Error("Drive token not available");
  return driveFetch(url, options, false);
}

const sharedRoot = () =>
  DRIVE_FOLDER_ID && DRIVE_FOLDER_ID !== "REPLACE_ME" ? DRIVE_FOLDER_ID : null;

const FILES = "https://www.googleapis.com/drive/v3/files";

// A trip's folder inside the shared one. Returns the folder id.
export async function createDriveFolder(name, { quiet = false } = {}) {
  const res = await (quiet ? quietFetch : driveFetch)(`${FILES}?fields=id`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      name,
      mimeType: "application/vnd.google-apps.folder",
      parents: sharedRoot() ? [sharedRoot()] : undefined,
    }),
  });
  return (await res.json()).id;
}

// Rename a folder and/or switch "limited access" on or off. With it on, the
// folder no longer inherits the shared folder's members: they still see it, greyed
// out, but only its owner and people added to it directly can open it. Only the
// folder's owner may switch it.
export async function updateDriveFolder(id, { name, limited }) {
  const body = {};
  if (name !== undefined) body.name = name;
  if (limited !== undefined) body.inheritedPermissionsDisabled = limited;
  await quietFetch(`${FILES}/${id}?fields=id`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

// Let one person into a limited-access folder (as an editor, so they can upload
// into it), without Google's notification e-mail. Returns the permission id.
export async function shareDriveFolder(id, email) {
  const res = await quietFetch(
    `${FILES}/${id}/permissions?sendNotificationEmail=false&fields=id`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ role: "writer", type: "user", emailAddress: email }),
    }
  );
  return (await res.json()).id;
}

export async function unshareDriveFolder(id, permissionId) {
  await quietFetch(`${FILES}/${id}/permissions/${permissionId}`, { method: "DELETE" });
}

// Move a file into a folder. Drive only lets this account do it for files it can
// reach (drive.file: ones it uploaded through this app) — anything else throws.
export async function moveDriveFile(fileId, folderId) {
  const res = await quietFetch(`${FILES}/${fileId}?fields=parents`);
  const { parents = [] } = await res.json();
  if (parents.includes(folderId) && parents.length === 1) return;
  const remove = parents.filter((p) => p !== folderId).join(",");
  await quietFetch(
    `${FILES}/${fileId}?addParents=${folderId}` +
      (remove ? `&removeParents=${remove}` : "") +
      "&fields=id",
    { method: "PATCH" }
  );
}

// Upload a File/Blob into the shared folder (or the trip's folder inside it) and
// make it viewable by anyone with the link (so the other parent's browser can
// render the thumbnail). Returns the Drive file id.
export async function uploadToDrive(file, { name, folderId } = {}) {
  const parent = folderId || sharedRoot();
  const metadata = {
    name: name || file.name || `photo-${Date.now()}`,
    parents: parent ? [parent] : undefined,
  };

  // multipart/related body (the form the Drive v3 multipart upload expects):
  // part 1 = JSON metadata, part 2 = the raw file bytes.
  const boundary = `pp${Date.now()}${Math.random().toString(16).slice(2)}`;
  const head =
    `--${boundary}\r\n` +
    `Content-Type: application/json; charset=UTF-8\r\n\r\n` +
    `${JSON.stringify(metadata)}\r\n` +
    `--${boundary}\r\n` +
    `Content-Type: ${file.type || "application/octet-stream"}\r\n\r\n`;
  const tail = `\r\n--${boundary}--`;
  const body = new Blob([head, file, tail], { type: `multipart/related; boundary=${boundary}` });

  const res = await driveFetch(
    "https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id",
    {
      method: "POST",
      headers: { "Content-Type": `multipart/related; boundary=${boundary}` },
      body,
    }
  );
  const { id } = await res.json();

  // Best-effort: link-sharing so the co-traveller can see the image.
  await driveFetch(`https://www.googleapis.com/drive/v3/files/${id}/permissions`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ role: "reader", type: "anyone" }),
  }).catch(() => {});

  return id;
}

// Create — or, given fileId, overwrite in place — a native Google Doc built
// from an HTML string (Drive converts it). The id, and so the link, stays the
// same across updates: that is what lets NotebookLM re-sync the source.
// drive.file only lets an account change files this app created for it, so when
// the old doc is out of reach (made by someone else, or deleted) a new one is
// created instead. Returns { id, url, created }.
export async function saveGoogleDoc({ fileId, name, html, folderId }) {
  const boundary = `pp${Date.now()}${Math.random().toString(16).slice(2)}`;
  const multipart = (metadata) =>
    new Blob(
      [
        `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n` +
          `${JSON.stringify(metadata)}\r\n` +
          `--${boundary}\r\nContent-Type: text/html; charset=UTF-8\r\n\r\n`,
        html,
        `\r\n--${boundary}--`,
      ],
      { type: `multipart/related; boundary=${boundary}` }
    );
  const headers = { "Content-Type": `multipart/related; boundary=${boundary}` };
  const docUrl = (id) => `https://docs.google.com/document/d/${id}/edit`;

  if (fileId) {
    try {
      await driveFetch(
        `https://www.googleapis.com/upload/drive/v3/files/${fileId}?uploadType=multipart&fields=id`,
        { method: "PATCH", headers, body: multipart({ name }) }
      );
      return { id: fileId, url: docUrl(fileId), created: false };
    } catch (err) {
      if (!/Drive (403|404)/.test(err.message)) throw err;
    }
  }

  const res = await driveFetch(
    "https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id",
    {
      method: "POST",
      headers,
      body: multipart({
        name,
        mimeType: "application/vnd.google-apps.document",
        parents: folderId || sharedRoot() ? [folderId || sharedRoot()] : undefined,
      }),
    }
  );
  const { id } = await res.json();
  await driveFetch(`https://www.googleapis.com/drive/v3/files/${id}/permissions`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ role: "reader", type: "anyone" }),
  }).catch(() => {});
  return { id, url: docUrl(id), created: true };
}

export async function deleteFromDrive(fileId) {
  if (!fileId) return;
  await driveFetch(`https://www.googleapis.com/drive/v3/files/${fileId}`, {
    method: "DELETE",
  }).catch(() => {});
}

// Public image endpoint for link-shared files (PDFs come back as a rendered
// first page). Unlike drive.google.com/thumbnail it answers CORS requests, so
// the service worker can see a failed image and refuse to cache it — a photo
// fetched straight after upload, before Google has a thumbnail, fails.
export function driveImageUrl(fileId, size = 1200) {
  return `https://lh3.googleusercontent.com/d/${fileId}=w${size}`;
}

// A file's bytes, with the token this device already has (never opens a Google
// window). drive.file reaches only files this account uploaded through the app.
export async function downloadDriveFile(fileId) {
  const res = await quietFetch(`${FILES}/${fileId}?alt=media`);
  return res.blob();
}

export function driveViewUrl(fileId) {
  return `https://drive.google.com/file/d/${fileId}/view`;
}
