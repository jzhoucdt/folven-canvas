"""Online maintenance commands for retained operation history."""

import argparse
import gzip
import json
import os
import time
from pathlib import Path


def backfill_retired_cursors(db, *, before_cursor=None, keep_tail_cursors=20000,
                             batch_size=5000, dry_run=False):
    with db.transaction() as run:
        head_row = run("SELECT cursor FROM sync_sequence WHERE id = 1").fetchone()
        head = int(head_row["cursor"] or 0) if head_row else 0
        cutoff = int(before_cursor) if before_cursor is not None else max(0, head - keep_tail_cursors)
        missing = []
        for start in range(1, cutoff, batch_size):
            end = min(cutoff, start + batch_size)
            if db.postgres:
                rows = run("""SELECT series.cursor FROM generate_series(?::bigint, ?::bigint) AS series(cursor)
                             LEFT JOIN operations o ON o.cursor = series.cursor
                             LEFT JOIN retired_operation_cursors r ON r.cursor = series.cursor
                             WHERE o.cursor IS NULL AND r.cursor IS NULL ORDER BY series.cursor""",
                           (start, end - 1)).fetchall()
                missing.extend(int(row["cursor"]) for row in rows)
            else:
                present = {int(row["cursor"]) for row in run(
                    "SELECT cursor FROM operations WHERE cursor >= ? AND cursor < ? UNION "
                    "SELECT cursor FROM retired_operation_cursors WHERE cursor >= ? AND cursor < ?",
                    (start, end, start, end)).fetchall()}
                missing.extend(cursor for cursor in range(start, end) if cursor not in present)
    if not dry_run and missing:
        for offset in range(0, len(missing), batch_size):
            batch = missing[offset:offset + batch_size]
            with db.transaction(write=True) as run:
                values = ",".join("(?)" for _ in batch)
                run(f"INSERT INTO retired_operation_cursors(cursor) VALUES {values} ON CONFLICT(cursor) DO NOTHING",
                    batch)
    return {"head_cursor": head, "cutoff_cursor": cutoff, "missing_cursors": len(missing),
            "inserted_cursors": 0 if dry_run else len(missing), "dry_run": dry_run}


def null_non_mcp_previous_value(db, *, batch_size=2000, sleep_ms=50, dry_run=False):
    if dry_run:
        with db.transaction() as run:
            count = run("SELECT COUNT(*) AS n FROM operations WHERE (via IS NULL OR via <> 'mcp') "
                        "AND previous_value IS NOT NULL").fetchone()["n"]
        return {"rows_nulled": int(count), "dry_run": True}
    changed = 0
    while True:
        with db.transaction(write=True) as run:
            rows = run("SELECT cursor FROM operations WHERE (via IS NULL OR via <> 'mcp') "
                       "AND previous_value IS NOT NULL ORDER BY cursor LIMIT ?", (batch_size,)).fetchall()
            cursors = [int(row["cursor"]) for row in rows]
            if cursors:
                marks = ",".join("?" for _ in cursors)
                changed += run(f"UPDATE operations SET previous_value = NULL WHERE cursor IN ({marks})",
                               cursors).rowcount
        if not cursors:
            break
        if sleep_ms:
            time.sleep(sleep_ms / 1000)
    return {"rows_nulled": changed, "dry_run": False}


def _iter_compaction_candidate_batches(db, cutoff_cursor, cutoff_ts_ms, *, batch_size=2000):
    if cutoff_cursor <= 1:
        return
    timestamp = db._operation_timestamp()
    sql = f"""WITH live_cursors(cursor) AS MATERIALIZED (
                 SELECT latest_cursor FROM entity_heads WHERE latest_cursor IS NOT NULL
                 UNION SELECT winner_cursor FROM entity_heads WHERE winner_cursor IS NOT NULL
                 UNION SELECT meta_cursor FROM entity_heads WHERE meta_cursor IS NOT NULL
             )
             SELECT o.*
             FROM operations o LEFT JOIN live_cursors l ON l.cursor = o.cursor
             WHERE o.cursor > ? AND o.cursor < ? AND {timestamp} < ? AND l.cursor IS NULL
             ORDER BY o.cursor LIMIT ?"""
    last_cursor = 0
    while True:
        with db.transaction() as run:
            rows = run(sql, (last_cursor, cutoff_cursor, cutoff_ts_ms, batch_size)).fetchall()
        if not rows:
            break
        yield rows
        last_cursor = int(rows[-1]["cursor"])


def compact_superseded_operations(db, *, min_age_days=14, keep_tail_cursors=20000,
                                  batch_size=2000, sleep_ms=50, archive_path=None,
                                  dry_run=True, now_ms=None):
    now_ms = int(now_ms if now_ms is not None else time.time() * 1000)
    with db.transaction() as run:
        row = run("SELECT cursor FROM sync_sequence WHERE id = 1").fetchone()
        max_cursor = int(row["cursor"] or 0) if row else 0
    cutoff_cursor = max_cursor - keep_tail_cursors
    cutoff_ts_ms = now_ms - min_age_days * 86400 * 1000
    candidate_cursors = []
    affected = {}
    estimated_bytes = 0
    archived = 0
    stream = None
    try:
        if not dry_run and archive_path:
            path = Path(archive_path)
            path.parent.mkdir(parents=True, exist_ok=True)
            stream = gzip.open(path, "wt", encoding="utf-8")
        for batch_rows in _iter_compaction_candidate_batches(
            db, cutoff_cursor, cutoff_ts_ms, batch_size=batch_size,
        ):
            for row in batch_rows:
                cursor = int(row["cursor"])
                owner = row["owner"]
                candidate_cursors.append(cursor)
                affected[owner] = max(affected.get(owner, 0), cursor)
                estimated_bytes += sum(len(str(row[key] or "")) for key in row.keys())
                if stream is not None:
                    stream.write(json.dumps(dict(row), separators=(",", ":"), ensure_ascii=False, default=str) + "\n")
        if stream is not None:
            stream.flush()
    finally:
        if stream is not None:
            stream.close()
    if not dry_run and archive_path:
        with gzip.open(Path(archive_path), "rt", encoding="utf-8") as verify_stream:
            archived = sum(1 for _ in verify_stream)
        if archived != len(candidate_cursors):
            raise RuntimeError(
                f"Archive verification failed: {archived} lines for {len(candidate_cursors)} candidates"
            )
    deleted = 0
    if not dry_run and candidate_cursors:
        for offset in range(0, len(candidate_cursors), batch_size):
            batch = candidate_cursors[offset:offset + batch_size]
            with db.transaction(write=True) as run:
                marks = ",".join("?" for _ in batch)
                run(f"INSERT INTO retired_operation_cursors(cursor) SELECT cursor FROM operations "
                    f"WHERE cursor IN ({marks}) ON CONFLICT(cursor) DO NOTHING", batch)
                run(f"DELETE FROM private_canvas_operations WHERE cursor IN ({marks})", batch)
                removed = run(f"DELETE FROM operations WHERE cursor IN ({marks})", batch).rowcount
                if removed:
                    db.invalidate_share_blob_scopes(run)
                deleted += removed
            if sleep_ms and offset + batch_size < len(candidate_cursors):
                time.sleep(sleep_ms / 1000)
        with db.transaction(write=True) as run:
            for owner, cursor in affected.items():
                db.set_compaction_watermark(owner, cursor + 1, run=run)
    return {"candidate_count": len(candidate_cursors), "deleted_count": deleted,
            "cutoff_cursor": cutoff_cursor, "cutoff_timestamp_ms": cutoff_ts_ms,
            "affected_owners": affected, "estimated_bytes": estimated_bytes,
            "archive_path": str(archive_path) if archive_path else None,
            "archive_verified_lines": archived, "dry_run": dry_run}


def _database(args):
    from .db import Database

    url = getattr(args, "db_url", None) or os.environ.get("DATABASE_URL")
    db_path = getattr(args, "db_path", None)
    if url is None and db_path:
        url = f"sqlite:///{db_path}"
    db = Database(url)
    db.initialize()
    return db


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--db-url")
    parser.add_argument("--db-path")
    commands = parser.add_subparsers(dest="command", required=True)
    def add_db_options(command_parser):
        command_parser.add_argument("--db-url", default=argparse.SUPPRESS)
        command_parser.add_argument("--db-path", default=argparse.SUPPRESS)
    backfill = commands.add_parser("backfill-retired")
    add_db_options(backfill)
    backfill.add_argument("--before-cursor", type=int)
    backfill.add_argument("--keep-tail-cursors", type=int, default=20000)
    backfill.add_argument("--batch-size", type=int, default=5000)
    backfill.add_argument("--dry-run", action="store_true")
    nuller = commands.add_parser("null-previous")
    add_db_options(nuller)
    nuller.add_argument("--batch-size", type=int, default=2000)
    nuller.add_argument("--sleep-ms", type=int, default=50)
    nuller.add_argument("--dry-run", action="store_true")
    compact = commands.add_parser("compact")
    add_db_options(compact)
    compact.add_argument("--min-age-days", type=int, default=14)
    compact.add_argument("--keep-tail-cursors", type=int, default=20000)
    compact.add_argument("--batch-size", type=int, default=2000)
    compact.add_argument("--sleep-ms", type=int, default=50)
    compact.add_argument("--archive-path")
    compact.add_argument("--apply", action="store_true")
    args = parser.parse_args(argv)
    db = _database(args)
    try:
        if args.command == "backfill-retired":
            result = backfill_retired_cursors(db, before_cursor=args.before_cursor,
                keep_tail_cursors=args.keep_tail_cursors, batch_size=args.batch_size, dry_run=args.dry_run)
        elif args.command == "null-previous":
            result = null_non_mcp_previous_value(db, batch_size=args.batch_size,
                sleep_ms=args.sleep_ms, dry_run=args.dry_run)
        else:
            result = compact_superseded_operations(db, min_age_days=args.min_age_days,
                keep_tail_cursors=args.keep_tail_cursors, batch_size=args.batch_size,
                sleep_ms=args.sleep_ms, archive_path=args.archive_path, dry_run=not args.apply)
        print(json.dumps(result, sort_keys=True))
    finally:
        db.close()


if __name__ == "__main__":
    main()
