import {
  calculateBucketListAge,
  dateFromString_,
  normalizedHeadersOf_,
  parse,
  projectBucketListRows,
  safeTrim,
} from "./bucketListReadModel.js";

const SPREADSHEET_ID = "1-ZPznr_lJfNU5tDBVuSEdcDigs1BC4Uu4LwkUL0bWEk";
// Define the birth date in a way that is interpreted as Japan Standard Time (JST).
// Using T00:00:00+09:00 ensures it's treated as the start of the day in JST.
const BIRTH_DATE = new Date("1979-09-02T00:00:00+09:00");

// Keep the entry-point signatures for existing callers and supply the
// current time and owner birth date at the Apps Script boundary.
export function calculateAge(birthDate, nowDate) {
  return calculateBucketListAge(birthDate, nowDate);
}

export function convertSheetDataToObjects(data) {
  return projectBucketListRows(data, BIRTH_DATE, new Date());
}

/**
 * Creates a JSON error response.
 * @param {string} message - The error message.
 * @param {number} statusCode - The HTTP status code.
 * @returns {GoogleAppsScript.Content.TextOutput} The JSON error output.
 */
function createErrorResponse(message, statusCode) {
  const errorObject = {
    error: {
      code: statusCode,
      message: message,
    },
  };
  // Use MimeType.TEXT as MimeType.JSON may not be available.
  // setHeader is also not reliably available on TextOutput.
  return ContentService.createTextOutput(JSON.stringify(errorObject)).setMimeType(
    ContentService.MimeType.TEXT
  );
}

function createJsonResponse(data) {
  return ContentService.createTextOutput(JSON.stringify(data)).setMimeType(
    ContentService.MimeType.TEXT
  );
}

// --- Script properties & environment separation ---
// When the SPREADSHEET_ID script property is set, it wins over the built-in
// production ID above, so a standalone staging project can serve a dummy
// copy of the spreadsheet (same scheme as health-gas).

const getScriptProperties_ = () => {
  if (typeof PropertiesService === "undefined" || !PropertiesService.getScriptProperties) {
    return null;
  }
  return PropertiesService.getScriptProperties();
};

const getScriptProperty_ = (key) => {
  const properties = getScriptProperties_();
  if (!properties || !properties.getProperty) {
    return "";
  }
  return properties.getProperty(key) || "";
};

const getSpreadsheet_ = () =>
  SpreadsheetApp.openById(getScriptProperty_("SPREADSHEET_ID") || SPREADSHEET_ID);

// --- Authentication (same scheme as health-gas / asset-gas) ---
// Script Properties required:
//   AVAILABLE_GMAILS: comma-separated emails allowed to use the app
//   GOOGLE_OAUTH_CLIENT_ID: OAuth client ID used to verify ID tokens
//   URLFETCH_STATS_TOKEN: dedicated stats-only token for
//     action=urlfetch_stats (see hasUrlFetchStatsToken_ below)

const extractIdToken_ = (e) => {
  const headers = (e && e.headers) || {};
  const auth = headers.Authorization || headers.authorization || "";
  const bearerMatch = String(auth).match(/^Bearer\s+(.+)$/i);
  if (bearerMatch) {
    return bearerMatch[1];
  }
  return (e && e.parameter && e.parameter.id_token) || "";
};

const getAllowedEmails_ = () =>
  getScriptProperty_("AVAILABLE_GMAILS")
    .split(",")
    .map((value) => value.trim().toLowerCase())
    .filter(Boolean);

const verifyGoogleIdTokenOrThrow_ = (idToken) => {
  if (!idToken) {
    throw new Error("missing id token");
  }
  const oauthClientId = getScriptProperty_("GOOGLE_OAUTH_CLIENT_ID");
  if (!oauthClientId) {
    throw new Error("missing GOOGLE_OAUTH_CLIENT_ID");
  }
  const response = meteredFetch_(
    `https://oauth2.googleapis.com/tokeninfo?id_token=${encodeURIComponent(idToken)}`,
    { muteHttpExceptions: true }
  );
  if (response.getResponseCode() !== 200) {
    throw new Error("token verification failed");
  }
  const payload = JSON.parse(response.getContentText());
  const validIssuer =
    payload.iss === "accounts.google.com" || payload.iss === "https://accounts.google.com";
  if (!validIssuer) {
    throw new Error("invalid iss");
  }
  if (payload.aud !== oauthClientId) {
    throw new Error("invalid aud");
  }
  const expSeconds = Number(payload.exp || 0);
  const nowSeconds = Math.floor(Date.now() / 1000);
  if (!Number.isFinite(expSeconds) || expSeconds <= nowSeconds) {
    throw new Error("token expired");
  }
  const emailVerified = payload.email_verified === true || payload.email_verified === "true";
  if (!emailVerified) {
    throw new Error("email not verified");
  }
  const email = String(payload.email || "").toLowerCase();
  if (!email) {
    throw new Error("missing email");
  }
  if (!getAllowedEmails_().includes(email)) {
    throw new Error("forbidden email");
  }
  return { email, sub: payload.sub };
};

// --- Temporary share sessions ---
// A logged-in owner can issue a URL token that grants full access (read and
// write, owner-equivalent like alarm) for SHARE_TTL_SECONDS without a Google
// account. Sessions are stored in a dedicated sheet (token hashes only,
// never raw tokens), which doubles as an audit log.

const SHARE_SHEET_NAME = "share_sessions";
const SHARE_TTL_SECONDS = 30 * 24 * 60 * 60;
const SHARE_HEADERS = [
  "token_hash",
  "issued_at",
  "expires_at",
  "revoked_at",
  "access_count",
  "last_accessed_at",
];

const getSessionSheet_ = (name) => {
  const spreadsheet = getSpreadsheet_();
  let sheet = spreadsheet.getSheetByName(name);
  if (!sheet) {
    sheet = spreadsheet.insertSheet(name);
    sheet.appendRow(SHARE_HEADERS);
  }
  return sheet;
};

// SHA-256 of a text as a lowercase hex string. Digest bytes are signed,
// so negative bytes are shifted back into the 0-255 range first.
const sha256Hex_ = (text) =>
  Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, text)
    .map((byte) => (byte < 0 ? byte + 256 : byte).toString(16).padStart(2, "0"))
    .join("");

const hashShareToken_ = (token) => sha256Hex_(String(token));

const readSessionRows_ = (name) => {
  const sheet = getSessionSheet_(name);
  const values = sheet.getDataRange().getValues();
  return { sheet, values };
};

const shareCellIso_ = (value) => {
  if (!value) {
    return "";
  }
  if (value instanceof Date) {
    return value.toISOString();
  }
  return String(value);
};

const revokeActiveSessions_ = (name, nowIso) => {
  const { sheet, values } = readSessionRows_(name);
  values.forEach((row, index) => {
    if (index === 0) {
      return;
    }
    const revokedAt = shareCellIso_(row[3]);
    const expiresAt = shareCellIso_(row[2]);
    if (!revokedAt && expiresAt && expiresAt > nowIso) {
      sheet.getRange(index + 1, 4).setValue(nowIso);
    }
  });
};

const issueSession_ = (name, tokenKey, { revokePrevious = true } = {}) => {
  const now = new Date();
  const nowIso = now.toISOString();
  const expiresIso = new Date(now.getTime() + SHARE_TTL_SECONDS * 1000).toISOString();
  if (revokePrevious) {
    revokeActiveSessions_(name, nowIso);
  }
  const token = (Utilities.getUuid() + Utilities.getUuid()).replace(/-/g, "");
  getSessionSheet_(name).appendRow([hashShareToken_(token), nowIso, expiresIso, "", 0, ""]);
  return {
    [tokenKey]: token,
    issued_at: nowIso,
    expires_at: expiresIso,
    ttl_seconds: SHARE_TTL_SECONDS,
  };
};

const issueShareSession_ = () => issueSession_(SHARE_SHEET_NAME, "share_token");

const revokeShareSession_ = () => {
  revokeActiveSessions_(SHARE_SHEET_NAME, new Date().toISOString());
  return { revoked: true };
};

const validateSessionToken_ = (name, token) => {
  if (!token) {
    return null;
  }
  const hash = hashShareToken_(token);
  const { sheet, values } = readSessionRows_(name);
  const nowIso = new Date().toISOString();
  for (let index = 1; index < values.length; index += 1) {
    const row = values[index];
    if (row[0] !== hash) {
      continue;
    }
    if (shareCellIso_(row[3])) {
      return null;
    }
    const expiresAt = shareCellIso_(row[2]);
    if (!expiresAt || expiresAt <= nowIso) {
      return null;
    }
    sheet.getRange(index + 1, 5).setValue(Number(row[4] || 0) + 1);
    sheet.getRange(index + 1, 6).setValue(nowIso);
    return { expires_at: expiresAt };
  }
  return null;
};

const validateShareToken_ = (token) => validateSessionToken_(SHARE_SHEET_NAME, token);

// --- Owner sessions (long-lived sign-in) ---
// Google ID tokens expire after about an hour, which used to drop the
// owner back at the sign-in gate. After a Google sign-in the frontend
// exchanges the ID token for one of these 30-day owner sessions (same
// storage scheme as share sessions, separate sheet) and uses it for
// all later calls. Owner sessions coexist across multiple devices:
// issuing a new one does not revoke the previous ones, and the
// frontend revokes its own session on logout.
const OWNER_SHEET_NAME = "owner_sessions";

const issueOwnerSession_ = () =>
  issueSession_(OWNER_SHEET_NAME, "session_token", { revokePrevious: false });

const validateOwnerToken_ = (token) => validateSessionToken_(OWNER_SHEET_NAME, token);

const revokeOwnerSession_ = (token) => {
  if (token) {
    const hash = hashShareToken_(token);
    const { sheet, values } = readSessionRows_(OWNER_SHEET_NAME);
    const nowIso = new Date().toISOString();
    values.forEach((row, index) => {
      if (index > 0 && row[0] === hash && !shareCellIso_(row[3])) {
        sheet.getRange(index + 1, 4).setValue(nowIso);
      }
    });
  }
  return { revoked: true };
};

// Owner proof for owner-only actions: a valid Google ID token, or a
// live owner session token (the post-sign-in steady state).
const requireOwnerAuth_ = (e, params) => {
  if (params.session_token && validateOwnerToken_(params.session_token)) {
    return;
  }
  verifyGoogleIdTokenOrThrow_(extractIdToken_(e));
};

// The UrlFetch counts also have a dedicated stats-only token
// (URLFETCH_STATS_TOKEN script property, same pattern as ai-gas):
// a collector holding only that token can read
// action=urlfetch_stats without a live owner session / ID token,
// and the token opens nothing else. It fails closed while the
// property is unset; owner authentication keeps working as before.
const hasUrlFetchStatsToken_ = (token) => {
  const expected = getScriptProperty_("URLFETCH_STATS_TOKEN");
  if (typeof token !== "string" || !token || !expected) {
    return false;
  }
  let diff = token.length ^ expected.length;
  const length = Math.max(token.length, expected.length);
  for (let i = 0; i < length; i += 1) {
    diff |= token.charCodeAt(i % token.length) ^ expected.charCodeAt(i % expected.length);
  }
  return diff === 0;
};

/**
 * Authorizes a request. Returns a share session object (possibly empty) on
 * success and throws an Error on failure. Share tokens are owner-equivalent.
 * `credentials` is { idToken, shareToken, sessionToken }.
 */
const authorizeOrThrow_ = ({ idToken, shareToken, sessionToken }) => {
  if (sessionToken) {
    const session = validateOwnerToken_(sessionToken);
    if (!session) {
      throw new Error("session expired or invalid");
    }
    return session;
  }
  if (shareToken) {
    const session = validateShareToken_(shareToken);
    if (!session) {
      throw new Error("share session expired or invalid");
    }
    return session;
  }
  verifyGoogleIdTokenOrThrow_(idToken);
  return {};
};

const authErrorResponse_ = (error) => {
  const message = (error && error.message) || "unauthorized";
  const status = message === "forbidden email" ? 403 : 401;
  return createErrorResponse(message, status);
};

// --- List sheet access ---

const getListSheet_ = () => getSpreadsheet_().getSheetByName("list");

const readListValues_ = (sheet) => {
  const lastRow = sheet.getLastRow();
  const lastCol = sheet.getLastColumn();
  if (lastRow <= 0 || lastCol <= 0) {
    return [];
  }
  return sheet.getRange(1, 1, lastRow, lastCol).getValues();
};

// Management columns are appended automatically on first write so the
// production sheet does not need a manual schema change beforehand.
const MANAGEMENT_HEADERS = ["next_action", "progress", "status"];

const ensureManagementHeaders_ = (sheet, values) => {
  const headers = normalizedHeadersOf_(values);
  MANAGEMENT_HEADERS.forEach((name) => {
    if (!headers.includes(name)) {
      sheet.getRange(1, headers.length + 1).setValue(name);
      headers.push(name);
    }
  });
  return headers;
};

const findRowIndexById_ = (values, headers, id) => {
  const idColumn = headers.indexOf("id");
  if (idColumn < 0) {
    return -1;
  }
  for (let index = 1; index < values.length; index += 1) {
    if (parse.id(values[index][idColumn]) === id) {
      return index;
    }
  }
  return -1;
};

const EDITABLE_FIELDS = [
  "title",
  "category",
  "target_age",
  "note",
  "image_url",
  "next_action",
  "progress",
  "status",
];

const hasField_ = (item, field) =>
  Object.prototype.hasOwnProperty.call(item, field) && item[field] !== undefined;

const sanitizeFieldValue_ = (field, value) => {
  if (field === "target_age") {
    const age =
      typeof value === "number" || typeof value === "string"
        ? parseInt(value, 10)
        : NaN;
    return isNaN(age) ? "" : age;
  }
  if (field === "status") {
    // The only meaningful status is "in_progress" (仕掛り中); anything
    // else is stored as an empty string (未着手).
    return safeTrim(value) === "in_progress" ? "in_progress" : "";
  }
  return safeTrim(value);
};

// Writes the completed flag and keeps completed_at consistent with it:
// cleared while the item is not completed, stamped when it is newly
// completed, and overwritten only by an explicit completed_at value.
const applyCompletion_ = (setCell, values, rowIndex, headers, item) => {
  if (!hasField_(item, "completed") && !hasField_(item, "completed_at")) {
    return;
  }
  const completedColumn = headers.indexOf("completed");
  const existingCompleted =
    completedColumn >= 0 ? parse.completed(values[rowIndex][completedColumn]) : false;
  const completed = hasField_(item, "completed")
    ? parse.completed(item.completed)
    : existingCompleted;
  if (hasField_(item, "completed")) {
    setCell("completed", completed);
  }
  if (!completed) {
    setCell("completed_at", "");
  } else if (hasField_(item, "completed_at")) {
    setCell("completed_at", parse.completed_at(item.completed_at) || new Date().toISOString());
  } else if (hasField_(item, "completed") && !existingCompleted) {
    setCell("completed_at", new Date().toISOString());
  }
};

const updateItem_ = (sheet, item) => {
  const values = readListValues_(sheet);
  const headers = ensureManagementHeaders_(sheet, values);
  const id = parse.id(item && item.id);
  const rowIndex = id === null ? -1 : findRowIndexById_(values, headers, id);
  if (rowIndex < 0) {
    return null;
  }
  const sheetRow = rowIndex + 1;
  const setCell = (field, value) => {
    const column = headers.indexOf(field);
    if (column >= 0) {
      sheet.getRange(sheetRow, column + 1).setValue(value);
    }
  };

  EDITABLE_FIELDS.forEach((field) => {
    if (hasField_(item, field)) {
      setCell(field, sanitizeFieldValue_(field, item[field]));
    }
  });
  applyCompletion_(setCell, values, rowIndex, headers, item);
  return { ok: true, id };
};

const addItem_ = (sheet, item) => {
  const values = readListValues_(sheet);
  const headers = ensureManagementHeaders_(sheet, values);
  const idColumn = headers.indexOf("id");
  let maxId = 0;
  values.forEach((row, index) => {
    if (index === 0) {
      return;
    }
    const value = idColumn >= 0 ? parse.id(row[idColumn]) : null;
    if (value !== null && value > maxId) {
      maxId = value;
    }
  });
  const newId = maxId + 1;
  const completed = hasField_(item, "completed") ? parse.completed(item.completed) : false;
  const row = headers.map((header) => {
    if (header === "id") {
      return newId;
    }
    if (header === "completed") {
      return completed;
    }
    if (header === "completed_at") {
      if (!completed) {
        return "";
      }
      return parse.completed_at(item.completed_at) || new Date().toISOString();
    }
    if (hasField_(item, header)) {
      return sanitizeFieldValue_(header, item[header]);
    }
    return "";
  });
  sheet.appendRow(row);
  return { ok: true, id: newId };
};

const deleteItem_ = (sheet, rawId) => {
  const values = readListValues_(sheet);
  const headers = normalizedHeadersOf_(values);
  const id = parse.id(rawId);
  const rowIndex = id === null ? -1 : findRowIndexById_(values, headers, id);
  if (rowIndex < 0) {
    return null;
  }
  sheet.deleteRow(rowIndex + 1);
  return { ok: true, id };
};

// --- Article generation ---
//
// The public blog article is generated from the list sheet, so item edits
// (including the status field) reach the article without anyone editing
// the document by hand. generateArticle() rebuilds the whole document;
// syncArticleFromSheet() runs hourly from a time-based trigger and
// regenerates only when the sheet data changed. The target document id
// lives in the ARTICLE_DOC_ID script property.

const ARTICLE_DOC_ID_PROPERTY = "ARTICLE_DOC_ID";
const ARTICLE_SYNC_HASH_PROPERTY = "ARTICLE_SYNC_HASH";
const ARTICLE_CATEGORY_ORDER = [
  "Health",
  "Relationships",
  "Finance",
  "Career",
  "Interests",
  "Something else",
];
const ARTICLE_COMPLETED_HEADING = "達成したもの";
const ARTICLE_IMAGE_SIZE_PT = 468;

const formatArticleDate_ = (iso) => {
  // Only date strings and Date objects are formattable; anything else
  // (or a string that does not name a real date) reads as "no date".
  const date =
    typeof iso === "string"
      ? dateFromString_(iso)
      : iso instanceof Date && !isNaN(iso.getTime())
        ? iso
        : null;
  if (!date) {
    return "";
  }
  return Utilities.formatDate(date, "Asia/Tokyo", "yyyy年M月d日");
};

const articleMetaText_ = (item) => {
  const parts = [];
  if (item.target_age) {
    parts.push(`目標：${item.target_age}歳台`);
  }
  if (item.completed) {
    const dateText = item.completed_at
      ? formatArticleDate_(item.completed_at)
      : "";
    parts.push(dateText ? `達成済み（${dateText}）` : "達成済み");
  } else if (item.status === "in_progress") {
    parts.push("仕掛り中");
  }
  return parts.join("／");
};

// Items whose category is not in the fixed order fall into the last
// section, so an unknown category never drops an item from the article.
const articleCategoryOf_ = (item) =>
  ARTICLE_CATEGORY_ORDER.includes(item.category) ? item.category : "Something else";

const articleItemComparator_ = (a, b) => {
  const orderA =
    a.article_order == null ? Number.MAX_SAFE_INTEGER : a.article_order;
  const orderB =
    b.article_order == null ? Number.MAX_SAFE_INTEGER : b.article_order;
  if (orderA !== orderB) {
    return orderA - orderB;
  }
  return (a.id || 0) - (b.id || 0);
};

export function buildArticleBlocks(items, now) {
  // Only real item objects take part; a deformed entry (null, scalar)
  // or a non-array list degrades to "no items" instead of throwing.
  const list = (Array.isArray(items) ? items : []).filter(
    (item) => item && typeof item === "object"
  );
  const blocks = [];
  const push = (kind, text) => blocks.push({ kind, text });
  const total = list.length;
  const completedItems = list
    .filter((item) => item.completed)
    .sort(articleItemComparator_);

  push("paragraph", "[[タグ：暮らし]]");
  push("title", "死ぬまでにやりたいことリスト");
  push(
    "paragraph",
    `「死ぬまでにやりたいこと」を${total}個、書き出しています。目標の年齢はあくまで目安で、順番に縛られず、できそうなものから叶えていく前提です。`
  );
  push(
    "paragraph",
    "これまでは専用ページでタイル状に並べて公開していましたが、これからはブログ記事として公開することにしました。達成したり、新しく思いついたりしたときに、この記事を更新していきます。"
  );
  push(
    "paragraph",
    `${Utilities.formatDate(now, "Asia/Tokyo", "yyyy年M月")}現在、達成できたのは${total}個のうち${completedItems.length}つだけです。`
  );

  const pushItem = (item) => {
    push("itemTitle", item.title);
    const meta = articleMetaText_(item);
    if (meta) {
      push("paragraph", meta);
    }
    push("paragraph", "[[アンカーリンク]]");
    if (item.completed) {
      push("paragraph", "[[画像グレーアウト]]");
    }
    if (item.image_url) {
      blocks.push({ kind: "image", url: item.image_url });
    }
    if (item.note) {
      push("paragraph", item.note);
    }
  };

  ARTICLE_CATEGORY_ORDER.forEach((category) => {
    push("heading", category);
    push("paragraph", "[[目次]]");
    list
      .filter((item) => !item.completed && articleCategoryOf_(item) === category)
      .sort(articleItemComparator_)
      .forEach(pushItem);
  });

  push("heading", ARTICLE_COMPLETED_HEADING);
  push("paragraph", "[[目次]]");
  completedItems.forEach(pushItem);

  push(
    "paragraph",
    "どれか一つでも多く叶えられるよう、ときどき見返していきます。"
  );
  return blocks;
}

const writeArticleBlocks_ = (docId, blocks) => {
  const doc = DocumentApp.openById(docId);
  const body = doc.getBody();
  body.clear();
  // body.clear() always leaves one empty paragraph behind; reuse it for
  // the first text block so the document does not start with a blank line.
  const firstChild = body.getNumChildren() > 0 ? body.getChild(0) : null;
  let reuseFirstParagraph = Boolean(
    firstChild && firstChild.getType() === DocumentApp.ElementType.PARAGRAPH
  );
  const headings = {
    title: DocumentApp.ParagraphHeading.TITLE,
    heading: DocumentApp.ParagraphHeading.HEADING2,
  };
  blocks.forEach((block) => {
    if (block.kind === "image") {
      const blob = meteredFetch_(block.url).getBlob();
      const paragraph = body.appendParagraph("");
      const image = paragraph.appendInlineImage(blob);
      image.setWidth(ARTICLE_IMAGE_SIZE_PT);
      image.setHeight(ARTICLE_IMAGE_SIZE_PT);
      return;
    }
    let paragraph;
    if (reuseFirstParagraph) {
      paragraph = firstChild.asParagraph();
      paragraph.setText(block.text);
      reuseFirstParagraph = false;
    } else {
      paragraph = body.appendParagraph(block.text);
    }
    paragraph.setHeading(headings[block.kind] || DocumentApp.ParagraphHeading.NORMAL);
    paragraph.editAsText().setBold(block.kind === "itemTitle");
  });
  doc.saveAndClose();
};

const articleSheetHash_ = (values) => sha256Hex_(JSON.stringify(values));

export function generateArticle() {
  try {
    return generateArticleInner_();
  } finally {
    flushUrlFetchCountAtExit_();
  }
}

function generateArticleInner_() {
  const properties = PropertiesService.getScriptProperties();
  const docId = properties.getProperty(ARTICLE_DOC_ID_PROPERTY);
  if (!docId) {
    throw new Error("ARTICLE_DOC_ID script property is not set");
  }
  const sheet = getListSheet_();
  if (!sheet) {
    throw new Error("Sheet 'list' not found.");
  }
  const values = readListValues_(sheet);
  const items = convertSheetDataToObjects(values);
  const blocks = buildArticleBlocks(items, new Date());
  writeArticleBlocks_(docId, blocks);
  properties.setProperty(ARTICLE_SYNC_HASH_PROPERTY, articleSheetHash_(values));
  return { ok: true, items: items.length, blocks: blocks.length };
}

export function syncArticleFromSheet() {
  try {
    return syncArticleFromSheetInner_();
  } finally {
    flushUrlFetchCountAtExit_();
  }
}

function syncArticleFromSheetInner_() {
  const properties = PropertiesService.getScriptProperties();
  if (!properties.getProperty(ARTICLE_DOC_ID_PROPERTY)) {
    return { ok: false, reason: "ARTICLE_DOC_ID script property is not set" };
  }
  const sheet = getListSheet_();
  if (!sheet) {
    return { ok: false, reason: "Sheet 'list' not found." };
  }
  const values = readListValues_(sheet);
  if (
    properties.getProperty(ARTICLE_SYNC_HASH_PROPERTY) ===
    articleSheetHash_(values)
  ) {
    return { ok: true, regenerated: false };
  }
  generateArticle();
  return { ok: true, regenerated: true };
}

const ensureArticleSyncTrigger_ = () => {
  const exists = ScriptApp.getProjectTriggers().some(
    (trigger) => trigger.getHandlerFunction() === "syncArticleFromSheet"
  );
  if (exists) {
    return false;
  }
  ScriptApp.newTrigger("syncArticleFromSheet")
    .timeBased()
    .everyHours(1)
    .create();
  return true;
};

/**
 * Handles HTTP GET requests.
 * @param {Object} e - The event parameter containing request details.
 * @returns {GoogleAppsScript.Content.TextOutput} The JSON output.
 */
export function doGet(e) {
  try {
    return doGetInner_(e);
  } finally {
    flushUrlFetchCountAtExit_();
  }
}

function doGetInner_(e) {
  const params = (e && e.parameter) || {};

  // UrlFetch counts are owner-only (owner session or a verified
  // owner ID token) or readable with the dedicated stats-only
  // token; share sessions do not unlock them.
  if (params.action === "urlfetch_stats") {
    if (!hasUrlFetchStatsToken_(params.token)) {
      try {
        requireOwnerAuth_(e, params);
      } catch (error) {
        return authErrorResponse_(error);
      }
    }
    return createJsonResponse({ ok: true, counts: urlFetchStats_() });
  }

  // Exchanging a Google ID token for a 30-day owner session is how a
  // sign-in starts; revoking the session is how it ends (logout).
  if (params.action === "exchange_session") {
    try {
      verifyGoogleIdTokenOrThrow_(extractIdToken_(e));
    } catch (error) {
      return authErrorResponse_(error);
    }
    return createJsonResponse(issueOwnerSession_());
  }
  if (params.action === "revoke_session") {
    return createJsonResponse(revokeOwnerSession_(params.session_token || ""));
  }

  if (params.action === "issue_share" || params.action === "revoke_share") {
    try {
      requireOwnerAuth_(e, params);
    } catch (error) {
      return authErrorResponse_(error);
    }
    return createJsonResponse(
      params.action === "issue_share" ? issueShareSession_() : revokeShareSession_()
    );
  }

  try {
    authorizeOrThrow_({
      idToken: extractIdToken_(e),
      shareToken: params.share_token || "",
      sessionToken: params.session_token || "",
    });
  } catch (error) {
    return authErrorResponse_(error);
  }

  const list = getListSheet_();

  if (!list) {
    return createErrorResponse("Sheet 'list' not found.", 404);
  }

  const result = convertSheetDataToObjects(readListValues_(list));
  return createJsonResponse(result);
}

/**
 * Handles HTTP POST requests (management writes).
 * The body is JSON: { action, id_token?, share_token?, item?, id? } with
 * action one of "update_item", "add_item", "delete_item".
 * @param {Object} e - The event parameter containing request details.
 * @returns {GoogleAppsScript.Content.TextOutput} The JSON output.
 */
export function doPost(e) {
  try {
    return doPostInner_(e);
  } finally {
    flushUrlFetchCountAtExit_();
  }
}

function doPostInner_(e) {
  let body;
  try {
    body = JSON.parse((e && e.postData && e.postData.contents) || "");
  } catch (error) {
    return createErrorResponse("invalid JSON body", 400);
  }

  if (body && body.action === "urlfetch_stats") {
    if (!hasUrlFetchStatsToken_(body.token)) {
      try {
        if (!body.session_token || !validateOwnerToken_(body.session_token)) {
          verifyGoogleIdTokenOrThrow_(body.id_token || extractIdToken_(e));
        }
      } catch (error) {
        return authErrorResponse_(error);
      }
    }
    return createJsonResponse({ ok: true, counts: urlFetchStats_() });
  }

  try {
    authorizeOrThrow_({
      idToken: body.id_token || extractIdToken_(e),
      shareToken: body.share_token || "",
      sessionToken: body.session_token || "",
    });
  } catch (error) {
    return authErrorResponse_(error);
  }

  const sheet = getListSheet_();
  if (!sheet) {
    return createErrorResponse("Sheet 'list' not found.", 404);
  }

  if (body.action === "update_item") {
    const result = updateItem_(sheet, body.item || {});
    return result
      ? createJsonResponse(result)
      : createErrorResponse("item not found", 404);
  }
  if (body.action === "add_item") {
    return createJsonResponse(addItem_(sheet, body.item || {}));
  }
  if (body.action === "delete_item") {
    const result = deleteItem_(sheet, body.id);
    return result
      ? createJsonResponse(result)
      : createErrorResponse("item not found", 404);
  }
  if (body.action === "generate_article" || body.action === "sync_article") {
    try {
      if (body.action === "generate_article") {
        return createJsonResponse(generateArticle());
      }
      const triggerInstalled = ensureArticleSyncTrigger_();
      const result = syncArticleFromSheet();
      return createJsonResponse({ ...result, triggerInstalled });
    } catch (error) {
      return createErrorResponse(
        error.message || "article generation failed",
        500
      );
    }
  }
  return createErrorResponse("unknown action", 400);
}

// --- UrlFetch usage meter ---
// Counts UrlFetchApp.fetch/fetchAll per Pacific-time day in script
// properties (urlfetch_count_YYYY-MM-DD, 14 days kept). Counts are
// accumulated in execution memory (pending) and flushed to script
// properties only when pending reaches 50, when a fetch happens at
// least 10 seconds after the first pending count and pending is at
// least 20, before the stats are read (regardless of the pending
// count), or at the exit of a main entry point when pending is at
// least 20 (flushUrlFetchCountAtExit_ in a finally block).
// Best-effort, deliberately under-counting: an execution that ends
// with fewer than 20 pending fetches drops them instead of writing
// script properties, so a single-fetch execution never pays a
// property read/write for metering, and a flush that cannot take
// the script lock promptly drops its count too. The totals are
// therefore a lower bound, most visibly for apps made of many small
// executions; they exist to find the heavy UrlFetch consumers, not
// as exact accounting. One flush is one getProperty + one
// setProperty for the day key (plus pruning of day keys older than
// 14 days), taken under LockService.getScriptLock() so concurrent
// executions cannot overwrite each other's increment. Metering
// failures are swallowed and never block the real request. Reading
// the counts (action=urlfetch_stats) is wired inside each app's
// owner authentication, or behind the dedicated
// URLFETCH_STATS_TOKEN; there is no unauthenticated stats response
// here.
var urlFetchPending_ = 0;
var urlFetchPendingSince_ = 0;
var urlFetchPendingDate_ = '';
export function urlFetchPacificDate_(date) {
  date = date || new Date();
  try {
    if (typeof Utilities !== 'undefined' && Utilities && Utilities.formatDate) {
      return Utilities.formatDate(date, 'America/Los_Angeles', 'yyyy-MM-dd');
    }
  } catch (e) { /* fall through */ }
  var parts = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Los_Angeles', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(date);
  var part = function (t) { return parts.find(function (p) { return p.type === t; }).value; };
  return part('year') + '-' + part('month') + '-' + part('day');
}
export function flushUrlFetchCount_() {
  var lock = null;
  try {
    if (!urlFetchPending_) return;
    var n = urlFetchPending_;
    var date = urlFetchPendingDate_;
    urlFetchPending_ = 0;
    urlFetchPendingSince_ = 0;
    urlFetchPendingDate_ = '';
    if (typeof LockService !== 'undefined' && LockService) {
      lock = LockService.getScriptLock();
      // Short wait only: metering must not stall the real work, and
      // a count dropped here is part of the best-effort under-count
      // described above.
      if (!lock.tryLock(1000)) return;
    }
    try {
      var props = PropertiesService.getScriptProperties();
      var key = 'urlfetch_count_' + date;
      var current = parseInt(props.getProperty(key), 10);
      props.setProperty(key, String((isFinite(current) && current > 0 ? current : 0) + n));
      if (props.getProperties && props.deleteProperty) {
        var cutoffDate = new Date(date + 'T00:00:00Z');
        cutoffDate.setUTCDate(cutoffDate.getUTCDate() - 13);
        var cutoff = cutoffDate.toISOString().slice(0, 10);
        Object.keys(props.getProperties()).forEach(function (k) {
          var m = k.match(/^urlfetch_count_(\d{4}-\d{2}-\d{2})$/);
          if (m && m[1] < cutoff) props.deleteProperty(k);
        });
      }
    } finally {
      if (lock) lock.releaseLock();
    }
  } catch (e) { /* metering only */ }
}
export function flushUrlFetchCountAtExit_() {
  if (urlFetchPending_ < 20) {
    // Drop small executions: no property read/write at exit (see
    // the under-counting note above).
    urlFetchPending_ = 0;
    urlFetchPendingSince_ = 0;
    urlFetchPendingDate_ = '';
    return;
  }
  flushUrlFetchCount_();
}
export function recordUrlFetch_(count) {
  try {
    var n = Math.floor(Number(count == null ? 1 : count));
    if (!isFinite(n) || n <= 0) return;
    var now = Date.now();
    var today = urlFetchPacificDate_();
    if (urlFetchPending_ > 0 && urlFetchPendingDate_ !== today) {
      flushUrlFetchCount_();
    }
    if (urlFetchPending_ === 0) {
      urlFetchPendingSince_ = now;
      urlFetchPendingDate_ = today;
    }
    urlFetchPending_ += n;
    if (urlFetchPending_ >= 50 ||
        (urlFetchPending_ >= 20 && now - urlFetchPendingSince_ >= 10000)) {
      flushUrlFetchCount_();
    }
  } catch (e) { /* metering only */ }
}
export function meteredFetch_() {
  recordUrlFetch_(1);
  return UrlFetchApp.fetch.apply(UrlFetchApp, arguments);
}
export function meteredFetchAll_(requests) {
  recordUrlFetch_(requests && requests.length ? requests.length : 0);
  return UrlFetchApp.fetchAll(requests);
}
export function urlFetchStats_() {
  flushUrlFetchCount_();
  var counts = {};
  try {
    var all = PropertiesService.getScriptProperties().getProperties();
    Object.keys(all).forEach(function (k) {
      var m = k.match(/^urlfetch_count_(\d{4}-\d{2}-\d{2})$/);
      if (m) counts[m[1]] = parseInt(all[k], 10) || 0;
    });
  } catch (e) { /* empty */ }
  return counts;
}
