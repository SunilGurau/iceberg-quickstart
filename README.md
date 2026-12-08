# Apache Iceberg Playground

A local, fully containerised lab for learning how **Apache Iceberg** works under the hood. It includes Spark, a REST catalog, S3-compatible object storage and 11 hands-on Jupyter notebooks, one per topic.

```
 ┌──────────────── docker network ─────────────────────────────────────────────┐
 │                                                                             │
 │  spark-iceberg ── "where is table X?" ──►  rest   (Iceberg REST catalog)    │
 │  Spark 3.5 + Iceberg 1.8                                                    │
 │  Jupyter, PyIceberg ─ read/write files ─►  rustfs (S3-compatible storage)   │
 │                                                                             │
 └─────────────────────────────────────────────────────────────────────────────┘
```

| Service | Image | Purpose |
|---|---|---|
| `spark-iceberg` | `tabulario/spark-iceberg` | Spark 3.5.5, Iceberg 1.8.1 runtime, Jupyter, PyIceberg, DuckDB |
| `rest` | `apache/iceberg-rest-fixture:1.8.1` | Iceberg REST catalog: stores the pointer to each table's current `metadata.json` (SQLite, persisted) |
| `rustfs` | `rustfs/rustfs` | S3-compatible object store holding all data and metadata files |
| `createbucket` | `amazon/aws-cli` | one-shot job that creates the `warehouse` bucket |
| `iceberg-viz` | built from `viz/` | **Iceberg Metadata Explorer** web UI (see below) |

## Requirements

* Docker Desktop (or Docker Engine + Compose v2)
* ~4 GB free RAM, ~5 GB disk for images

## Quick start

```bash
docker compose up -d          # first run pulls ~3 GB of images
```

Then open **http://localhost:8888** and start with `00_setup_and_architecture.ipynb`.

| What | URL | Login |
|---|---|---|
| Jupyter | http://localhost:8888 | none |
| **Iceberg Metadata Explorer** | http://localhost:8050 | none |
| Spark application UI (running notebook) | http://localhost:4041 (4042 for a second one; 4040 is the Thrift server) | |
| Spark master UI | http://localhost:8090 | |
| Spark history server | http://localhost:18080 | |
| RustFS console: browse the raw files | http://localhost:9001 | `admin` / `password` |
| REST catalog API | http://localhost:8181/v1/namespaces | |
| Spark Thrift (JDBC) | `jdbc:hive2://localhost:10000` | |

## Iceberg Metadata Explorer (http://localhost:8050)

A web UI that draws a table's metadata as a tree and updates it as you commit:

```
REST catalog ─► metadata.json ─► manifest list (one per snapshot) ─► manifests ─► data & delete files
```

* **Pick a table** (or click **New demo table**: 8 rows in one data file, optionally partitioned by `category`).
* **Choose the write mode**, *Copy-on-write* or *Merge-on-read*, then an operation (**INSERT / UPDATE / DELETE / MERGE / COMPACT**). Edit the SQL and press **Commit** (or Ctrl+Enter). If the mode differs from the table's, the app sets `write.delete/update/merge.mode` first, then runs your statement on Spark.
* **The snapshot timeline** shows every snapshot with its operation and file deltas. Click one to see *its* manifest list, manifests and files (time travel for metadata). Snapshots that are no longer ancestors of `main` (e.g. after a rollback) are faded.
* **Colours:** green = added by the snapshot you're viewing, grey = carried over, red/dashed = removed by this snapshot, pink = delete files. A dashed red curve links a position-delete file to the data file whose rows it masks.
* **Click any node** to open the details drawer: the raw `metadata.json` (and older versions via the catalog node), the manifest-list rows, manifest entries with decoded column stats, and the **rows of a data file**, with rows masked by delete files struck through. *Table rows at this snapshot* shows what a reader sees. Close the drawer (✕) to give the canvas the full width.
* **Pin manifests and files** with the 📌 on their card to follow them across snapshots. Each pin gets a colour and a tag (P1, P2, …). Pinned cards are outlined in every snapshot they appear in, and every snapshot in the timeline gets one marker per pin: **filled +** = written/added by that snapshot, **dot** = reused / carried over, **red ×** = removed, **faint** = not part of it. The *Pinned* list in the sidebar says what happens to each pin in the snapshot you're viewing, including whether a file sits in a reused or a newly written manifest. Click a pin to centre it on the canvas. Pins are saved per table in the browser. A **pinned manifest stays on the canvas even in snapshots that don't reference it**: it is drawn as a faded, dashed *ghost* (with its file entries), linked to the manifest list by a dotted line with a ✕, and labelled with the last and next snapshots that do use it. Its details list every snapshot that references it, and you can click one to jump there.
* **Pan and zoom the canvas:** drag the background to pan, use the mouse wheel to zoom around the cursor, or the − / + / **Fit** / **1:1** buttons (keys `+`, `-`, `0` = fit).
* **Layout:** the canvas fills the window. The snapshot timeline, the *Commit* and *Pinned* panels and the legend float on top and each collapses with its ▾. **⤢ Focus** (or `F`) collapses them all, and pressing it again restores them. The details drawer slides over the canvas (`Esc` closes it). *Fit* sizes the tree to the space the open panels leave free.
* **Live:** the page polls the catalog every 3 s, so commits made from a notebook or `spark-sql` appear too.

Things to try: create the demo table and **pin its data file and manifest**. Run a MOR `DELETE`: both pins stay (the manifest is *reused*, the file is *carried over*) and only a delete file appears. Run a COW `UPDATE`: the pinned file is *removed* and a rewritten copy added. Run a few more MOR commits, then **COMPACT**, and read the markers along the timeline.

How it works: `viz/app/app.py` (FastAPI) reads metadata with PyIceberg straight from the catalog and object store, and sends writes to the **Spark Thrift server** already running in `spark-iceberg` (port 10000), so no second Spark is started. The frontend (`viz/app/static/`) is plain HTML/CSS/JS with no build step. After editing it, run `docker compose up -d --build iceberg-viz`.

> Snapshot ids are shown as strings in the JSON viewer: they are 64-bit integers, too large for JavaScript numbers.
>
> Deep links (handy for demos): `http://localhost:8050/#open=pin:0,pin:0:0,file:0:0` pins manifest 0 and its first file, then opens that file. Other actions: `metadata`, `mlist`, `manifest:<i>`, `rows`, `snap:<n>` (view the n-th snapshot, 0 = oldest).

## Notebooks

Each notebook creates its own tables in the `demo.lab` namespace and can be run independently and repeatedly.

| # | Notebook | Topics |
|---|---|---|
| 00 | [Setup & architecture](notebooks/00_setup_and_architecture.ipynb) | how Spark, the catalog and storage fit together; the REST API; a first table |
| 01 | [Table anatomy](notebooks/01_table_anatomy.ipynb) | metadata.json → manifest list → manifests → Parquet, read by hand; column stats; metadata tables |
| 02 | [Writes & row-level ops](notebooks/02_writes_and_row_level_ops.ipynb) | INSERT / UPDATE / DELETE / MERGE / INSERT OVERWRITE; copy-on-write vs merge-on-read; position delete files |
| 03 | [Time travel & rollback](notebooks/03_time_travel_and_rollback.ipynb) | `VERSION AS OF`, `TIMESTAMP AS OF`, diffs, rollback, set-current, cherry-pick |
| 04 | [Schema evolution](notebooks/04_schema_evolution.ipynb) | field IDs; add / drop / rename / reorder / widen; why there's no "zombie" data; `mergeSchema` |
| 05 | [Partitioning](notebooks/05_partitioning.ipynb) | hidden partitioning, transforms, scan-planning pruning, partition evolution, bucketing |
| 06 | [Branches, tags & WAP](notebooks/06_branches_tags_wap.ipynb) | git-like refs, branch writes, fast-forward, write-audit-publish |
| 07 | [Table maintenance](notebooks/07_table_maintenance.ipynb) | small files, bin-pack / sort / z-order compaction, manifests, snapshot expiry, orphan files |
| 08 | [Incremental reads & CDC](notebooks/08_incremental_reads_and_cdc.ipynb) | incremental scans, `changes` table, changelog views, net changes, CDC → MERGE |
| 09 | [PyIceberg & DuckDB](notebooks/09_pyiceberg_and_duckdb.ipynb) | the same tables without Spark: create, append, scan, evolve; interop both ways |
| 10 | [Concurrency & commits](notebooks/10_concurrency_and_commits.ipynb) | optimistic concurrency, REST commit requirements, 409 conflicts, retries, isolation levels |

`notebooks/iceberg_helpers.py` contains small helpers the notebooks use to look underneath Iceberg: `list_files`, `tree`, `read_json`, `manifest_list`, `manifest_entries` (with decoded column stats), `files_scanned` (scan-planning pruning), `snapshots`, `files`.

## Project layout

```
.
├── docker-compose.yml        # the 4 services
├── conf/
│   └── spark-defaults.conf   # how Spark is wired to Iceberg (read it, it is commented)
├── viz/                      # Iceberg Metadata Explorer (FastAPI + static frontend)
│   ├── Dockerfile
│   └── app/{app.py, static/}
└── notebooks/                # mounted into the container: edits are saved on your machine
    ├── 00_… – 10_….ipynb
    └── iceberg_helpers.py
```

## Day-to-day commands

```bash
docker compose up -d                 # start
docker compose stop                  # stop, keep data
docker compose down                  # remove containers, keep data (volume rustfs-data)
docker compose down -v               # remove containers AND all table data (full reset)
docker compose logs -f spark-iceberg # logs
docker exec -it spark-iceberg spark-sql      # Spark SQL shell (catalog `demo` is the default)
docker exec -it spark-iceberg pyspark        # PySpark shell
```

Run every notebook headless, e.g. to check the setup works:

```bash
docker exec -w /home/iceberg/notebooks/notebooks spark-iceberg \
  bash -c 'for nb in [01]*.ipynb; do jupyter nbconvert --to notebook --execute --output-dir /tmp/out "$nb"; done'
```

(In Git Bash on Windows, prefix with `MSYS_NO_PATHCONV=1`.)

## Notes & troubleshooting

* **Port already in use.** Change the host side of the mapping in `docker-compose.yml` (e.g. `"8889:8888"`). The Spark master UI is on host port 8090 because 8080 is commonly taken.
* **Persistence.** Table files live in the `rustfs-data` volume and the catalog (a SQLite DB) in the `rest-catalog` volume, so both survive `docker compose down`. Use `docker compose down -v` to start completely fresh.
* **Versions are pinned together.** The REST fixture is pinned to `1.8.1` to match the Iceberg runtime in the Spark image. Newer fixtures reject the `%1F` namespace separator older clients send when resolving metadata tables like `t.snapshots` (HTTP 400 "Suspicious Path Character").
* **`remove_orphan_files` procedure.** It lists files through a Hadoop FileSystem, and this image has no Hadoop S3 connector. Notebook 07 implements the same reachability diff by hand, which also shows how it works.
* **Spark caches table metadata (~30 s).** After changing a table from another client (e.g. PyIceberg), run `REFRESH TABLE demo.lab.<t>`.
* **Why RustFS instead of MinIO?** The official Iceberg quickstart uses MinIO, but MinIO no longer publishes public container images. RustFS is S3- and MinIO-compatible (console on :9001).
* Credentials (`admin` / `password`) are for local use only.

## Further reading

* Iceberg table spec: https://iceberg.apache.org/spec/
* Spark integration docs (DDL, writes, procedures, metadata tables): https://iceberg.apache.org/docs/latest/spark-getting-started/
* REST catalog OpenAPI: https://github.com/apache/iceberg/blob/main/open-api/rest-catalog-open-api.yaml
* PyIceberg: https://py.iceberg.apache.org/
