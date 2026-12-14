'use strict';
/**
 * Model alias matching for the desktop model controller.
 *
 * A served model may advertise a variant tag of the same family instead of
 * the configured alias: Basalt serves "Qwen4-35B-A3B-Unbound v1.1" while the
 * profile is configured as "Qwen4-35B-A3B-NVFP4.basalt". Comparing only the
 * exact name or a prefix of it made startup poll a ready server until the
 * five-minute deadline. The leading family segments identify the same model
 * without matching a different model that merely shares a first word
 * ("inkling-2-mini" vs "inkling-unbound-v3" stay distinct).
 */

/** The leading dash/underscore/space separated family, e.g. "qwen4-35b-a3b". */
function modelFamily(id) {
  const parts = String(id || '').split(/[-_ ]/).filter(Boolean);
  return parts.length >= 3 ? parts.slice(0, 3).join('-').toLowerCase() : '';
}

/** Whether a /v1/models row is the configured model (exact, alias, prefix or family variant). */
function matchesModelRow(configured, row) {
  if (!row || !row.id) return false;
  if (row.id === configured) return true;
  if (Array.isArray(row.aliases) && row.aliases.includes(configured)) return true;
  if (String(configured).startsWith(row.id)) return true;
  const family = modelFamily(configured);
  return !!family && family === modelFamily(row.id);
}

module.exports = { modelFamily, matchesModelRow };
