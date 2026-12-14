// Spreadsheet values and a supplied clock determine the list records.
// This module owns parsing/normalization, not the sheet schema or I/O.
export const normalizedHeadersOf_ = (values) =>
  (Array.isArray(values[0]) ? values[0] : []).map((h) =>
    safeTrim(h).toLowerCase()
  );

/**
 * Calculates the full age based on a birth date and a current date.
 * @param {Date} birthDate - The date of birth.
 * @param {Date} nowDate - The current date.
 * @returns {number} The calculated full age.
 */
export function calculateBucketListAge(birthDate, nowDate) {
  const birthYear = birthDate.getFullYear();
  const birthMonth = birthDate.getMonth();
  const birthDay = birthDate.getDate();

  const nowYear = nowDate.getFullYear();
  const nowMonth = nowDate.getMonth();
  const nowDay = nowDate.getDate();

  let age = nowYear - birthYear;
  // If the birthday for this year has not occurred yet, subtract one year.
  if (nowMonth < birthMonth || (nowMonth === birthMonth && nowDay < birthDay)) {
    age--;
  }
  return age;
}

// Helper function to safely stringify and trim a value.
// String() throws on objects whose toString is not callable (a shape
// JSON.parse can produce, e.g. {"toString":[]}); those read as empty.
export const safeTrim = (v) => {
  try {
    return String(v ?? "").trim();
  } catch {
    return "";
  }
};

// Parses a date string, or returns null. Date parsing rolls
// non-existent calendar dates over to a different day (2026-02-30
// becomes Mar 2) instead of failing, so a date-shaped string must
// first prove its Y/M/D actually exists.
export const dateFromString_ = (text) => {
  const datePart = text.match(/^(\d{4})[-\/](\d{1,2})[-\/](\d{1,2})(?=[T ]|$)/);
  if (datePart) {
    const probe = new Date(0);
    probe.setUTCFullYear(+datePart[1], +datePart[2] - 1, +datePart[3]);
    if (
      probe.getUTCFullYear() !== +datePart[1] ||
      probe.getUTCMonth() !== +datePart[2] - 1 ||
      probe.getUTCDate() !== +datePart[3]
    ) {
      return null;
    }
  }
  const date = new Date(text);
  return isNaN(date.getTime()) ? null : date;
};

// --- Parsers for each data field ---

export const parse = {
  id: (v) => {
    // Only numbers and numeric strings carry an id; anything else
    // (arrays would otherwise coerce, e.g. [65] -> 65) is missing.
    if (typeof v !== "number" && typeof v !== "string") {
      return null;
    }
    const id = parseInt(v, 10);
    return isNaN(id) ? null : id;
  },

  target_age: (v, { normalizedTargetAge }) => {
    const ageValue =
      typeof v === "number" || typeof v === "string" ? parseInt(v, 10) : NaN;
    if (
      v == null ||
      isNaN(ageValue) ||
      ageValue < normalizedTargetAge ||
      ageValue > 100
    ) {
      return normalizedTargetAge;
    }
    return Math.floor(ageValue / 10) * 10;
  },

  completed: (() => {
    // Use a Set for efficient and readable lookups of truthy string values.
    const truthy = new Set(["true", "1", "yes"]);
    return (v) => v === true || truthy.has(safeTrim(v).toLowerCase());
  })(),

  image_url: (v) => {
    const url = safeTrim(v);
    return /^(https?:\/\/|data:image\/)/.test(url) ? url : "";
  },

  string: (v) => safeTrim(v),

  completed_at: (v) => {
    if (v instanceof Date && !isNaN(v)) {
      return v.toISOString();
    }
    if (typeof v === "string" && v.trim()) {
      const date = dateFromString_(v.trim());
      if (date) {
        return date.toISOString();
      }
    }
    return null;
  },

  default: (v) => v,
};

// Map headers to their respective parser functions.
const headerToParserMap = {
  id: parse.id,
  target_age: parse.target_age,
  completed: parse.completed,
  image_url: parse.image_url,
  category: parse.string,
  title: parse.string,
  note: parse.string,
  next_action: parse.string,
  progress: parse.string,
  status: parse.string,
  article_order: parse.id,
  completed_at: parse.completed_at,
};

/**
 * Converts spreadsheet data (2D array) into an array of objects.
 * The first row of the data is used as keys for the objects.
 * @param {any[][]} data - The 2D array from sheet.getValues().
 * @param {Date} birthDate - The supplied birth date.
 * @param {Date} now - Time used for age and completion defaults.
 * @returns {Object[]} An array of objects.
 */
export function projectBucketListRows(data, birthDate, now) {
  // Guard against non-array or empty inputs.
  if (!Array.isArray(data) || data.length === 0) {
    return [];
  }
  // Use destructuring for a non-destructive way to get headers and rows.
  const [headerRow, ...rows] = data;
  if (!headerRow) return [];

  // Normalize headers to be robust against variations.
  const normalizedHeaders = normalizedHeadersOf_(data);

  const nowISO = now.toISOString();
  const actualAge = calculateBucketListAge(birthDate, now);
  const normalizedTargetAge = Math.floor(actualAge / 10) * 10;
  // Pass only primitive, pre-calculated values to the context.
  const context = { normalizedTargetAge };

  return rows.map((row) => {
    // A deformed row (null, scalar) reads as an empty row instead of
    // taking down the whole conversion.
    const rowValues = Array.isArray(row) ? row : [];
    const obj = normalizedHeaders.reduce((acc, header, index) => {
      const value = rowValues[index];
      const parser = headerToParserMap[header] || parse.default;
      acc[header] = parser(value, context);
      return acc;
    }, {});

    // Post-processing to enforce consistency.
    if (obj.completed) {
      // A valid completed_at must be a non-future ISO string.
      // String comparison works for ISO 8601 format.
      if (!obj.completed_at || obj.completed_at > nowISO) {
        obj.completed_at = nowISO;
      }
    } else {
      // If not completed, completed_at must be null.
      obj.completed_at = null;
    }

    return obj;
  });
}
