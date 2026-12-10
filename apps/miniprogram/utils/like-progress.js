// Device-local only. Establish the first baseline silently, even for old players.
const key = owner => "maya.likes.seen.v1." + owner;
const valid = total => Number.isSafeInteger(total) && total >= 0;

function markSeen(storage, owner, total) {
  if (!owner || !valid(total)) return;
  try { storage.setStorageSync(key(owner), total); } catch (_) { /* Optional local hint. */ }
}
function delta(storage, owner, total) {
  if (!owner || !valid(total)) return 0;
  try {
    const seen = storage.getStorageSync(key(owner));
    if (valid(seen) && seen <= total) return total - seen;
    markSeen(storage, owner, total);
  } catch (_) { /* Keep the server total when local storage is unavailable. */ }
  return 0;
}
module.exports = { markSeen, delta };
