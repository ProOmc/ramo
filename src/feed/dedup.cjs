'use strict';
/**
 * Dedup by post_id against the UNION of seen.json keys and the post_ids
 * already in queue.jsonl. Checked at save time and again at analysis time
 * (the store may have changed while a run was in flight).
 */
const { storePaths, readJsonl, readSeen } = require('./store.cjs');

/** Every post id already stored, from both sources. */
function storedPostIds(root) {
	const paths = storePaths(root);
	const ids = new Set(Object.keys(readSeen(paths.seen)));
	for (const row of readJsonl(paths.queue)) if (row?.post_id) ids.add(String(row.post_id));
	return ids;
}

function isDuplicate(postId, ids) {
	const id = String(postId ?? '').trim();
	return !!id && ids.has(id);
}

/** Fresh read of the store; true when the post is already saved or analyzed. */
function checkDuplicate(root, postId) {
	return isDuplicate(postId, storedPostIds(root));
}

module.exports = { storedPostIds, isDuplicate, checkDuplicate };
