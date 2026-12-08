"""
Iceberg metadata visualizer - backend.

Reads   : PyIceberg -> REST catalog (table pointer) + RustFS (metadata.json, Avro manifests, Parquet)
Writes  : Spark Thrift server (JDBC/HiveServer2 protocol) in the spark-iceberg container, so
          INSERT / UPDATE / DELETE / MERGE run on real Spark + Iceberg, with copy-on-write or
          merge-on-read chosen per commit.
"""
from __future__ import annotations

import json
import os
import threading
import time
from datetime import date, datetime
from decimal import Decimal
from pathlib import Path
from typing import Any, Optional
from uuid import UUID

import pyarrow.fs as pafs
import pyarrow.parquet as pq
from fastapi import FastAPI, HTTPException
from fastapi.responses import FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel
from pyhive import hive
from pyiceberg.catalog import load_catalog
from pyiceberg.conversions import from_bytes
from pyiceberg.types import LongType, StringType

REST_URI = os.environ.get("REST_URI", "http://rest:8181")
S3_ENDPOINT = os.environ.get("S3_ENDPOINT", "http://rustfs:9000")
S3_KEY = os.environ.get("AWS_ACCESS_KEY_ID", "admin")
S3_SECRET = os.environ.get("AWS_SECRET_ACCESS_KEY", "password")
S3_REGION = os.environ.get("AWS_REGION", "us-east-1")
THRIFT_HOST = os.environ.get("THRIFT_HOST", "spark-iceberg")
THRIFT_PORT = int(os.environ.get("THRIFT_PORT", "10000"))
WAREHOUSE_PREFIX = "s3://warehouse/"

MAX_ENTRIES_PER_MANIFEST = 300
MAX_ROWS = 1000

# Reserved field ids of position-delete files (Iceberg spec)
DELETE_FILE_PATH_ID = 2147483546
DELETE_POS_ID = 2147483545

app = FastAPI(title="Iceberg metadata visualizer")
STATIC = Path(__file__).parent / "static"
app.mount("/static", StaticFiles(directory=STATIC), name="static")

_write_lock = threading.Lock()
_catalog = None


# --------------------------------------------------------------------------- plumbing
def catalog():
    global _catalog
    if _catalog is None:
        _catalog = load_catalog(
            "demo",
            **{
                "type": "rest",
                "uri": REST_URI,
                "py-io-impl": "pyiceberg.io.pyarrow.PyArrowFileIO",
                "s3.endpoint": S3_ENDPOINT,
                "s3.access-key-id": S3_KEY,
                "s3.secret-access-key": S3_SECRET,
                "s3.region": S3_REGION,
            },
        )
    return _catalog


def s3() -> pafs.S3FileSystem:
    host = S3_ENDPOINT.split("://", 1)[-1]
    return pafs.S3FileSystem(
        access_key=S3_KEY, secret_key=S3_SECRET, endpoint_override=host, scheme="http", region=S3_REGION
    )


def _key(uri: str) -> str:
    if not uri.startswith(WAREHOUSE_PREFIX):
        raise HTTPException(400, f"only files under {WAREHOUSE_PREFIX} can be opened")
    return uri.split("://", 1)[1]


def _plain(v: Any) -> Any:
    """Make PyIceberg / Arrow values JSON friendly."""
    if v is None or isinstance(v, (bool, int, float, str)):
        return v
    if isinstance(v, (datetime, date)):
        return v.isoformat()
    if isinstance(v, (Decimal, UUID)):
        return str(v)
    if isinstance(v, bytes):
        return v.hex()
    if isinstance(v, dict):
        return {str(k): _plain(x) for k, x in v.items()}
    if isinstance(v, (list, tuple, set)):
        return [_plain(x) for x in v]
    if hasattr(v, "name") and hasattr(v, "value"):  # enums
        return v.name
    return str(v)


def _js_safe(v: Any) -> Any:
    """Snapshot ids are 64-bit: JavaScript numbers lose precision above 2^53, so send big ints as strings."""
    if isinstance(v, bool):
        return v
    if isinstance(v, int) and abs(v) > 2**53:
        return str(v)
    if isinstance(v, dict):
        return {k: _js_safe(x) for k, x in v.items()}
    if isinstance(v, list):
        return [_js_safe(x) for x in v]
    return v


def respond(obj: Any) -> JSONResponse:
    return JSONResponse(content=_js_safe(json.loads(json.dumps(obj, default=_plain))))


def load(ident: str):
    try:
        return catalog().load_table(ident)
    except Exception as e:  # noqa: BLE001
        raise HTTPException(404, f"cannot load table {ident}: {e}") from e


def file_sizes(paths: list[str]) -> dict[str, int]:
    keys = [p.split("://", 1)[1] for p in paths]
    try:
        infos = s3().get_file_info(keys)
    except Exception:  # noqa: BLE001
        return {}
    return {p: i.size for p, i in zip(paths, infos) if i.type == pafs.FileType.File}


def thrift(database: str):
    return hive.connect(host=THRIFT_HOST, port=THRIFT_PORT, username="iceberg-viz", database=database)


def run_sql(database: str, statements: list[str]) -> list[dict]:
    """Run statements on a fresh Thrift session (fresh session = no stale table cache)."""
    results = []
    conn = thrift(database)
    try:
        cur = conn.cursor()
        for stmt in statements:
            t0 = time.time()
            cur.execute(stmt)
            rows = []
            if cur.description:
                cols = [d[0] for d in cur.description]
                try:
                    rows = [dict(zip(cols, r)) for r in cur.fetchmany(50)]
                except TypeError:
                    # DDL/DML: Spark returns a result set with no columns, which PyHive can't parse
                    rows = []
            results.append({"sql": stmt, "seconds": round(time.time() - t0, 2), "rows": rows})
    finally:
        conn.close()
    return results


# --------------------------------------------------------------------------- tree building
def _decode_bounds(schema, bounds: Optional[dict]) -> dict:
    out = {}
    for fid, raw in (bounds or {}).items():
        try:
            if fid == DELETE_FILE_PATH_ID:
                out["file_path"] = from_bytes(StringType(), raw)
            elif fid == DELETE_POS_ID:
                out["pos"] = from_bytes(LongType(), raw)
            else:
                f = schema.find_field(fid)
                out[schema.find_column_name(fid)] = from_bytes(f.field_type, raw)
        except Exception:  # noqa: BLE001
            out[str(fid)] = raw.hex()
    return out


def _partition_summaries(table, manifest) -> list[dict]:
    out = []
    try:
        spec = table.specs()[manifest.partition_spec_id]
        ptype = spec.partition_type(table.schema())
        for field, summ in zip(ptype.fields, manifest.partitions or []):
            lo = from_bytes(field.field_type, summ.lower_bound) if summ.lower_bound else None
            hi = from_bytes(field.field_type, summ.upper_bound) if summ.upper_bound else None
            out.append({"field": field.name, "contains_null": summ.contains_null, "lower": lo, "upper": hi})
    except Exception:  # noqa: BLE001
        pass
    return out


def _entry(table, schema, e) -> dict:
    df = e.data_file
    lower = _decode_bounds(schema, df.lower_bounds)
    upper = _decode_bounds(schema, df.upper_bounds)
    references = None
    if df.content.name == "POSITION_DELETES" and lower.get("file_path") and lower.get("file_path") == upper.get("file_path"):
        references = lower["file_path"]  # file-scoped position deletes point at exactly one data file
    return {
        "status": e.status.name,
        "snapshot_id": e.snapshot_id,
        "data_sequence_number": e.sequence_number,
        "file_sequence_number": e.file_sequence_number,
        "content": df.content.name,
        "file_path": df.file_path,
        "file_format": df.file_format.name if hasattr(df.file_format, "name") else str(df.file_format),
        "spec_id": df.spec_id,
        "partition": dict(df.partition.__dict__) if df.partition is not None else {},
        "record_count": df.record_count,
        "file_size_in_bytes": df.file_size_in_bytes,
        "value_counts": _named(schema, df.value_counts),
        "null_value_counts": _named(schema, df.null_value_counts),
        "lower_bounds": lower,
        "upper_bounds": upper,
        "equality_ids": df.equality_ids,
        "references_data_file": references,
    }


def _named(schema, counts: Optional[dict]) -> dict:
    out = {}
    for fid, n in (counts or {}).items():
        try:
            out[schema.find_column_name(fid) or str(fid)] = n
        except Exception:  # noqa: BLE001
            out[str(fid)] = n
    return out


def _snapshot(s) -> dict:
    summary = s.summary
    return {
        "snapshot_id": s.snapshot_id,
        "parent_snapshot_id": s.parent_snapshot_id,
        "sequence_number": s.sequence_number,
        "timestamp_ms": s.timestamp_ms,
        "operation": summary.operation.value if summary else None,
        "summary": dict(summary.additional_properties) if summary else {},
        "manifest_list": s.manifest_list,
        "schema_id": s.schema_id,
    }


# --------------------------------------------------------------------------- API
class CommitRequest(BaseModel):
    sql: str
    mode: Optional[str] = None  # "copy-on-write" | "merge-on-read" | None (leave as is)


class DemoRequest(BaseModel):
    name: str = "viz_demo"
    partitioned: bool = False


class PresenceRequest(BaseModel):
    paths: list[str]


# Manifest lists and manifests are immutable once written, so their parsed contents can be cached forever.
_manifest_list_cache: dict[str, list[dict]] = {}
_manifest_cache: dict[str, list[dict]] = {}
_cache_lock = threading.Lock()


def _cached_manifests(table, snap) -> list[dict]:
    with _cache_lock:
        hit = _manifest_list_cache.get(snap.manifest_list)
    if hit is None:
        hit = [
            {"path": m.manifest_path, "added_snapshot_id": m.added_snapshot_id, "content": m.content.name, "obj": m}
            for m in snap.manifests(table.io)
        ]
        with _cache_lock:
            _manifest_list_cache[snap.manifest_list] = hit
    return hit


def _cached_entries(table, manifest: dict) -> list[dict]:
    with _cache_lock:
        hit = _manifest_cache.get(manifest["path"])
    if hit is None:
        hit = [
            {"file_path": e.data_file.file_path, "status": e.status.name, "snapshot_id": e.snapshot_id}
            for e in manifest["obj"].fetch_manifest_entry(table.io, discard_deleted=False)
        ]
        with _cache_lock:
            _manifest_cache[manifest["path"]] = hit
    return hit

@app.get("/")
def index():
    return FileResponse(STATIC / "index.html")


@app.get("/api/tables")
def tables():
    cat = catalog()
    out = []
    for ns in cat.list_namespaces():
        for ident in cat.list_tables(ns):
            out.append(".".join(ident))
    return {"tables": sorted(out)}


@app.get("/api/tables/{ident}/pointer")
def pointer(ident: str):
    t = load(ident)
    snap = t.current_snapshot()
    return respond({"metadata_location": t.metadata_location, "current_snapshot_id": snap.snapshot_id if snap else None})


@app.get("/api/tables/{ident}/tree")
def tree(ident: str, snapshot_id: Optional[int] = None):
    t = load(ident)
    meta = t.metadata
    schema = t.schema()
    current = t.current_snapshot()
    snap = t.snapshot_by_id(snapshot_id) if snapshot_id else current

    snapshots = [_snapshot(s) for s in meta.snapshots]
    refs = {name: {"snapshot_id": r.snapshot_id, "type": r.snapshot_ref_type.value} for name, r in meta.refs.items()}
    for s in snapshots:
        s["refs"] = [n for n, r in refs.items() if r["snapshot_id"] == s["snapshot_id"]]

    props = dict(meta.properties)
    tree_out = {
        "table": ident,
        "location": t.location(),
        "catalog": {"uri": REST_URI, "metadata_location": t.metadata_location},
        "metadata": {
            "path": t.metadata_location,
            "format_version": meta.format_version,
            "table_uuid": str(meta.table_uuid),
            "last_sequence_number": meta.last_sequence_number,
            "current_snapshot_id": current.snapshot_id if current else None,
            "current_schema_id": meta.current_schema_id,
            "schemas": len(meta.schemas),
            "default_spec_id": meta.default_spec_id,
            "partition_spec": str(t.spec()),
            "specs": len(meta.partition_specs),
            "properties": props,
            "write_modes": {k: props.get(f"write.{k}.mode", "copy-on-write") for k in ("delete", "update", "merge")},
            "refs": refs,
            "metadata_log": [{"file": m.metadata_file, "timestamp_ms": m.timestamp_ms} for m in meta.metadata_log],
            "schema": [
                {"id": f.field_id, "name": f.name, "type": str(f.field_type), "required": f.required}
                for f in schema.fields
            ],
        },
        "snapshots": snapshots,
        "snapshot": None,
        "manifests": [],
    }
    if snap is None:
        return respond(tree_out)

    manifests = snap.manifests(t.io)
    sizes = file_sizes([snap.manifest_list] + [m.manifest_path for m in manifests] + [t.metadata_location])
    tree_out["metadata"]["size"] = sizes.get(t.metadata_location)
    tree_out["snapshot"] = {**_snapshot(snap), "manifest_list_size": sizes.get(snap.manifest_list)}

    tree_out["manifests"] = [_manifest_out(t, schema, m, sizes.get(m.manifest_path)) for m in manifests]
    _mark_existing(tree_out["manifests"])
    return respond(tree_out)


def _manifest_out(t, schema, m, size: Optional[int]) -> dict:
    """A manifest (from a manifest list) with all of its entries, as the frontend draws it."""
    entries = m.fetch_manifest_entry(t.io, discard_deleted=False)
    return {
        "path": m.manifest_path,
        "size": size if size is not None else m.manifest_length,
        "content": m.content.name,
        "partition_spec_id": m.partition_spec_id,
        "added_snapshot_id": m.added_snapshot_id,
        "sequence_number": m.sequence_number,
        "min_sequence_number": m.min_sequence_number,
        "added_files_count": m.added_files_count,
        "existing_files_count": m.existing_files_count,
        "deleted_files_count": m.deleted_files_count,
        "added_rows_count": m.added_rows_count,
        "existing_rows_count": m.existing_rows_count,
        "deleted_rows_count": m.deleted_rows_count,
        "partition_summaries": _partition_summaries(t, m),
        "entries": [_entry(t, schema, e) for e in entries[:MAX_ENTRIES_PER_MANIFEST]],
        "truncated": max(0, len(entries) - MAX_ENTRIES_PER_MANIFEST),
    }


def _mark_existing(manifests: list[dict]) -> None:
    """Flag entries whose file is gone from storage (expired snapshots / orphan cleanup)."""
    present = file_sizes([e["file_path"] for mo in manifests for e in mo["entries"]])
    for mo in manifests:
        for e in mo["entries"]:
            e["exists_in_storage"] = e["file_path"] in present


@app.post("/api/tables/{ident}/presence")
def presence(ident: str, req: PresenceRequest):
    """For every snapshot, the state of each pinned manifest / file path in it:
       manifests: new (written by this snapshot) | reused | absent
       files    : added | present (carried over) | removed (DELETED entry) | absent
    plus which manifest holds the file."""
    t = load(ident)
    wanted = set(req.paths[:50])
    out: dict[str, dict] = {}
    for snap in t.metadata.snapshots:
        sid = snap.snapshot_id
        states: dict[str, dict] = {}
        for m in _cached_manifests(t, snap):
            if m["path"] in wanted:
                states[m["path"]] = {
                    "kind": "manifest",
                    "state": "new" if m["added_snapshot_id"] == sid else "reused",
                    "added_by": m["added_snapshot_id"],
                }
            for e in _cached_entries(t, m):
                if e["file_path"] not in wanted:
                    continue
                if e["status"] == "DELETED":
                    st = "removed"
                elif e["status"] == "ADDED" and e["snapshot_id"] == sid:
                    st = "added"
                else:
                    st = "present"
                prev = states.get(e["file_path"])
                # a path can appear in two manifests of one snapshot (e.g. DELETED in one): keep the most telling state
                rank = {"added": 3, "removed": 2, "present": 1}
                if prev is None or rank[st] > rank.get(prev["state"], 0):
                    states[e["file_path"]] = {
                        "kind": "file",
                        "state": st,
                        "manifest": m["path"],
                        "manifest_reused": m["added_snapshot_id"] != sid,
                        "entry_status": e["status"],
                    }
        out[str(sid)] = states
    return respond({"presence": out})


@app.get("/api/tables/{ident}/manifest")
def manifest_by_path(ident: str, path: str):
    """One manifest by path, whether or not the viewed snapshot references it, plus every
    snapshot that does reference it. Used to draw pinned manifests as 'ghosts'."""
    t = load(ident)
    found = None
    referenced_by = []
    for snap in t.metadata.snapshots:
        for m in _cached_manifests(t, snap):
            if m["path"] == path:
                referenced_by.append({"snapshot_id": snap.snapshot_id, "sequence_number": snap.sequence_number})
                found = found or m["obj"]
    exists = path in file_sizes([path])
    if found is None:
        return respond({"path": path, "found": False, "exists_in_storage": exists, "referenced_by": []})
    if not exists:
        return respond({"path": path, "found": True, "exists_in_storage": False, "referenced_by": referenced_by,
                        "added_snapshot_id": found.added_snapshot_id, "content": found.content.name, "entries": []})
    mo = _manifest_out(t, t.schema(), found, None)
    _mark_existing([mo])
    return respond({**mo, "found": True, "exists_in_storage": True, "referenced_by": referenced_by})


@app.get("/api/file/json")
def file_json(path: str):
    with s3().open_input_stream(_key(path)) as f:
        return respond({"path": path, "content": json.loads(f.read())})


@app.get("/api/file/parquet")
def file_parquet(path: str, table: Optional[str] = None, snapshot_id: Optional[int] = None):
    """Rows of a data or delete file. For data files, also report which row positions are
    masked by position-delete files that are live in the given snapshot."""
    try:
        with s3().open_input_file(_key(path)) as f:
            pf = pq.ParquetFile(f)
            arrow_schema = pf.schema_arrow
            tbl = pf.read()
    except FileNotFoundError as e:
        raise HTTPException(404, "file no longer exists in storage (expired or compacted away)") from e

    fields = []
    for fld in arrow_schema:
        fid = (fld.metadata or {}).get(b"PARQUET:field_id")
        fields.append({"name": fld.name, "type": str(fld.type), "field_id": int(fid) if fid else None})

    rows = tbl.slice(0, MAX_ROWS).to_pylist()
    deleted: dict[int, str] = {}
    equality_note = None
    if table and snapshot_id:
        t = load(table)
        snap = t.snapshot_by_id(snapshot_id)
        if snap:
            for m in snap.manifests(t.io):
                if m.content.name != "DELETES":
                    continue
                for e in m.fetch_manifest_entry(t.io, discard_deleted=True):
                    df = e.data_file
                    if df.content.name == "EQUALITY_DELETES":
                        equality_note = "This snapshot has equality delete files; rows matching them are also deleted."
                        continue
                    lo = _decode_bounds(t.schema(), df.lower_bounds).get("file_path")
                    hi = _decode_bounds(t.schema(), df.upper_bounds).get("file_path")
                    if lo and hi and not (lo <= path <= hi):
                        continue
                    with s3().open_input_file(_key(df.file_path)) as dfh:
                        dels = pq.read_table(dfh, columns=["file_path", "pos"]).to_pylist()
                    for d in dels:
                        if d["file_path"] == path:
                            deleted[d["pos"]] = df.file_path
    return respond(
        {
            "path": path,
            "num_rows": tbl.num_rows,
            "fields": fields,
            "rows": rows,
            "truncated": max(0, tbl.num_rows - MAX_ROWS),
            "deleted_positions": deleted,
            "equality_note": equality_note,
            "iceberg_schema": (arrow_schema.metadata or {}).get(b"iceberg.schema", b"").decode() or None,
        }
    )


@app.get("/api/tables/{ident}/rows")
def table_rows(ident: str, snapshot_id: Optional[int] = None):
    """The table's rows as of a snapshot (PyIceberg scan: data files minus delete files)."""
    t = load(ident)
    snap = t.snapshot_by_id(snapshot_id) if snapshot_id else t.current_snapshot()
    if snap is None:
        return respond({"rows": [], "columns": []})
    arrow = t.scan(snapshot_id=snap.snapshot_id, limit=MAX_ROWS).to_arrow()
    return respond({"columns": arrow.column_names, "rows": arrow.to_pylist(), "snapshot_id": snap.snapshot_id})


@app.post("/api/tables/{ident}/commit")
def commit(ident: str, req: CommitRequest):
    ns = ident.split(".")[0]
    sql = req.sql.strip().rstrip(";").strip()
    if not sql:
        raise HTTPException(400, "empty SQL")
    if req.mode not in (None, "", "copy-on-write", "merge-on-read"):
        raise HTTPException(400, "mode must be copy-on-write or merge-on-read")

    with _write_lock:
        before = load(ident)
        before_snapshots = {s.snapshot_id for s in before.metadata.snapshots}
        statements = []
        mode_changed = False
        if req.mode:
            props = before.metadata.properties
            if any(props.get(f"write.{k}.mode", "copy-on-write") != req.mode for k in ("delete", "update", "merge")):
                mode_changed = True
                statements.append(
                    f"ALTER TABLE demo.{ident} SET TBLPROPERTIES ("
                    f"'write.delete.mode'='{req.mode}', 'write.update.mode'='{req.mode}', 'write.merge.mode'='{req.mode}')"
                )
        statements.append(sql)
        try:
            results = run_sql(ns, statements)
        except Exception as e:  # noqa: BLE001
            msg = getattr(e, "args", [str(e)])
            text = str(msg[0]) if msg else str(e)
            # HiveServer2 errors carry the Spark message inside a status struct
            if hasattr(msg[0], "status") and getattr(msg[0].status, "errorMessage", None):
                text = msg[0].status.errorMessage
            raise HTTPException(400, text.split("\n\tat ")[0][:2000]) from e

        after = load(ident)
        new = [_snapshot(s) for s in after.metadata.snapshots if s.snapshot_id not in before_snapshots]
        cur = after.current_snapshot()
        return respond(
            {
                "mode_changed": mode_changed,
                "statements": results,
                "new_snapshots": new,
                "current_snapshot_id": cur.snapshot_id if cur else None,
                "metadata_before": before.metadata_location,
                "metadata_after": after.metadata_location,
            }
        )


@app.post("/api/demo")
def create_demo(req: DemoRequest):
    name = "".join(ch for ch in req.name if ch.isalnum() or ch == "_") or "viz_demo"
    catalog().create_namespace_if_not_exists("lab")
    part = "PARTITIONED BY (category)" if req.partitioned else ""
    with _write_lock:
        try:
            run_sql(
                "lab",
                [
                    f"DROP TABLE IF EXISTS demo.lab.{name} PURGE",
                    f"""CREATE TABLE demo.lab.{name} (
                            id BIGINT, name STRING, category STRING, amount DOUBLE
                        ) USING iceberg {part}
                        TBLPROPERTIES ('format-version'='2')""",
                    f"""INSERT INTO demo.lab.{name}
                        SELECT /*+ COALESCE(1) */ * FROM VALUES
                          (1, 'alpha',   'books', 12.5),
                          (2, 'bravo',   'books', 30.0),
                          (3, 'charlie', 'games', 59.9),
                          (4, 'delta',   'games', 19.9),
                          (5, 'echo',    'toys',  25.0),
                          (6, 'foxtrot', 'toys',   8.0),
                          (7, 'golf',    'books', 44.0),
                          (8, 'hotel',   'games', 70.0)
                        AS v(id, name, category, amount)""",
                ],
            )
        except Exception as e:  # noqa: BLE001
            raise HTTPException(400, str(e)[:2000]) from e
    return {"table": f"lab.{name}"}
