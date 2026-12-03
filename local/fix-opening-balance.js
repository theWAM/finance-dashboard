// One-off: woody-checking's opening_balance was a $4.50 plug. The Feb 24-28,
// 2025 Discover statement (the account-opening statement) states Beginning
// Balance $0.00 explicitly, confirmed by the full 2026 reconciliation (#60).
import db from "./db.js";

const ts = new Date().toISOString();
const before = db.prepare("SELECT opening_balance FROM accounts WHERE id = 'woody-checking'").get();
db.prepare("UPDATE accounts SET opening_balance = 0, updated_at = ? WHERE id = 'woody-checking'").run(ts);
console.log(`opening_balance: ${before.opening_balance} -> 0`);
