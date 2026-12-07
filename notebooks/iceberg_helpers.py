"""
Helpers shared by the notebooks.

They let you look *underneath* Iceberg: list the raw files in object storage,
read metadata.json, walk manifest lists and manifests, and decode column stats.
Spark is used for SQL; PyIceberg (already in the image) is used to read the
Avro metadata files directly.
"""
from __future__ import annotations

import json
from datetime import datetime, timezone

import pandas as pd
import pyarrow.fs as pafs
import pyarrow.parquet as pq
import requests
from IPython.display import Markdown, display

S3_ENDPOINT = "rustfs:9000"
REST_URI = "http://rest:8181"
ACCESS_KEY, SECRET_KEY, REGION = "admin", "password", "us-east-1"

pd.set_option("display.max_colwidth", 120)
pd.set_option("display.max_columns", 50)
pd.set_option("display.width", 250)


# --------------------------------------------------------------------------- Spark
def get_spark(app_name: str = "iceberg-lab"):
    """Return the SparkSession (configured by conf/spark-defaults.conf)."""
    from pyspark.sql import SparkSession

    spark = SparkSession.builder.appName(app_name).getOrCreate()
    spark.sparkContext.setLogLevel("ERROR")
    return spark


def sql(query: str, n: int = 100) -> pd.DataFrame:
    """Run Spark SQL and return the result as a pandas DataFrame (pretty in Jupyter)."""
    from pyspark.sql import SparkSession

    df = SparkSession.getActiveSession().sql(query)
    if not df.columns:  # DDL / CALL with no output
        return pd.DataFrame()
    return df.limit(n).toPandas()


# --------------------------------------------------------------------------- PyIceberg
_catalog = None


def get_catalog():
    """A PyIceberg client for the same REST catalog Spark uses."""
    global _catalog
    if _catalog is None:
        from pyiceberg.catalog import load_catalog

        _catalog = load_catalog(
            "demo",
            **{
                "type": "rest",
                "uri": REST_URI,
                "py-io-impl": "pyiceberg.io.pyarrow.PyArrowFileIO",
                "s3.endpoint": f"http://{S3_ENDPOINT}",
                "s3.access-key-id": ACCESS_KEY,
                "s3.secret-access-key": SECRET_KEY,
                "s3.region": REGION,
            },
        )
    return _catalog


def load_table(name: str):
    """Load a table with PyIceberg. Accepts 'demo.lab.t' or 'lab.t'."""
    parts = name.split(".")
    if parts[0] == "demo":
        parts = parts[1:]
    return get_catalog().load_table(".".join(parts))


# --------------------------------------------------------------------------- Object storage
def s3() -> pafs.S3FileSystem:
    return pafs.S3FileSystem(
        access_key=ACCESS_KEY,
        secret_key=SECRET_KEY,
        endpoint_override=S3_ENDPOINT,
        scheme="http",
        region=REGION,
    )


def _strip(uri: str) -> str:
    return uri.split("://", 1)[1] if "://" in uri else uri


def list_files(location: str) -> pd.DataFrame:
    """Every object under an s3:// location, with size and modification time."""
    fs = s3()
    base = _strip(location).rstrip("/")
    infos = fs.get_file_info(pafs.FileSelector(base, recursive=True, allow_not_found=True))
    rows = [
        {
            "path": i.path[len(base) + 1:],
            "kind": _kind(i.path),
            "size_bytes": i.size,
            "modified": i.mtime,
        }
        for i in infos
        if i.type == pafs.FileType.File
    ]
    if not rows:
        return pd.DataFrame(columns=["path", "kind", "size_bytes", "modified"])
    return pd.DataFrame(rows).sort_values(["modified", "path"]).reset_index(drop=True)


def _kind(path: str) -> str:
    name = path.rsplit("/", 1)[-1]
    if name.endswith(".metadata.json"):
        return "table metadata (json)"
    if name.startswith("snap-") and name.endswith(".avro"):
        return "manifest list (avro)"
    if name.endswith(".avro"):
        return "manifest (avro)"
    if "/data/" in path and "deletes" in name:
        return "delete file (parquet)"
    if name.endswith(".parquet"):
        return "data file (parquet)"
    if name.endswith(".puffin") or name.endswith(".stats"):
        return "puffin (stats / deletion vectors)"
    return "other"


def tree(location: str) -> None:
    """Print the objects under a location as a directory tree."""
    df = list_files(location)
    print(location.rstrip("/") + "/")
    printed_dirs = set()
    for path, size in zip(df.sort_values("path")["path"], df.sort_values("path")["size_bytes"]):
        parts = path.split("/")
        for depth in range(len(parts) - 1):
            d = "/".join(parts[: depth + 1])
            if d not in printed_dirs:
                printed_dirs.add(d)
                print("    " * depth + "├── " + parts[depth] + "/")
        print("    " * (len(parts) - 1) + f"├── {parts[-1]}  ({size:,} B)")


def read_json(uri: str) -> dict:
    with s3().open_input_stream(_strip(uri)) as f:
        return json.loads(f.read())


def write_bytes(uri: str, payload: bytes) -> None:
    with s3().open_output_stream(_strip(uri)) as f:
        f.write(payload)


def read_parquet(uri: str):
    """Read a Parquet file straight from storage with PyArrow (no Iceberg involved)."""
    # open the single file directly: a path-based read would treat `category=books/` as a Hive partition
    with s3().open_input_file(_strip(uri)) as f:
        return pq.read_table(f)


def parquet_schema(uri: str):
    """The physical Parquet schema - note the field_id metadata Iceberg writes."""
    with s3().open_input_file(_strip(uri)) as f:
        return pq.read_schema(f)


def show_json(obj, max_chars: int = 6000) -> None:
    text = json.dumps(obj, indent=2, default=str)
    if len(text) > max_chars:
        text = text[:max_chars] + f"\n... ({len(text) - max_chars:,} more characters)"
    display(Markdown(f"```json\n{text}\n```"))


def rest_get(path: str) -> dict:
    """Call the REST catalog API directly, e.g. rest_get('/v1/namespaces')."""
    r = requests.get(REST_URI + path, timeout=10)
    r.raise_for_status()
    return r.json()


# --------------------------------------------------------------------------- Metadata tree walking
def short(path: str, table) -> str:
    """Shorten a full s3:// path to its path relative to the table location."""
    loc = table.location().rstrip("/") + "/"
    return path[len(loc):] if path.startswith(loc) else path


def manifest_list(table, snapshot_id: int | None = None) -> pd.DataFrame:
    """Read the manifest list (snap-*.avro) of a snapshot: one row per manifest."""
    snap = table.snapshot_by_id(snapshot_id) if snapshot_id else table.current_snapshot()
    if snap is None:
        return pd.DataFrame()
    rows = []
    for m in snap.manifests(table.io):
        rows.append(
            {
                "manifest": short(m.manifest_path, table),
                "content": m.content.name,
                "added_by_snapshot": m.added_snapshot_id,
                "added_files": m.added_files_count,
                "existing_files": m.existing_files_count,
                "deleted_files": m.deleted_files_count,
                "added_rows": m.added_rows_count,
                "partition_spec_id": m.partition_spec_id,
                "sequence_number": m.sequence_number,
            }
        )
    return pd.DataFrame(rows)


def manifest_entries(table, snapshot_id: int | None = None, decode_bounds: bool = True) -> pd.DataFrame:
    """Read every manifest of a snapshot: one row per data/delete file entry,
    including the column statistics (min/max per column) used for file pruning."""
    from pyiceberg.conversions import from_bytes

    snap = table.snapshot_by_id(snapshot_id) if snapshot_id else table.current_snapshot()
    if snap is None:
        return pd.DataFrame()
    schema = table.schema()
    rows = []
    for m in snap.manifests(table.io):
        for e in m.fetch_manifest_entry(table.io, discard_deleted=False):
            df = e.data_file
            row = {
                "manifest": short(m.manifest_path, table).rsplit("/", 1)[-1],
                "status": e.status.name,
                "snapshot_id": e.snapshot_id,
                "content": df.content.name,
                "file": short(df.file_path, table),
                "partition": str(df.partition),
                "records": df.record_count,
                "size_bytes": df.file_size_in_bytes,
            }
            if decode_bounds and df.lower_bounds:
                lo, hi = {}, {}
                for fid, raw in df.lower_bounds.items():
                    try:
                        f = schema.find_field(fid)
                        lo[f.name] = from_bytes(f.field_type, raw)
                        hi[f.name] = from_bytes(f.field_type, df.upper_bounds[fid])
                    except Exception:
                        pass
                row["min"] = lo
                row["max"] = hi
            rows.append(row)
    return pd.DataFrame(rows)


def files_scanned(table_name: str, row_filter: str = "True") -> int:
    """How many data files Iceberg's scan planning keeps for a filter.
    Planning uses partition values + column min/max stats, before any data is read."""
    from pyiceberg.expressions import AlwaysTrue

    t = load_table(table_name)
    expr = AlwaysTrue() if row_filter == "True" else row_filter
    return len(list(t.scan(row_filter=expr).plan_files()))


def ms_to_ts(ms: int) -> datetime:
    return datetime.fromtimestamp(ms / 1000, tz=timezone.utc)


# --------------------------------------------------------------------------- Spark metadata-table shortcuts
def snapshots(table: str) -> pd.DataFrame:
    """The table's snapshots with the most useful summary fields pulled out."""
    return sql(
        f"""
        SELECT committed_at, snapshot_id, parent_id, operation,
               summary['added-data-files']    AS added_data_files,
               summary['deleted-data-files']  AS removed_data_files,
               summary['added-delete-files']  AS added_delete_files,
               summary['added-records']       AS added_rows,
               summary['deleted-records']     AS removed_rows,
               summary['total-records']       AS total_rows
        FROM {table}.snapshots ORDER BY committed_at
        """
    )


def files(table: str) -> pd.DataFrame:
    """Live data + delete files of the current snapshot (content: 0=data, 1=position deletes, 2=equality deletes)."""
    from pyspark.sql import SparkSession

    cols = SparkSession.getActiveSession().table(f"{table}.files").columns
    part = "partition, " if "partition" in cols else ""
    df = sql(
        f"""
        SELECT content, file_path, {part}record_count, file_size_in_bytes
        FROM {table}.files ORDER BY content, file_path
        """,
        n=1000,
    )
    if len(df):
        df["file_path"] = df["file_path"].str.replace(r"^.*?/(data|metadata)/", r"\1/", regex=True)
    return df
