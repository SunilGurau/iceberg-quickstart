// Iceberg Metadata Explorer - frontend (no build step, no dependencies)
"use strict";

const $ = (sel) => document.querySelector(sel);
const state = {
  table: null,
  tree: null,
  selectedSnapshot: null,   // null = follow the current snapshot
  pointer: null,            // last seen metadata location
  mode: "copy-on-write",
  op: "update",
  selectedNode: null,
  busy: false,
};

// ------------------------------------------------------------------ helpers
const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
const shortId = (id) => (id == null ? "—" : "…" + String(id).slice(-6));
const fileName = (p) => (p || "").split("/").pop();
const relPath = (p) => (state.tree && p && p.startsWith(state.tree.location) ? p.slice(state.tree.location.length + 1) : p);
const bytes = (n) => (n == null ? "—" : n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1048576).toFixed(2)} MB`);
const time = (ms) => new Date(ms).toLocaleTimeString();
const middle = (s, n = 34) => (s.length <= n ? s : s.slice(0, Math.ceil(n / 2) - 1) + "…" + s.slice(-Math.floor(n / 2)));

async function api(path, opts) {
  const res = await fetch(path, opts);
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.detail || res.statusText);
  return body;
}

function toast(msg) {
  const t = $("#toast");
  t.textContent = msg;
  t.classList.add("show");
  clearTimeout(toast._h);
  toast._h = setTimeout(() => t.classList.remove("show"), 4200);
}

// ------------------------------------------------------------------ tables
async function loadTables(select) {
  const { tables } = await api("/api/tables");
  const sel = $("#tableSelect");
  sel.innerHTML = tables.length ? tables.map((t) => `<option>${esc(t)}</option>`).join("") : `<option value="">(no tables – create a demo table)</option>`;
  const want = select || state.table || localStorage.getItem("viz.table") || (tables.includes("lab.viz_demo") ? "lab.viz_demo" : tables[0]);
  if (want && tables.includes(want)) sel.value = want;
  await selectTable(sel.value || null);
}

async function selectTable(name) {
  state.table = name;
  state.selectedSnapshot = null;
  state.selectedNode = null;
  state.pointer = null;
  if (name) localStorage.setItem("viz.table", name);
  clearDetail();
  await loadTree();
  setTemplate();
}

// ------------------------------------------------------------------ tree
async function loadTree() {
  if (!state.table) {
    state.tree = null;
    $("#tree").innerHTML = `<div class="empty-tree">No table selected. Click <b>New demo table</b> to create one.</div>`;
    $("#timeline").innerHTML = "";
    return;
  }
  const q = state.selectedSnapshot ? `?snapshot_id=${state.selectedSnapshot}` : "";
  const tree = await api(`/api/tables/${encodeURIComponent(state.table)}/tree${q}`);
  state.tree = tree;
  state.pointer = tree.catalog.metadata_location;
  renderTimeline();
  renderTree();
  renderModeInfo();
  openFromHash();
}

// Deep link: #open=metadata | mlist | manifest:0 | file:0:1 | rows  opens that node's details once
function openFromHash() {
  const m = location.hash.match(/open=([\w:]+)/);
  if (!m) return;
  history.replaceState(null, "", location.pathname + location.search);
  const [node, a, b] = m[1].split(":");
  if (node === "rows") return showRows().catch((e) => toast(e.message));
  let sel = `#tree [data-node="${node}"]`;
  if (a !== undefined) sel += `[data-idx="${a}"]`;
  if (b !== undefined) sel += `[data-j="${b}"]`;
  document.querySelector(sel)?.click();
}

function lineage(tree) {
  const byId = new Map(tree.snapshots.map((s) => [s.snapshot_id, s]));
  const set = new Set();
  let cur = tree.metadata.current_snapshot_id;
  while (cur != null && byId.has(cur)) { set.add(cur); cur = byId.get(cur).parent_snapshot_id; }
  return set;
}

function renderTimeline() {
  const t = state.tree;
  const main = lineage(t);
  const viewing = t.snapshot ? t.snapshot.snapshot_id : null;
  const snaps = [...t.snapshots].sort((a, b) => a.sequence_number - b.sequence_number || a.timestamp_ms - b.timestamp_ms);
  $("#timeline").innerHTML = snaps.length
    ? snaps.map((s, i) => {
        const sm = s.summary || {};
        const delta = [
          sm["added-data-files"] && `<span style="color:var(--added)">+${sm["added-data-files"]} data</span>`,
          sm["deleted-data-files"] && `<span style="color:var(--deleted)">−${sm["deleted-data-files"]} data</span>`,
          sm["added-delete-files"] && `<span style="color:var(--delfile)">+${sm["added-delete-files"]} del</span>`,
          sm["removed-delete-files"] && `<span style="color:var(--muted)">−${sm["removed-delete-files"]} del</span>`,
        ].filter(Boolean).join(" ");
        const refs = s.refs.map((r) => `<span class="ref ${t.metadata.refs[r].type === "tag" ? "tag" : ""}">${esc(r)}</span>`).join("");
        return `${i ? '<div class="arrow">→</div>' : ""}
          <div class="snap ${s.snapshot_id === viewing ? "sel" : ""} ${main.has(s.snapshot_id) ? "" : "off-lineage"}"
               data-id="${s.snapshot_id}" title="snapshot ${s.snapshot_id}\nparent ${s.parent_snapshot_id ?? "none"}\nsequence ${s.sequence_number}${main.has(s.snapshot_id) ? "" : "\n(not an ancestor of the current snapshot)"}">
            <div class="refs">${refs}</div>
            <div class="op ${esc(s.operation)}">${esc(s.operation)}</div>
            <div class="sid">${shortId(s.snapshot_id)} · seq ${s.sequence_number} · ${time(s.timestamp_ms)}</div>
            <div class="delta">${delta || '<span class="muted">metadata only</span>'}</div>
          </div>`;
      }).join("")
    : `<span class="muted">No snapshots yet: the table is empty.</span>`;
  const note = !t.snapshot ? "" : viewing === t.metadata.current_snapshot_id
    ? "viewing the current snapshot (follows new commits)"
    : "viewing a historical snapshot: click the current one to follow new commits again";
  $("#timelineNote").textContent = note;
  document.querySelectorAll(".snap").forEach((el) =>
    el.addEventListener("click", () => {
      const id = el.dataset.id;
      state.selectedSnapshot = id === String(state.tree.metadata.current_snapshot_id) ? null : id;
      state.selectedNode = null;
      loadTree().catch((e) => toast(e.message));
    })
  );
  const sel = document.querySelector(".snap.sel");
  if (sel) sel.scrollIntoView({ block: "nearest", inline: "nearest" });
}

// An entry keeps status ADDED inside the manifest it was written to, even when later snapshots
// reuse that manifest. For the picture, "added" means added *by the snapshot being viewed*.
function effStatus(e, snap) {
  if (e.status === "ADDED" && String(e.snapshot_id) !== String(snap.snapshot_id)) return "existing";
  return e.status.toLowerCase();
}

function kv(pairs) {
  return `<div class="kv">${pairs.filter(Boolean).map(([k, v]) => `<span>${esc(k)}</span><span>${v}</span>`).join("")}</div>`;
}

function renderTree() {
  const t = state.tree;
  const el = $("#tree");
  const snap = t.snapshot;
  const rows = Math.max(1, t.manifests.length);
  const span = `grid-row: 1 / span ${rows}`;
  let html = "";

  html += `<div class="node n-catalog" style="${span}" data-node="catalog">
      <div class="kind">REST catalog</div>
      <div class="name">${esc(t.table)}</div>
      ${kv([["pointer", esc(middle(fileName(t.catalog.metadata_location), 22))], ["uri", esc(t.catalog.uri.replace("http://", ""))]])}
    </div>`;

  const m = t.metadata;
  html += `<div class="node n-metadata" style="${span}" data-node="metadata">
      <div class="kind">metadata.json</div>
      <div class="name">${esc(middle(fileName(m.path), 30))}</div>
      ${kv([
        ["format", "v" + m.format_version],
        ["current snapshot", shortId(m.current_snapshot_id)],
        ["snapshots", t.snapshots.length],
        ["last seq #", m.last_sequence_number],
        ["schemas / specs", `${m.schemas} / ${m.specs}`],
        ["partitioning", esc(m.partition_spec.replace(/\s+/g, " ").replace(/^\[\s*\]$/, "none"))],
        ["size", bytes(m.size)],
      ])}
      <div class="badges">${Object.entries(m.write_modes).map(([k, v]) => `<span class="badge ${v === "merge-on-read" ? "delfile" : ""}">${k}: ${v === "merge-on-read" ? "MOR" : "COW"}</span>`).join("")}</div>
    </div>`;

  if (!snap) {
    html += `<div class="empty-tree" style="grid-column: 3 / -1">No snapshot yet: insert some rows to create the first manifest list.</div>`;
    el.innerHTML = html;
    drawEdges();
    bindNodes();
    return;
  }

  html += `<div class="node n-mlist" style="${span}" data-node="mlist">
      <div class="kind">Manifest list</div>
      <div class="name">${esc(middle(fileName(snap.manifest_list), 30))}</div>
      ${kv([
        ["snapshot", shortId(snap.snapshot_id)],
        ["operation", `<b>${esc(snap.operation)}</b>`],
        ["sequence #", snap.sequence_number],
        ["manifests", t.manifests.length],
        ["total rows", esc(snap.summary["total-records"] ?? "—")],
        ["size", bytes(snap.manifest_list_size)],
      ])}
    </div>`;

  t.manifests.forEach((mf, i) => {
    const isNew = mf.added_snapshot_id === snap.snapshot_id;
    const deletes = mf.content === "DELETES";
    html += `<div class="node n-manifest ${deletes ? "deletes" : ""}" style="grid-row:${i + 1}" data-node="manifest" data-idx="${i}">
        <div class="kind">${deletes ? "Delete manifest" : "Data manifest"}</div>
        <div class="name">${esc(middle(fileName(mf.path), 30))}</div>
        ${kv([
          ["files", `<span style="color:var(--added)">+${mf.added_files_count}</span> · ${mf.existing_files_count} · <span style="color:var(--deleted)">−${mf.deleted_files_count}</span>`],
          ["added by", shortId(mf.added_snapshot_id)],
          ["sequence #", mf.sequence_number],
          ["spec", mf.partition_spec_id],
        ])}
        <div class="badges">${isNew ? '<span class="badge new">NEW</span>' : '<span class="badge existing">reused</span>'}</div>
      </div>`;

    const files = mf.entries.map((e, j) => {
      const isDel = e.content !== "DATA";
      const status = effStatus(e, snap);
      const part = Object.entries(e.partition || {}).map(([k, v]) => `${k}=${v}`).join(", ");
      const label = e.content === "DATA" ? "data" : e.content === "POSITION_DELETES" ? "position deletes" : "equality deletes";
      return `<div class="node n-file ${status} ${isDel ? "delfile" : ""}" data-node="file" data-idx="${i}" data-j="${j}" data-path="${esc(e.file_path)}">
          <div class="row1">
            <span class="name" title="${esc(relPath(e.file_path))}">${esc(middle(fileName(e.file_path), 40))}</span>
          </div>
          <div class="meta">${esc(label)} · ${e.record_count} row${e.record_count === 1 ? "" : "s"} · ${bytes(e.file_size_in_bytes)}${part ? " · " + esc(part) : ""}</div>
          <div class="badges">
            <span class="badge ${status}" title="manifest entry status: ${e.status}, by snapshot ${e.snapshot_id}">${status === "existing" ? "EXISTING" : e.status}</span>
            ${isDel ? `<span class="badge delfile">${e.content === "POSITION_DELETES" ? "POS DELETES" : "EQ DELETES"}</span>` : ""}
            <span class="badge">seq ${e.data_sequence_number}</span>
            ${e.exists_in_storage ? "" : '<span class="badge missing">file gone</span>'}
          </div>
        </div>`;
    }).join("");
    const more = mf.truncated ? `<div class="muted">… ${mf.truncated} more entries</div>` : "";
    html += `<div class="files" style="grid-row:${i + 1}">${files || '<div class="muted">(no entries)</div>'}${more}</div>`;
  });

  el.innerHTML = html;
  drawEdges();
  bindNodes();
}

// SVG connectors between the cards
function drawEdges() {
  const tree = $("#tree");
  tree.querySelector("svg.edges")?.remove();
  const box = tree.getBoundingClientRect();
  const pos = (n) => {
    const r = n.getBoundingClientRect();
    return { l: r.left - box.left, r: r.right - box.left, t: r.top - box.top, b: r.bottom - box.top, cy: r.top - box.top + r.height / 2 };
  };
  const paths = [];
  const link = (a, b, color, opts = {}) => {
    if (!a || !b) return;
    const p = pos(a), q = pos(b);
    const x1 = p.r, y1 = p.cy, x2 = q.l, y2 = q.cy, dx = Math.max(24, (x2 - x1) / 2);
    paths.push(`<path d="M${x1},${y1} C${x1 + dx},${y1} ${x2 - dx},${y2} ${x2},${y2}" stroke="${color}" stroke-width="${opts.w || 1.6}" fill="none" ${opts.dash ? `stroke-dasharray="${opts.dash}"` : ""} opacity="${opts.o || 0.75}"/>`);
    paths.push(`<circle cx="${x2}" cy="${y2}" r="2.6" fill="${color}" opacity="${opts.o || 0.75}"/>`);
  };
  const q = (s) => tree.querySelector(s);
  link(q('[data-node="catalog"]'), q('[data-node="metadata"]'), "#475569", { w: 2 });
  link(q('[data-node="metadata"]'), q('[data-node="mlist"]'), "#2563eb", { w: 2 });
  tree.querySelectorAll('[data-node="manifest"]').forEach((mn) => {
    link(q('[data-node="mlist"]'), mn, "#7c3aed");
    tree.querySelectorAll(`[data-node="file"][data-idx="${mn.dataset.idx}"]`).forEach((fn) => {
      const st = fn.classList.contains("added") ? "#16a34a" : fn.classList.contains("deleted") ? "#dc2626" : "#94a3b8";
      link(mn, fn, st, { w: 1.3, dash: fn.classList.contains("deleted") ? "4 3" : null });
    });
  });
  // delete file -> the data file it masks (curve on the right-hand side)
  const dataByPath = new Map();
  tree.querySelectorAll('[data-node="file"]:not(.delfile)').forEach((n) => dataByPath.set(n.dataset.path, n));
  (state.tree.manifests || []).forEach((mf, i) =>
    mf.entries.forEach((e, j) => {
      if (!e.references_data_file || e.status === "DELETED") return;
      const from = q(`[data-node="file"][data-idx="${i}"][data-j="${j}"]`);
      const to = dataByPath.get(e.references_data_file);
      if (!from || !to) return;
      const p = pos(from), r = pos(to);
      const x = Math.max(p.r, r.r), bulge = 46;
      paths.push(`<path d="M${p.r},${p.cy} C${x + bulge},${p.cy} ${x + bulge},${r.cy} ${r.r},${r.cy}" stroke="#e11d48" stroke-width="1.8" fill="none" stroke-dasharray="5 4"/>`);
      paths.push(`<circle cx="${r.r}" cy="${r.cy}" r="3" fill="#e11d48"/>`);
    })
  );
  const svg = `<svg class="edges" width="${tree.scrollWidth + 80}" height="${tree.scrollHeight}">${paths.join("")}</svg>`;
  tree.insertAdjacentHTML("afterbegin", svg);
}

function bindNodes() {
  document.querySelectorAll("#tree .node").forEach((n) =>
    n.addEventListener("click", () => {
      document.querySelectorAll("#tree .node.sel").forEach((x) => x.classList.remove("sel"));
      n.classList.add("sel");
      showNode(n.dataset).catch((e) => setDetail(`<h2>Error</h2><p class="explain">${esc(e.message)}</p>`));
    })
  );
}

// ------------------------------------------------------------------ detail panel
function setDetail(html) { $("#detail").innerHTML = html; $("#detail").scrollTop = 0; }
function clearDetail() {
  setDetail(`<div class="detail-empty"><h3>Click any node</h3>
    <p>Open the raw <b>metadata.json</b>, the <b>manifest list</b> and <b>manifest</b> entries with their column stats, or the rows inside a <b>data / delete file</b>.</p>
    <p>Pick a write mode and an operation above, then commit and watch the tree change.</p></div>`);
}

function jsonTree(value, key, depth = 0) {
  const k = key != null ? `<span class="k">${esc(JSON.stringify(key))}</span>: ` : "";
  if (value === null) return `<div class="leaf">${k}<span class="z">null</span></div>`;
  if (Array.isArray(value) || typeof value === "object") {
    const entries = Array.isArray(value) ? value.map((v, i) => [i, v]) : Object.entries(value);
    const [o, c] = Array.isArray(value) ? ["[", "]"] : ["{", "}"];
    if (!entries.length) return `<div class="leaf">${k}${o}${c}</div>`;
    const open = depth < 2 && !(Array.isArray(value) && entries.length > 8) ? "open" : "";
    return `<details ${open}><summary>${k}${o} <span class="cnt">${entries.length} ${Array.isArray(value) ? "items" : "keys"}</span></summary>${entries
      .map(([kk, v]) => jsonTree(v, Array.isArray(value) ? null : kk, depth + 1)).join("")}<div>${c}</div></details>`;
  }
  const cls = typeof value === "string" ? "s" : typeof value === "number" ? "n" : "b";
  return `<div class="leaf">${k}<span class="${cls}">${esc(JSON.stringify(value))}</span></div>`;
}

function grid(cols, rows, opts = {}) {
  return `<table class="grid"><thead><tr>${cols.map((c) => `<th>${esc(c.label ?? c)}</th>`).join("")}</tr></thead><tbody>${rows
    .map((r, i) => `<tr class="${opts.rowClass ? opts.rowClass(r, i) : ""}" ${opts.rowAttr ? opts.rowAttr(r, i) : ""} ${opts.rowTitle ? `title="${esc(opts.rowTitle(r, i))}"` : ""}>${cols
      .map((c) => `<td>${typeof c.get === "function" ? c.get(r, i) : esc(fmt(r[c.key ?? c]))}</td>`).join("")}</tr>`).join("")}</tbody></table>`;
}
const fmt = (v) => (v === null || v === undefined ? "null" : typeof v === "object" ? JSON.stringify(v) : String(v));

async function showNode(d) {
  const t = state.tree;
  if (d.node === "catalog") {
    setDetail(`<h2>Catalog entry</h2><div class="path">${esc(t.catalog.uri)}/v1/namespaces/${esc(t.table.split(".")[0])}/tables/${esc(t.table.split(".")[1])}</div>
      <p class="explain">The catalog stores <b>one pointer per table</b>: the location of its current metadata file. A commit writes a new metadata.json and then atomically swaps this pointer. If another writer swapped it first, the commit is rejected (409) and retried.</p>
      <h4>current pointer</h4><div class="path">${esc(t.catalog.metadata_location)}</div>
      <h4>previous metadata files (metadata-log)</h4>
      ${grid([{ label: "time", get: (r) => esc(new Date(r.timestamp_ms).toLocaleString()) }, { label: "file", get: (r) => esc(fileName(r.file)) }],
        [...t.metadata.metadata_log].reverse(), { rowClass: () => "clickable", rowAttr: (r) => `data-json="${esc(r.file)}"` })}`);
    bindJsonRows();
    return;
  }
  if (d.node === "metadata") {
    const raw = await api(`/api/file/json?path=${encodeURIComponent(t.metadata.path)}`);
    renderJsonDetail("Table metadata (metadata.json)", t.metadata.path, raw.content,
      `Table-level state: schemas (columns with IDs), partition specs, sort orders, properties, <b>every snapshot</b>, refs (branches/tags) and <code>current-snapshot-id</code>. Each commit writes a whole new file; it is never edited in place.`);
    return;
  }
  if (d.node === "mlist") {
    const s = t.snapshot;
    setDetail(`<h2>Manifest list of snapshot ${esc(s.snapshot_id)}</h2><div class="path">${esc(relPath(s.manifest_list))}</div>
      <p class="explain">An Avro file with one row per manifest that makes up this snapshot. Manifests that didn't change are <b>reused</b> from earlier snapshots; only new ones are written. The partition bounds let planners skip whole manifests.</p>
      <h4>snapshot</h4>${kvTable({ snapshot_id: s.snapshot_id, parent: s.parent_snapshot_id, sequence_number: s.sequence_number, committed: new Date(s.timestamp_ms).toLocaleString(), operation: s.operation, schema_id: s.schema_id })}
      <h4>summary</h4>${kvTable(s.summary)}
      <h4>manifests (rows of this Avro file)</h4>
      ${grid([
        { label: "manifest", get: (r) => esc(middle(fileName(r.path), 24)) },
        { label: "content", key: "content" },
        { label: "added by", get: (r) => shortId(r.added_snapshot_id) },
        { label: "seq", key: "sequence_number" },
        { label: "+/=/−", get: (r) => `${r.added_files_count}/${r.existing_files_count}/${r.deleted_files_count}` },
        { label: "partitions", get: (r) => esc(r.partition_summaries.map((p) => `${p.field}: ${p.lower}…${p.upper}`).join("; ") || "—") },
      ], t.manifests)}`);
    return;
  }
  if (d.node === "manifest") {
    const mf = t.manifests[+d.idx];
    setDetail(`<h2>${mf.content === "DELETES" ? "Delete" : "Data"} manifest</h2><div class="path">${esc(relPath(mf.path))}</div>
      <p class="explain">An Avro file listing files plus per-file statistics. Each entry has a status: <b>ADDED</b> or <b>DELETED</b> by the snapshot that wrote this manifest, or <b>EXISTING</b> when rewritten from an older manifest. Manifests are immutable, so when a later snapshot <b>reuses</b> this manifest its entries still say ADDED. The <code>snapshot</code> column tells you which commit added them.</p>
      ${kvTable({ added_snapshot_id: mf.added_snapshot_id, sequence_number: mf.sequence_number, min_sequence_number: mf.min_sequence_number, partition_spec_id: mf.partition_spec_id, size: bytes(mf.size), added_rows: mf.added_rows_count, existing_rows: mf.existing_rows_count, deleted_rows: mf.deleted_rows_count })}
      <h4>entries</h4>
      ${grid([
        { label: "status", key: "status" },
        { label: "snapshot", get: (r) => shortId(r.snapshot_id) },
        { label: "file", get: (r) => esc(middle(fileName(r.file_path), 26)) },
        { label: "rows", key: "record_count" },
        { label: "seq", key: "data_sequence_number" },
        { label: "partition", get: (r) => esc(fmt(r.partition)) },
      ], mf.entries, { rowClass: () => "clickable", rowAttr: (r, j) => `data-file-idx="${d.idx}" data-file-j="${j}"` })}`);
    document.querySelectorAll("[data-file-j]").forEach((row) =>
      row.addEventListener("click", () => document.querySelector(`#tree [data-node="file"][data-idx="${row.dataset.fileIdx}"][data-j="${row.dataset.fileJ}"]`)?.click()));
    return;
  }
  if (d.node === "file") {
    const e = t.manifests[+d.idx].entries[+d.j];
    const isDel = e.content !== "DATA";
    const stats = Object.keys({ ...e.lower_bounds, ...e.value_counts }).map((c) => ({
      column: c, values: e.value_counts[c] ?? "—", nulls: e.null_value_counts[c] ?? "—", min: e.lower_bounds[c], max: e.upper_bounds[c],
    }));
    const eff = effStatus(e, t.snapshot);
    const head = `<h2>${isDel ? "Delete file" : "Data file"} <span class="badge ${eff}">${eff.toUpperCase()}</span></h2>
      <div class="path">${esc(relPath(e.file_path))}</div>
      ${isDel
        ? `<p class="explain">A <b>position delete file</b> (merge-on-read): each row says <i>"row <code>pos</code> of <code>file_path</code> is deleted"</i>. Readers apply it to every data file with a data sequence number ≤ ${e.data_sequence_number}.${e.references_data_file ? ` It references one data file: <code>${esc(fileName(e.references_data_file))}</code>.` : ""}</p>`
        : `<p class="explain">A plain Parquet file, written once and never modified. Each column carries a <code>PARQUET:field_id</code>, which is how Iceberg maps it to the schema. ${e.status === "DELETED" ? "This snapshot <b>removed</b> it from the table (copy-on-write rewrite, overwrite or compaction): it stays in storage until the snapshots that reference it expire." : ""}</p>`}
      ${kvTable({ status: e.status, "added/removed by snapshot": e.snapshot_id, data_sequence_number: e.data_sequence_number, file_sequence_number: e.file_sequence_number, records: e.record_count, size: bytes(e.file_size_in_bytes), partition: fmt(e.partition), spec_id: e.spec_id })}
      <h4>column statistics (from the manifest: used to skip files)</h4>
      ${grid(["column", "values", "nulls", "min", "max"], stats)}`;
    setDetail(head + `<h4>file contents</h4><div class="muted">loading…</div>`);
    const snapId = t.snapshot.snapshot_id;
    const data = await api(`/api/file/parquet?path=${encodeURIComponent(e.file_path)}&table=${encodeURIComponent(t.table)}&snapshot_id=${snapId}`);
    const masked = data.deleted_positions || {};
    const nMasked = Object.keys(masked).length;
    const cols = [{ label: "pos", get: (r, i) => i }, ...data.fields.map((f) => ({ label: `${f.name}${f.field_id ? " #" + f.field_id : ""}`, key: f.name }))];
    $("#detail").innerHTML = head + `
      <h4>file contents: ${data.num_rows} row${data.num_rows === 1 ? "" : "s"}</h4>
      ${!isDel && nMasked ? `<p class="explain" style="border-color:#fecdd3;background:#fff1f3"><b>${nMasked}</b> row${nMasked === 1 ? " is" : "s are"} masked by position delete files in this snapshot (struck through). They are still physically in this file; readers skip them.</p>` : ""}
      ${data.equality_note ? `<p class="explain">${esc(data.equality_note)}</p>` : ""}
      ${grid(cols, data.rows, { rowClass: (r, i) => (masked[i] ? "masked" : ""), rowTitle: (r, i) => (masked[i] ? "deleted by " + fileName(masked[i]) : "") })}
      ${data.truncated ? `<div class="muted">… ${data.truncated} more rows</div>` : ""}`;
  }
}

function kvTable(obj) {
  return grid([{ label: "key", key: "k" }, { label: "value", key: "v" }], Object.entries(obj || {}).map(([k, v]) => ({ k, v })));
}

function renderJsonDetail(title, path, content, explain) {
  setDetail(`<h2>${esc(title)}</h2><div class="path">${esc(relPath(path))}</div>
    ${explain ? `<p class="explain">${explain}</p>` : ""}
    <div class="json">${jsonTree(content)}</div>`);
}

function bindJsonRows() {
  document.querySelectorAll("[data-json]").forEach((row) =>
    row.addEventListener("click", async () => {
      try {
        const raw = await api(`/api/file/json?path=${encodeURIComponent(row.dataset.json)}`);
        renderJsonDetail("Older metadata.json", row.dataset.json, raw.content, "A previous version of the table metadata. Comparing versions shows exactly what each commit changed.");
      } catch (e) { toast(e.message); }
    }));
}

async function showRows() {
  if (!state.tree || !state.tree.snapshot) return;
  const sid = state.tree.snapshot.snapshot_id;
  setDetail(`<h2>Table rows at snapshot ${esc(shortId(sid))}</h2><div class="muted">loading…</div>`);
  const data = await api(`/api/tables/${encodeURIComponent(state.table)}/rows?snapshot_id=${sid}`);
  setDetail(`<h2>Table rows at snapshot ${esc(shortId(sid))}</h2><div class="path">${esc(sid)}</div>
    <p class="explain">What a reader sees: all live data files of the snapshot, minus the rows masked by its delete files.</p>
    ${grid(data.columns, data.rows)}`);
}

// ------------------------------------------------------------------ operations
const HINTS = {
  insert: () => `<b>INSERT</b> appends new data files: an <code>append</code> snapshot with a new manifest. Existing manifests are reused. The write mode doesn't matter for appends.`,
  update: (m) => m === "merge-on-read"
    ? `<b>UPDATE, merge-on-read:</b> writes a <b>position delete file</b> masking the old row, plus a new data file with the new version. Existing data files are untouched.`
    : `<b>UPDATE, copy-on-write:</b> <b>rewrites</b> every data file containing a matching row. The old file is marked <b>DELETED</b> and the rewritten copy is <b>ADDED</b>.`,
  delete: (m) => m === "merge-on-read"
    ? `<b>DELETE, merge-on-read:</b> writes only a <b>position delete file</b>, and the data file keeps the row. Click the data file to see the masked row struck through.`
    : `<b>DELETE, copy-on-write:</b> rewrites the affected data files without the deleted rows. If whole files match, they're just dropped from the metadata (no rewrite).`,
  merge: (m) => m === "merge-on-read"
    ? `<b>MERGE, merge-on-read:</b> matched rows get delete-file entries plus new rows. New rows go to new data files.`
    : `<b>MERGE, copy-on-write:</b> rewrites the files containing matched rows and adds files for inserted rows.`,
  maintenance: () => `<b>Compaction</b> rewrites data files and applies pending deletes: a <code>replace</code> snapshot. Try it after a few merge-on-read commits. Other procedures to try: <code>CALL demo.system.rewrite_position_delete_files('${state.table}')</code>, <code>CALL demo.system.expire_snapshots(table => '${state.table}', retain_last => 1)</code>, <code>CALL demo.system.rollback_to_snapshot('${state.table}', &lt;id&gt;)</code>.`,
};

function templates(table, schema) {
  const fq = `demo.${table}`;
  const names = (schema || []).map((f) => f.name);
  const demo = ["id", "name", "category", "amount"].every((c) => names.includes(c));
  const rnd = () => 100 + Math.floor(Math.random() * 900);
  if (demo) {
    const a = rnd(), b = a + 1;
    return {
      insert: `INSERT INTO ${fq} VALUES\n  (${a}, 'item_${a}', 'books', 9.99),\n  (${b}, 'item_${b}', 'toys', 14.50)`,
      update: `UPDATE ${fq}\nSET amount = round(amount * 1.10, 2)\nWHERE id = 2`,
      delete: `DELETE FROM ${fq}\nWHERE id = 3`,
      merge: `MERGE INTO ${fq} t\nUSING (SELECT * FROM VALUES (1, 'alpha', 'books', 99.0), (${a}, 'new_${a}', 'games', 5.0)\n       AS s(id, name, category, amount)) s\nON t.id = s.id\nWHEN MATCHED THEN UPDATE SET t.amount = s.amount\nWHEN NOT MATCHED THEN INSERT *`,
      maintenance: `CALL demo.system.rewrite_data_files(\n  table   => '${table}',\n  options => map('min-input-files', '1', 'delete-file-threshold', '1'))`,
    };
  }
  const k = names[0] || "id";
  return {
    insert: `INSERT INTO ${fq}\nSELECT * FROM ${fq} LIMIT 1   -- duplicates one row; edit as needed`,
    update: `UPDATE ${fq}\nSET ${k} = ${k}\nWHERE ${k} = <value>`,
    delete: `DELETE FROM ${fq}\nWHERE ${k} = <value>`,
    merge: `MERGE INTO ${fq} t\nUSING (SELECT * FROM ${fq} LIMIT 1) s\nON t.${k} = s.${k}\nWHEN MATCHED THEN UPDATE SET *\nWHEN NOT MATCHED THEN INSERT *`,
    maintenance: `CALL demo.system.rewrite_data_files(\n  table   => '${table}',\n  options => map('min-input-files', '1', 'delete-file-threshold', '1'))`,
  };
}

function setTemplate() {
  document.querySelectorAll("#opTabs button").forEach((b) => b.classList.toggle("on", b.dataset.op === state.op));
  document.querySelectorAll("#modeSeg button").forEach((b) => b.classList.toggle("on", b.dataset.mode === state.mode));
  if (state.table) $("#sql").value = templates(state.table, state.tree?.metadata.schema)[state.op];
  updateHint();
}

function updateHint() {
  $("#hint").innerHTML = HINTS[state.op](state.mode);
}

function renderModeInfo() {
  if (!state.tree) return;
  const wm = state.tree.metadata.write_modes;
  const vals = new Set(Object.values(wm));
  $("#currentMode").innerHTML = vals.size === 1
    ? `table is currently <b>${[...vals][0]}</b>${[...vals][0] !== state.mode ? ". The table properties will be switched before committing" : ""}`
    : `table modes: ${Object.entries(wm).map(([k, v]) => `${k}=${v}`).join(", ")}`;
}

async function doCommit() {
  if (!state.table || state.busy) return;
  state.busy = true;
  const btn = $("#commitBtn"), status = $("#commitStatus");
  btn.disabled = true; btn.textContent = "Committing…";
  status.className = "commit-status"; status.textContent = "running on Spark (Thrift server)…";
  try {
    const res = await api(`/api/tables/${encodeURIComponent(state.table)}/commit`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sql: $("#sql").value, mode: state.op === "maintenance" ? null : state.mode }),
    });
    const ns = res.new_snapshots;
    const secs = res.statements.reduce((a, s) => a + s.seconds, 0).toFixed(1);
    status.className = "commit-status ok";
    status.innerHTML = ns.length
      ? `✓ ${ns.map((s) => `<b>${s.operation}</b> ${shortId(s.snapshot_id)}`).join(", ")} in ${secs}s${res.mode_changed ? "<br>(table switched to " + state.mode + ")" : ""}`
      : `✓ done in ${secs}s, no new snapshot (metadata-only change or nothing matched)`;
    toast(ns.length ? `New snapshot ${ns.map((s) => s.snapshot_id).join(", ")}: ${ns.map((s) => s.operation).join(", ")}` : "Committed (no new snapshot)");
    state.selectedSnapshot = null;   // follow the new current snapshot
    state.selectedNode = null;
    await loadTree();
    if (state.op === "insert" || state.op === "merge") setTemplate();  // fresh ids for next time
  } catch (e) {
    status.className = "commit-status err";
    status.textContent = e.message;
  } finally {
    state.busy = false; btn.disabled = false; btn.textContent = "Commit ▶";
  }
}

async function createDemo() {
  const btn = $("#demoBtn");
  btn.disabled = true; btn.textContent = "Creating…";
  try {
    const res = await api("/api/demo", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "viz_demo", partitioned: $("#demoPartitioned").checked }),
    });
    state.op = "update";
    await loadTables(res.table);
    toast(`Created ${res.table} with 8 rows in one data file`);
  } catch (e) { toast(e.message); }
  finally { btn.disabled = false; btn.textContent = "New demo table"; }
}

// Poll the catalog pointer so commits made elsewhere (e.g. from a notebook) show up too
async function poll() {
  if (state.table && !state.busy && !document.hidden) {
    try {
      const p = await api(`/api/tables/${encodeURIComponent(state.table)}/pointer`);
      $("#live").classList.remove("off");
      if (state.pointer && p.metadata_location !== state.pointer) {
        await loadTree();
        toast("Table changed: new metadata.json " + fileName(p.metadata_location));
      }
    } catch { $("#live").classList.add("off"); }
  }
  setTimeout(poll, 3000);
}

// ------------------------------------------------------------------ wiring
$("#tableSelect").addEventListener("change", (e) => selectTable(e.target.value).catch((x) => toast(x.message)));
$("#refreshBtn").addEventListener("click", () => loadTables().catch((x) => toast(x.message)));
$("#demoBtn").addEventListener("click", createDemo);
$("#commitBtn").addEventListener("click", doCommit);
$("#rowsBtn").addEventListener("click", () => showRows().catch((x) => toast(x.message)));
$("#sql").addEventListener("keydown", (e) => { if ((e.ctrlKey || e.metaKey) && e.key === "Enter") doCommit(); });
document.querySelectorAll("#opTabs button").forEach((b) => b.addEventListener("click", () => { state.op = b.dataset.op; setTemplate(); }));
document.querySelectorAll("#modeSeg button").forEach((b) => b.addEventListener("click", () => {
  state.mode = b.dataset.mode;
  document.querySelectorAll("#modeSeg button").forEach((x) => x.classList.toggle("on", x === b));
  updateHint(); renderModeInfo();
}));
window.addEventListener("resize", () => state.tree && drawEdges());

setTemplate();
loadTables().catch((e) => toast(e.message));
poll();
