const express = require("express");
const path = require("path");
const { createClient } = require("@supabase/supabase-js");

// The publishable key is safe to keep in code. Never put a secret key here.
const SUPABASE_URL = "https://emmkxfjkplnsfeobkfkg.supabase.co";
const SUPABASE_KEY = "sb_publishable_1oEgmG8DhcUIo63k4XuhlA_nZ8cSWHL";

const app = express();
app.use(express.json());
app.use(express.static(path.join(__dirname, "public")));

// every /api request must have a logged in user
app.use("/api", (req, res, next) => {
  const token = req.headers.authorization || "";
  if (!token.startsWith("Bearer ")) return res.status(401).json({ error: "Please log in" });
  req.db = createClient(SUPABASE_URL, SUPABASE_KEY, {
    global: { headers: { Authorization: token } },
    auth: { persistSession: false, autoRefreshToken: false },
  });
  next();
});

// read all rows of a table (Supabase gives max 1000 at a time)
async function readAll(db, table, columns, order) {
  const rows = [];
  for (let from = 0; ; from += 1000) {
    let query = db.from(table).select(columns);
    for (const column of order) query = query.order(column);
    const { data, error } = await query.range(from, from + 999);
    if (error) throw error;
    rows.push(...data);
    if (data.length < 1000) return rows;
  }
}

// everything the logged in user is allowed to see (database rules decide this)
app.get("/api/data", async (req, res) => {
  try {
    const [profiles, groups, members, expenses, splits, payments] = await Promise.all([
      readAll(req.db, "profiles", "id,name,email", ["id"]),
      readAll(req.db, "groups", "id,name,created_by,invite_code", ["id"]),
      readAll(req.db, "group_members", "group_id,user_id,active", ["group_id", "user_id"]),
      readAll(req.db, "expenses", "id,group_id,title,category,paise,paid_by,created_by,created_at", ["id"]),
      readAll(req.db, "splits", "expense_id,user_id,paise", ["expense_id", "user_id"]),
      readAll(req.db, "settlements", "id,group_id,from_user,to_user,paise,created_at", ["id"]),
    ]);
    res.json({ profiles, groups, members, expenses, splits, payments });
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

// action name -> values it needs (each one is a database function in update.sql)
const actions = {
  create_group: ["group_name"],
  add_member: ["g", "member_email"],
  join_group: ["code"],
  rename_group: ["g", "new_name"],
  reset_invite: ["g"],
  remove_member: ["g", "u"],
  delete_group: ["g"],
  save_expense: ["p_id", "p_group", "p_title", "p_category", "p_payer", "p_paise", "p_shares"],
  delete_expense: ["x"],
  record_settlement: ["g", "p_from", "p_to", "p_paise"],
  update_name: ["new_name"],
};

app.post("/api/:action", async (req, res) => {
  const names = Object.hasOwn(actions, req.params.action) ? actions[req.params.action] : null;
  if (!names) return res.status(404).json({ error: "Unknown action" });
  const values = {};
  for (const name of names) values[name] = req.body?.[name] ?? null;
  const { data, error } = await req.db.rpc(req.params.action, values);
  if (error) return res.status(400).json({ error: error.message });
  res.json({ data });
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log("Open http://localhost:" + PORT));
