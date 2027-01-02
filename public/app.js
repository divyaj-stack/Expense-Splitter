const sb = supabase.createClient(
  "https://emmkxfjkplnsfeobkfkg.supabase.co",
  "sb_publishable_1oEgmG8DhcUIo63k4XuhlA_nZ8cSWHL"
);

const QUOTES = [
  "Good accounts make good friends.",
  "Share the bill, keep the smile.",
  "Small savings add up to big dreams.",
  "Split it fairly, enjoy it fully.",
  "A clear balance is a calm mind.",
];

// "Add to list" items are kept in the database (so every member sees them) but are not
// counted until "Save all". The expenses table's category column marks them.
const IN_LIST = "Fun";

const $ = (id) => document.getElementById(id);

// ---------- saved on this device ----------
function load(key, fallback) {
  try { return JSON.parse(localStorage.getItem(key)) ?? fallback; } catch { return fallback; }
}
function store(key, value) {
  try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* storage blocked */ }
}
const settings = Object.assign({ reminder: true, dark: false }, load("settings", {}));

let user = null;
let db = { profiles: [], groups: [], members: [], expenses: [], drafts: [], splits: [], payments: [] };
let groupId = load("groupId", null);
let page = "home";
let tab = "expenses";
let editingId = null;
let busy = false;

// ---------- small helpers ----------
// makes an element; text is added safely (never as HTML)
function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (key.startsWith("on")) node[key] = value;
    else if (value !== false && value != null) node.setAttribute(key, value === true ? "" : value);
  }
  node.append(...children.filter((c) => c != null && c !== false));
  return node;
}
const fill = (id, nodes, emptyText) =>
  $(id).replaceChildren(...(nodes.length ? nodes : emptyText ? [el("p", { class: "muted" }, emptyText)] : []));
const line = (...children) => el("div", { class: "line" }, ...children);
const money = (paise) => "₹" + (paise / 100).toFixed(2);
const toPaise = (value) => Math.round(Number(value) * 100);
const nameOf = (id) => db.profiles.find((p) => p.id === id)?.name || "Member";
const groupById = (id) => db.groups.find((g) => g.id === id);
const membersOf = (gid) => db.members.filter((m) => m.group_id === gid && m.active).map((m) => m.user_id);
const expensesOf = (gid) => db.expenses.filter((e) => e.group_id === gid);
const paymentsOf = (gid) => db.payments.filter((p) => p.group_id === gid);
const splitsOf = (eid) => db.splits.filter((s) => s.expense_id === eid);
const dayKey = (date) => new Date(date).toLocaleDateString("en-CA"); // 2026-12-28
const dayText = (date) => new Date(date).toLocaleDateString("en-IN", { day: "numeric", month: "short", year: "numeric" });

let messageTimer;
function say(text) {
  $("message").textContent = text;
  $("message").hidden = false;
  clearTimeout(messageTimer);
  messageTimer = setTimeout(() => ($("message").hidden = true), 4500);
}

// ---------- talking to the server ----------
async function api(path, body) {
  const { data } = await sb.auth.getSession();
  if (!data.session) throw new Error("Please log in again");
  const response = await fetch("/api/" + path, {
    method: body ? "POST" : "GET",
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + data.session.access_token },
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(json.error || "Server error. Is server.js running?");
  return body ? json.data : json;
}

async function refresh() {
  if (!user) return;
  const owner = user.id;
  const data = await api("data");
  if (user?.id !== owner) return;
  db = prepare(data);
  if (!groupById(groupId)) { resetForm(); groupId = db.groups[0]?.id ?? null; }
  store("groupId", groupId);
  render();
}

// shows what other members added, without reloading the page
let syncing = false;
async function sync() {
  if (!user || busy || syncing || document.hidden) return;
  syncing = true;
  const before = db;
  try {
    const data = prepare(await api("data"));
    // skip if something else reloaded meanwhile; redraw only when something changed
    if (user && !busy && db === before && JSON.stringify(data) !== JSON.stringify(db)) {
      db = data;
      if (!groupById(groupId)) { resetForm(); groupId = db.groups[0]?.id ?? null; }
      store("groupId", groupId);
      render();
    }
  } catch { /* no internet for a moment: try again next time */ }
  syncing = false;
}

// runs one action at a time, shows errors, then reloads the data
async function run(work, doneText) {
  if (busy) return false;
  busy = true;
  document.body.style.cursor = "wait";
  let ok = false;
  try {
    await work();
    ok = true;
    if (doneText) say(doneText);
  } catch (error) {
    say(error.message);
  }
  try { await refresh(); } catch (error) { say(error.message); }
  busy = false;
  document.body.style.cursor = "";
  return ok;
}

function prepare(data) {
  return { ...data,
    expenses: data.expenses.filter((e) => e.category !== IN_LIST),
    drafts: data.expenses.filter((e) => e.category === IN_LIST) };
}

// ---------- calculations ----------
function balancesOf(gid) {
  const balance = {};
  const add = (id, value) => (balance[id] = (balance[id] || 0) + value);
  membersOf(gid).forEach((id) => add(id, 0));
  for (const e of expensesOf(gid)) {
    add(e.paid_by, e.paise);
    splitsOf(e.id).forEach((s) => add(s.user_id, -s.paise));
  }
  for (const p of paymentsOf(gid)) {
    add(p.from_user, p.paise);
    add(p.to_user, -p.paise);
  }
  return balance;
}

// fewest payments: biggest debtor pays biggest receiver
function transfersFor(balance) {
  const owes = [], gets = [];
  for (const [id, value] of Object.entries(balance)) {
    if (value < 0) owes.push({ id, left: -value });
    if (value > 0) gets.push({ id, left: value });
  }
  const result = [];
  owes.sort((a, b) => b.left - a.left);
  gets.sort((a, b) => b.left - a.left);
  let i = 0, j = 0;
  while (i < owes.length && j < gets.length) {
    const paise = Math.min(owes[i].left, gets[j].left);
    result.push({ from: owes[i].id, to: gets[j].id, paise });
    owes[i].left -= paise;
    gets[j].left -= paise;
    if (!owes[i].left) i++;
    if (!gets[j].left) j++;
  }
  return result;
}

// expenses added after the last time everyone was fully settled
function currentExpenses(gid) {
  const events = [
    ...expensesOf(gid).map((e) => ({ time: Date.parse(e.created_at), expense: e })),
    ...paymentsOf(gid).map((p) => ({ time: Date.parse(p.created_at), payment: p })),
  ].sort((a, b) => a.time - b.time);
  const balance = {};
  const add = (id, value) => (balance[id] = (balance[id] || 0) + value);
  let current = [];
  for (const { expense, payment } of events) {
    if (expense) {
      current.push(expense);
      add(expense.paid_by, expense.paise);
      splitsOf(expense.id).forEach((s) => add(s.user_id, -s.paise));
    } else {
      add(payment.from_user, payment.paise);
      add(payment.to_user, -payment.paise);
      if (Object.values(balance).every((v) => v === 0)) current = [];
    }
  }
  return current;
}

// divide total by weights without losing a single paisa
function divide(total, weights) {
  const sum = weights.reduce((a, b) => a + b, 0);
  const exact = weights.map((w) => (total * w) / sum);
  const result = exact.map(Math.floor);
  let left = total - result.reduce((a, b) => a + b, 0);
  const order = exact.map((v, i) => [v - result[i], i]).sort((a, b) => b[0] - a[0]);
  for (let k = 0; left > 0; k++, left--) result[order[k % order.length][1]]++;
  return result;
}

// ---------- screen ----------
function render() {
  document.querySelectorAll(".page").forEach((s) => (s.hidden = s.id !== page));
  document.querySelectorAll("nav button").forEach((b) => b.classList.toggle("active", b.dataset.page === page));
  if (!user) return;
  renderHome();
  renderGroups();
  renderActivity();
  renderProfile();
}

function groupCard(g) {
  const count = membersOf(g.id).length;
  const total = expensesOf(g.id).length;
  return el("button", { type: "button", class: "group-card" + (g.id === groupId ? " active" : ""), onclick: () => selectGroup(g.id) },
    el("span", {}, g.name, el("small", {}, `${count} member${count === 1 ? "" : "s"} · ${total} expense${total === 1 ? "" : "s"}`)),
    el("span", { "aria-hidden": "true" }, "›"));
}

function selectGroup(id) {
  if (id !== groupId) resetForm();
  groupId = id;
  store("groupId", id);
  render();
}

function renderHome() {
  $("hello").textContent = `Hello, ${nameOf(user.id)}!`;
  $("quote").textContent = QUOTES[new Date().getDate() % QUOTES.length];

  let receive = 0, owe = 0;
  for (const g of db.groups) {
    const mine = balancesOf(g.id)[user.id] || 0;
    if (mine > 0) receive += mine; else owe -= mine;
  }
  $("receive").textContent = money(receive);
  $("owe").textContent = money(owe);
  $("banner").hidden = !(settings.reminder && owe > 0);
  $("banner").textContent = `Reminder: you have to pay ${money(owe)}.`;

  fill("homeGroups", db.groups.map(groupCard), "No groups yet. Create one in the Groups tab.");
  $("homeGroup").hidden = !groupById(groupId);
  $("goAdd").hidden = !groupById(groupId);

  const all = db.expenses.map((e) => ({ time: e.created_at, text: `${e.title} · ${nameOf(e.paid_by)} paid ${money(e.paise)}` }))
    .concat(db.payments.map((p) => ({ time: p.created_at, text: `${nameOf(p.from_user)} paid ${money(p.paise)} to ${nameOf(p.to_user)}` })))
    .sort((a, b) => Date.parse(b.time) - Date.parse(a.time)).slice(0, 5);
  fill("recent", all.map((x) => line(el("span", {}, x.text), el("span", { class: "muted" }, dayText(x.time)))), "Nothing yet.");

  const group = groupById(groupId);
  if (!group) { $("heroLabel").textContent = "Total"; $("heroTotal").textContent = money(0); return; }

  const members = membersOf(groupId);
  const current = currentExpenses(groupId);
  $("heroLabel").textContent = `Total in ${group.name}`;
  $("heroTotal").textContent = money(current.reduce((sum, e) => sum + e.paise, 0));

  const share = {};
  members.forEach((id) => (share[id] = 0));
  for (const e of current) {
    splitsOf(e.id).forEach((s) => (share[s.user_id] = (share[s.user_id] || 0) + s.paise));
  }
  const table = (values) => Object.keys(values).map((id) => line(el("span", {}, nameOf(id)), el("b", {}, money(values[id]))));
  fill("shares", table(share));
  renderFolders(members, current);

  fill("settle", transfersFor(balancesOf(groupId)).map((t) =>
    line(el("span", {}, `${nameOf(t.from)} has to pay ${money(t.paise)} to ${nameOf(t.to)}`),
      el("button", { type: "button", class: "small", onclick: () => settleUp(groupId, t) }, "Settle up"))),
  "All settled up.");

  renderForm();
  renderPending();
}

// one folder for each person: what they paid for and how it was split
function renderFolders(members, current) {
  const people = [...new Set([...members, ...current.map((e) => e.paid_by)])];
  fill("folders", people.map((id) => {
    const key = `${groupId}-${id}`;
    const open = $("folders").querySelector(`[data-key="${key}"]`)?.open;
    const items = current.filter((e) => e.paid_by === id);
    const total = items.reduce((sum, e) => sum + e.paise, 0);
    return el("details", { class: "card item", "data-key": key, open },
      el("summary", {},
        el("span", { class: "row" }, icon("folder"),
          el("span", {}, nameOf(id), el("small", {}, `${items.length} expense${items.length === 1 ? "" : "s"}`))),
        el("b", {}, money(total))),
      ...items.map((e) => el("div", { class: "folder-entry" },
        line(el("b", {}, e.title), el("b", {}, money(e.paise))),
        el("p", { class: "muted" }, `${dayText(e.created_at)} · split between:`),
        ...splitsOf(e.id).map((s) => line(el("span", {}, nameOf(s.user_id)), el("span", {}, money(s.paise)))),
        changeButtons(e))),
      items.length ? null : el("p", { class: "muted" }, "Nothing paid yet."));
  }));
}

function changeButtons(e) {
  if (!canChange(e)) return null;
  return el("div", { class: "row" },
    el("button", { type: "button", class: "outline", onclick: () => startEdit(e) }, "Edit"),
    el("button", { type: "button", class: "danger", onclick: () => {
      if (confirm(`Delete "${e.title}"?`)) run(() => api("delete_expense", { x: e.id }), "Expense deleted");
    } }, "Delete"));
}

function settleUp(gid, t) {
  if (db.drafts.some((e) => e.group_id === gid)) return say("Press Save all for the list first, then settle up");
  if (!confirm(`Has ${nameOf(t.from)} paid ${money(t.paise)} to ${nameOf(t.to)}?`)) return;
  run(() => api("record_settlement", { g: gid, p_from: t.from, p_to: t.to, p_paise: t.paise }), "Payment saved");
}

// ---------- add / edit expense ----------
let formKey = "";
function renderForm() {
  const members = membersOf(groupId);
  const mode = $("mode").value;
  const key = [groupId, mode, ...members.map((id) => id + nameOf(id))].join();
  if (key !== formKey) {
    const old = readInputs();
    const payer = $("payer").value;
    formKey = key;
    $("payer").replaceChildren(...members.map((id) => el("option", { value: id }, nameOf(id))));
    $("payer").value = members.includes(payer) ? payer : user.id;
    $("splitRows").replaceChildren(...members.map((id) => {
      const box = mode === "equal"
        ? el("input", { type: "checkbox", "data-id": id, onchange: preview })
        : el("input", { type: "number", min: "0", step: "0.01", "data-id": id, inputmode: "decimal",
            "aria-label": nameOf(id), placeholder: mode === "percent" ? "%" : "amount", oninput: preview });
      if (mode === "equal") {
        box.checked = old[id]?.checked ?? true;
        return el("div", { class: "split-row" }, el("label", {}, box, nameOf(id)));
      }
      box.value = old[id]?.mode === mode ? old[id].value : "";
      return el("div", { class: "split-row" }, el("span", {}, nameOf(id)), box);
    }), el("p", { class: "muted", id: "preview" }));
  }
  $("formTitle").textContent = editingId ? "Edit expense" : "Add expense";
  $("saveAll").textContent = editingId ? "Update expense" : "Save all";
  $("addList").hidden = !!editingId;
  $("cancelEdit").hidden = !editingId;
  preview();
}

function readInputs() {
  const result = {};
  $("splitRows").querySelectorAll("input").forEach((i) => {
    result[i.dataset.id] = { checked: i.type === "checkbox" ? i.checked : undefined, value: i.value,
      mode: i.type === "checkbox" ? "equal" : i.placeholder === "%" ? "percent" : "exact" };
  });
  return result;
}

// returns [{user_id, paise}] or throws a message
function computeShares(total) {
  const mode = $("mode").value;
  const inputs = [...$("splitRows").querySelectorAll("input")];
  let ids, parts;
  if (mode === "equal") {
    ids = inputs.filter((i) => i.checked).map((i) => i.dataset.id);
    if (!ids.length) throw new Error("Choose at least one person");
    parts = divide(total, ids.map(() => 1));
  } else {
    const values = inputs.map((i) => Number(i.value || 0));
    if (values.some((v) => !Number.isFinite(v) || v < 0)) throw new Error("Values cannot be negative");
    const chosen = inputs.map((i, n) => [i.dataset.id, values[n]]).filter(([, v]) => v > 0);
    ids = chosen.map(([id]) => id);
    const weights = chosen.map(([, v]) => v);
    const sum = weights.reduce((a, b) => a + b, 0);
    if (!ids.length) throw new Error("Enter the split values");
    if (mode === "exact") {
      parts = weights.map(toPaise);
      const got = parts.reduce((a, b) => a + b, 0);
      if (got !== total) throw new Error(`Exact amounts add to ${money(got)}, but the total is ${money(total)}`);
    } else {
      if (Math.abs(sum - 100) > 0.001) throw new Error(`Percentages add to ${+sum.toFixed(2)}, they must be 100`);
      parts = divide(total, weights);
    }
  }
  return ids.map((id, n) => ({ user_id: id, paise: parts[n] }));
}

function preview() {
  const box = $("preview");
  if (!box) return;
  const total = toPaise($("amount").value);
  if (!(total > 0)) { box.textContent = ""; return; }
  try {
    box.textContent = computeShares(total).map((s) => `${nameOf(s.user_id)}: ${money(s.paise)}`).join(", ");
  } catch (error) {
    box.textContent = error.message;
  }
}

function readForm() {
  const title = $("title").value.trim();
  const paise = toPaise($("amount").value);
  if (!title) throw new Error("Enter the expense name");
  if (!(paise > 0) || paise > 1000000000) throw new Error("Enter a valid amount");
  return { p_group: groupId, p_title: title, p_category: "Other", p_payer: $("payer").value,
    p_paise: paise, p_shares: computeShares(paise) };
}

function resetForm() {
  editingId = null;
  $("title").value = "";
  $("amount").value = "";
  $("mode").value = "equal";
  $("splitRows").replaceChildren();
  formKey = "";
}

// Add to list: stored for everyone to see, but not counted yet
async function addToList() {
  if (busy) return;
  let values;
  try {
    values = readForm();
  } catch (error) {
    return say(error.message);
  }
  if (await run(() => api("save_expense", { p_id: null, ...values, p_category: IN_LIST }))) {
    resetForm();
    render();
  }
}

function renderPending() {
  const items = db.drafts.filter((e) => e.group_id === groupId);
  $("pendingBox").hidden = !items.length;
  fill("pending", items.map((e) => line(
    el("div", {}, `${e.title}: ${nameOf(e.paid_by)} paid ${money(e.paise)}`,
      el("div", { class: "muted" }, splitsOf(e.id).map((s) => `${nameOf(s.user_id)} ${money(s.paise)}`).join(", "))),
    canChange(e) ? el("button", { type: "button", class: "small outline", onclick: () =>
      run(() => api("delete_expense", { x: e.id }), "Removed from list") }, "Remove") : null)));
}

// Save all: counts the listed items (and whatever is typed in the form)
async function saveAll(event) {
  event.preventDefault();
  if (busy) return;
  let typed = null;
  try {
    if (editingId || $("title").value.trim() || $("amount").value) typed = readForm();
  } catch (error) {
    return say(error.message);
  }
  if (editingId) {
    if (await run(() => api("save_expense", { p_id: editingId, ...typed }))) { resetForm(); render(); }
    return;
  }
  const listed = db.drafts.filter((e) => e.group_id === groupId);
  const mine = listed.filter(canChange);
  if (!typed && !mine.length) return say(listed.length ? "The person who added these, or the admin, can save them" : "Add an expense first");
  const done = await run(async () => {
    if (typed) {
      await api("save_expense", { p_id: null, ...typed });
      resetForm();
    }
    for (const e of mine) {
      await api("save_expense", { p_id: e.id, p_group: e.group_id, p_title: e.title, p_category: "Other",
        p_payer: e.paid_by, p_paise: e.paise, p_shares: splitsOf(e.id).map((s) => ({ user_id: s.user_id, paise: s.paise })) });
    }
  });
  if (done) render();
}

function startEdit(e) {
  selectGroup(e.group_id);
  resetForm();
  editingId = e.id;
  page = "home";
  $("title").value = e.title;
  $("amount").value = (e.paise / 100).toFixed(2);
  $("mode").value = "exact";
  render();
  $("payer").value = e.paid_by;
  const splits = splitsOf(e.id);
  $("splitRows").querySelectorAll("input").forEach((i) => {
    const s = splits.find((x) => x.user_id === i.dataset.id);
    i.value = s ? (s.paise / 100).toFixed(2) : "";
  });
  preview();
  $("expenseForm").scrollIntoView();
}

// ---------- groups ----------
function renderGroups() {
  $("groupCount").textContent = `${db.groups.length} group${db.groups.length === 1 ? "" : "s"}`;
  fill("groupList", db.groups.map(groupCard), "No groups yet.");
  const group = groupById(groupId);
  $("selected").hidden = !group;
  if (!group) return;
  const admin = group.created_by === user.id;
  const members = membersOf(groupId);
  $("selectedTitle").textContent = `Selected group: ${group.name}`;
  $("memberCount").textContent = `${members.length} member${members.length === 1 ? "" : "s"}`;
  fill("memberList", members.map((id) => line(
    el("div", { class: "row" },
      el("span", { class: "avatar" }, icon("user")),
      el("div", {}, nameOf(id), id === group.created_by ? el("div", { class: "muted" }, "Group admin") : null)),
    admin && id !== user.id
      ? el("details", { class: "menu" }, el("summary", { "aria-label": "Options for " + nameOf(id) }, "..."),
          el("button", { type: "button", class: "small danger", onclick: () => removeMember(group, id) }, "Remove"))
      : null)));
  $("inviteLink").value = `${location.origin}/?join=${group.invite_code}`;
  if ($("renameName").dataset.group !== String(group.id) || document.activeElement !== $("renameName")) {
    $("renameName").value = group.name;
    $("renameName").dataset.group = group.id;
  }
  $("renameForm").hidden = !admin;
  $("resetLink").hidden = !admin;
  $("deleteGroup").hidden = !admin;
  $("leaveGroup").hidden = admin;
}

function icon(name) {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  const use = document.createElementNS(ns, "use");
  svg.setAttribute("class", "icon");
  use.setAttribute("href", "#i-" + name);
  svg.append(use);
  return svg;
}

function removeMember(group, id) {
  const balance = balancesOf(group.id)[id] || 0;
  const self = id === user.id;
  const who = self ? "You" : nameOf(id);
  if (balance !== 0) {
    alert(`${who} still ${self ? "have" : "has"} to ${balance < 0 ? "pay" : "receive"} ${money(Math.abs(balance))}. Settle up first, then try again.`);
    return;
  }
  if (!confirm(self ? `Leave ${group.name}?` : `Remove ${who} from ${group.name}?`)) return;
  run(() => api("remove_member", { g: group.id, u: id }), self ? "You left the group" : "Member removed");
}

async function copyLink() {
  try {
    await navigator.clipboard.writeText($("inviteLink").value);
    say("Invite link copied");
  } catch {
    $("inviteLink").select();
    say("Press Ctrl+C to copy the selected link");
  }
}

async function shareLink() {
  if (!navigator.share) return copyLink();
  try {
    await navigator.share({ title: "Expense Splitter", text: `Join my group ${groupById(groupId).name}`, url: $("inviteLink").value });
  } catch { /* share window was closed */ }
}

// ---------- activity ----------
const canChange = (e) => {
  const active = membersOf(e.group_id);
  const involved = [e.paid_by, ...splitsOf(e.id).map((s) => s.user_id)];
  return involved.every((id) => active.includes(id)) &&
    [e.paid_by, e.created_by, groupById(e.group_id)?.created_by].includes(user.id);
};

function byDate(items, makeNode) {
  const nodes = [];
  let day = "";
  [...items].sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at)).forEach((item) => {
    if (dayKey(item.created_at) !== day) {
      day = dayKey(item.created_at);
      nodes.push(el("div", { class: "date" }, dayText(item.created_at)));
    }
    nodes.push(makeNode(item));
  });
  return nodes;
}

function expenseNode(e) {
  const open = $("expensePanel").querySelector(`[data-id="${e.id}"]`)?.open;
  return el("details", { class: "card item", "data-id": e.id, open },
    el("summary", {},
      el("span", {}, e.title, el("small", {}, `${groupById(e.group_id)?.name} · paid by ${nameOf(e.paid_by)}`)),
      el("b", {}, money(e.paise))),
    ...splitsOf(e.id).map((s) => line(el("span", {}, nameOf(s.user_id) + "'s share"), el("span", {}, money(s.paise)))),
    e.created_by ? el("p", { class: "muted" }, "Added by " + nameOf(e.created_by)) : null,
    changeButtons(e));
}

function renderActivity() {
  const text = $("searchText").value.trim().toLowerCase();
  const date = $("searchDate").value;
  const match = (item, words) => (!date || dayKey(item.created_at) === date) && (!text || words.join(" ").toLowerCase().includes(text));

  const expenses = db.expenses.filter((e) =>
    match(e, [e.title, nameOf(e.paid_by), groupById(e.group_id)?.name]));
  const payments = db.payments.filter((p) => match(p, [nameOf(p.from_user), nameOf(p.to_user), groupById(p.group_id)?.name]));

  fill("expensePanel", byDate(expenses, expenseNode), "No expenses found.");
  fill("paymentPanel", byDate(payments, (p) => el("div", { class: "card" },
    `${nameOf(p.from_user)} paid ${money(p.paise)} to ${nameOf(p.to_user)}`,
    el("div", { class: "muted" }, groupById(p.group_id)?.name || ""))), "No payments found.");
  $("expensePanel").hidden = tab !== "expenses";
  $("paymentPanel").hidden = tab !== "payments";
  document.querySelectorAll(".tab").forEach((b) => b.classList.toggle("active", b.dataset.tab === tab));

  const months = {};
  for (const e of db.expenses) {
    const month = dayKey(e.created_at).slice(0, 7);
    months[month] = (months[month] || 0) + e.paise;
  }
  const biggest = Math.max(1, ...Object.values(months));
  fill("monthly", Object.keys(months).sort().reverse().slice(0, 6).map((m) => el("div", {},
    el("div", { class: "row between" },
      el("span", {}, new Date(m + "-15").toLocaleDateString("en-IN", { month: "long", year: "numeric" })),
      el("b", {}, money(months[m]))),
    el("div", { class: "bar", style: `width:${(months[m] / biggest) * 100}%` }))), "No expenses yet.");
}

function showTab(name) {
  if (name === tab) return;
  tab = name;
  renderActivity();
  const panel = $(name === "expenses" ? "expensePanel" : "paymentPanel");
  panel.classList.remove("slide");
  void panel.offsetWidth; // restart the animation
  panel.classList.add("slide");
}

// ---------- profile and export ----------
function renderProfile() {
  $("myName").textContent = nameOf(user.id);
  $("profileEmail").textContent = user.email;
  if (document.activeElement !== $("profileName")) $("profileName").value = nameOf(user.id);
}

function reportRows() {
  const rows = [["Date", "Type", "Group", "Name", "Paid by", "Paid to / shared by", "Amount (₹)"]];
  db.expenses.forEach((e) => rows.push([dayKey(e.created_at), "Expense", groupById(e.group_id)?.name, e.title,
    nameOf(e.paid_by), splitsOf(e.id).map((s) => `${nameOf(s.user_id)} ${(s.paise / 100).toFixed(2)}`).join("; "), (e.paise / 100).toFixed(2)]));
  db.payments.forEach((p) => rows.push([dayKey(p.created_at), "Payment", groupById(p.group_id)?.name, "",
    nameOf(p.from_user), nameOf(p.to_user), (p.paise / 100).toFixed(2)]));
  return rows;
}

function downloadCsv() {
  // a leading = + - @ could run as a formula in Excel, so add ' before it
  const cell = (v) => {
    let s = String(v ?? "");
    if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
    return `"${s.replace(/"/g, '""')}"`;
  };
  const csv = "\uFEFF" + reportRows().map((r) => r.map(cell).join(",")).join("\r\n");
  const link = el("a", { href: URL.createObjectURL(new Blob([csv], { type: "text/csv" })), download: "expenses.csv" });
  document.body.append(link);
  link.click();
  link.remove();
}

function printReport() {
  const [head, ...rows] = reportRows();
  $("report").replaceChildren(el("h1", {}, "Expense Splitter report"), el("table", {},
    el("tr", {}, ...head.map((h) => el("th", {}, h))),
    ...rows.map((r) => el("tr", {}, ...r.map((c) => el("td", {}, String(c ?? "")))))));
  window.print();
}

function applySettings() {
  document.body.classList.toggle("dark", settings.dark);
  $("reminder").checked = settings.reminder;
  $("dark").checked = settings.dark;
}
function changeSetting(key, value) {
  settings[key] = value;
  store("settings", settings);
  applySettings();
  formKey = "";
  render();
}

// ---------- login ----------
async function auth(signingUp) {
  const email = $("email").value.trim();
  const password = $("password").value;
  const name = $("username").value.trim();
  if (!email || password.length < 6) return say("Enter email and a password of 6 or more characters");
  if (signingUp && !name) return say("Enter your name to sign up");
  const { data, error } = signingUp
    ? await sb.auth.signUp({ email, password, options: { data: { name } } })
    : await sb.auth.signInWithPassword({ email, password });
  if (error) return say(error.message);
  if (signingUp && !data.session) say("Check your email to confirm, then log in");
}

async function start(session) {
  const next = session?.user || null;
  const same = next?.id === user?.id;
  user = next;
  $("auth").hidden = !!user;
  $("app").hidden = !user;
  if (!user) {
    db = { profiles: [], groups: [], members: [], expenses: [], splits: [], payments: [] };
    page = "home";
    resetForm();
    return;
  }
  if (same) return;
  $("authForm").reset();
  const code = load("joinCode", null);
  if (code) {
    store("joinCode", null);
    await run(async () => { groupId = await api("join_group", { code }); }, "You joined the group");
  } else {
    try { await refresh(); } catch (error) { say(error.message); }
  }
}

// ---------- buttons ----------
function setup() {
  const join = new URLSearchParams(location.search).get("join");
  if (join) {
    store("joinCode", join);
    history.replaceState(null, "", location.pathname);
    say("Log in or sign up to join the group");
  }
  applySettings();

  $("authForm").onsubmit = (e) => { e.preventDefault(); auth(false); };
  $("signupBtn").onclick = () => auth(true);
  $("logout").onclick = () => sb.auth.signOut();

  document.querySelectorAll("nav button").forEach((b) => (b.onclick = () => {
    page = b.dataset.page;
    render();
    scrollTo(0, 0);
    refresh().catch((error) => say(error.message));
  }));
  setInterval(sync, 4000);
  addEventListener("focus", sync);
  document.addEventListener("visibilitychange", sync);

  $("goAdd").onclick = () => { $("expenseForm").scrollIntoView({ behavior: "smooth" }); $("title").focus({ preventScroll: true }); };
  $("expenseForm").onsubmit = saveAll;
  $("addList").onclick = addToList;
  $("cancelEdit").onclick = () => { resetForm(); render(); };
  $("mode").onchange = () => renderForm();
  $("amount").oninput = preview;

  $("showCreate").onclick = () => { $("createForm").hidden = !$("createForm").hidden; $("groupName").focus(); };
  $("createForm").onsubmit = (e) => {
    e.preventDefault();
    run(async () => {
      const id = await api("create_group", { group_name: $("groupName").value });
      resetForm();
      groupId = id;
      $("createForm").reset();
      $("createForm").hidden = true;
    }, "Group created. Your invite link is ready below.");
  };
  $("showAdd").onclick = () => { $("addForm").hidden = !$("addForm").hidden; $("memberEmail").focus(); };
  $("addForm").onsubmit = (e) => {
    e.preventDefault();
    run(async () => {
      await api("add_member", { g: groupId, member_email: $("memberEmail").value });
      $("addForm").reset();
    }, "Member added");
  };
  $("renameForm").onsubmit = (e) => {
    e.preventDefault();
    run(() => api("rename_group", { g: groupId, new_name: $("renameName").value }), "Group name saved");
  };
  $("copyLink").onclick = copyLink;
  $("shareLink").onclick = shareLink;
  $("resetLink").onclick = () => confirm("Make a new link? The old link will stop working.") &&
    run(() => api("reset_invite", { g: groupId }), "New invite link is ready");
  $("deleteGroup").onclick = () => {
    const group = groupById(groupId);
    if (!confirm(`Delete "${group.name}" with all its expenses and payments? This cannot be undone.`)) return;
    run(async () => { await api("delete_group", { g: group.id }); resetForm(); }, "Group deleted");
  };
  $("leaveGroup").onclick = () => removeMember(groupById(groupId), user.id);

  document.querySelectorAll(".tab").forEach((b) => (b.onclick = () => showTab(b.dataset.tab)));
  let startX = 0, startY = 0;
  $("swipe").addEventListener("pointerdown", (e) => { startX = e.clientX; startY = e.clientY; });
  $("swipe").addEventListener("pointerup", (e) => {
    const dx = e.clientX - startX;
    if (Math.abs(dx) > 60 && Math.abs(dx) > Math.abs(e.clientY - startY)) showTab(dx < 0 ? "payments" : "expenses");
  });
  $("searchBtn").onclick = () => { $("filters").hidden = !$("filters").hidden; };
  $("searchText").oninput = $("searchDate").onchange = renderActivity;
  $("clearSearch").onclick = () => {
    $("searchText").value = $("searchDate").value = "";
    renderActivity();
  };

  $("editName").onclick = () => { $("setPersonal").open = true; $("profileName").focus(); };
  $("nameForm").onsubmit = (e) => {
    e.preventDefault();
    run(() => api("update_name", { new_name: $("profileName").value }), "Name saved");
  };
  $("reminder").onchange = () => changeSetting("reminder", $("reminder").checked);
  $("dark").onchange = () => changeSetting("dark", $("dark").checked);
  $("csvBtn").onclick = downloadCsv;
  $("pdfBtn").onclick = printReport;
  $("passwordForm").onsubmit = async (e) => {
    e.preventDefault();
    const { error } = await sb.auth.updateUser({ password: $("newPassword").value });
    say(error ? error.message : "Password changed");
    if (!error) $("passwordForm").reset();
  };

  // setTimeout: Supabase does not allow other Supabase calls directly inside this callback
  sb.auth.onAuthStateChange((event, session) => setTimeout(() => start(session), 0));
}

setup();
