"""Linux copy primitive for an offline restore drill. No live entry point.

The operator supplies read-only mounts, isolated scratch, the platform observation
and an independent monitor. Never use this output for handover or rollback.
"""
from contextlib import closing
from datetime import datetime, timezone
import multiprocessing
import os
from pathlib import Path
import sqlite3
import stat
import time


QUIET_SECONDS = 62
WAL_GROWTH = 32 * 1024 * 1024
PIN_SECONDS = 5
OAUTH_SECONDS = 1


def require(condition):
    if not condition:
        raise RuntimeError("Drill observation invalid")


def identity(path):
    info = path.lstat()
    require(stat.S_ISREG(info.st_mode) and info.st_nlink == 1)
    require(info.st_uid == os.getuid() and stat.S_IMODE(info.st_mode) == 0o600)
    return info.st_dev, info.st_ino


def metadata(info):
    return (info.st_dev, info.st_ino, info.st_mode, info.st_nlink,
            info.st_uid, info.st_size, info.st_mtime_ns, info.st_ctime_ns)


def sidecars(path):
    return [Path(str(path) + suffix) for suffix in ("-wal", "-shm", "-journal")]


def absent(path):
    # exists() also returns False for dangling links.
    try:
        path.lstat()
    except FileNotFoundError:
        return True
    return False


def rows(db, query):
    with closing(db.execute(query)) as cursor:
        return cursor.fetchall()


def scalar(db, query):
    [(value,)] = rows(db, query)
    return value


def open_source(path, expected):
    db = sqlite3.connect(path.as_uri() + "?mode=ro&cache=private",
                         uri=True, timeout=0, isolation_level=None)
    try:
        rows(db, "PRAGMA query_only=ON")
        rows(db, "PRAGMA trusted_schema=OFF")
        require(scalar(db, "PRAGMA query_only") == 1 and scalar(db, "PRAGMA trusted_schema") == 0)
        # Never reopen the database inode with a raw descriptor in this process.
        matches = 0
        for fd in os.listdir("/proc/self/fd"):
            try:
                info = os.fstat(int(fd))
            except OSError:
                continue
            matches += (info.st_dev, info.st_ino) == expected
        require(matches == 1 and identity(path) == expected)
        return db
    except BaseException:
        db.close()
        raise


def new_target(path):
    with path.open("xb"):
        pass
    db = sqlite3.connect(path, timeout=0, isolation_level=None)
    try:
        rows(db, "PRAGMA trusted_schema=OFF")
        require(scalar(db, "PRAGMA journal_mode=DELETE") == "delete")
        return db
    except BaseException:
        db.close()
        raise


def auth_state(db):
    require(not db.in_transaction)
    version = scalar(db, "PRAGMA data_version")
    require(rows(db, "SELECT name FROM sqlite_schema WHERE type='table' ORDER BY name")
            == [("approval",), ("signing_key",), ("token",)])
    keys = rows(db, "SELECT id,key FROM signing_key ORDER BY id")
    require(len(keys) == 1 and keys[0][0] == 1 and len(keys[0][1]) == 43)
    approvals = rows(db, "SELECT id,hash,expires FROM approval ORDER BY id")
    require(all(expiry <= time.time_ns() // 1_000_000 for _, _, expiry in approvals))
    tokens = rows(db, "SELECT hash,resource,scope,expires FROM token ORDER BY hash")
    require(not db.in_transaction and scalar(db, "PRAGMA data_version") == version)
    return version, (keys, approvals, tokens)


def registry_state(path, fd):
    before = metadata(os.fstat(fd))
    require(metadata(path.lstat()) == before and 0 < before[5] <= 1024 * 1024)
    data = os.pread(fd, before[5], 0)
    require(len(data) == before[5] and metadata(os.fstat(fd)) == metadata(path.lstat()) == before)
    return before, data


def copy_pages(source, target, check):
    def progress(status, remaining, total):
        require(status in (sqlite3.SQLITE_OK, sqlite3.SQLITE_DONE))
        check()
    source.backup(target, pages=128, progress=progress, sleep=0)
    check()


def pinned_copy(platform, target, observe, check, send):
    wal, shm, journal = sidecars(platform)
    originals = [identity(path) for path in (platform, wal, shm)]
    require(absent(journal))
    with closing(open_source(platform, originals[0])) as db:
        require(scalar(db, "PRAGMA journal_mode") == "wal")
        before = wal.lstat().st_size
        started = time.monotonic()
        send(("platform", started, before))

        def pinned():
            check()
            require(db.in_transaction and time.monotonic() - started < PIN_SECONDS)
            require([identity(path) for path in (platform, wal, shm)] == originals)
            require(wal.lstat().st_size <= before + WAL_GROWTH and absent(journal))

        rows(db, "BEGIN")
        try:
            versions = rows(db, "SELECT version FROM platform_schema_version ORDER BY version")
            as_of = datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")
            require(versions == [(i,) for i in range(1, 63)])
            pinned()
            baseline = observe(db)
            pinned()
            copy_pages(db, target, pinned)
        finally:
            rows(db, "ROLLBACK")
    require(time.monotonic() - started < PIN_SECONDS)
    return as_of, baseline


def verify_copy(path, observe, expected):
    identity(path)
    require(all(absent(p) for p in sidecars(path)))
    with closing(sqlite3.connect(path.as_uri() + "?mode=ro&immutable=1", uri=True)) as db:
        rows(db, "PRAGMA query_only=ON")
        rows(db, "PRAGMA trusted_schema=OFF")
        require(scalar(db, "PRAGMA journal_mode") == "delete")
        require(rows(db, "PRAGMA quick_check") == [("ok",)] and not rows(db, "PRAGMA foreign_key_check"))
        require(observe(db) == expected)
    require(all(absent(p) for p in sidecars(path)))


def acquire(platform, oauth, registry, output, observe, send):
    os.umask(0o077)
    for path in (platform, oauth, registry, *sidecars(platform)[:2]):
        require(path.is_absolute() and path.resolve(strict=True) == path)
        require(os.statvfs(path).f_flag & os.ST_RDONLY)
        identity(path)
    require(os.getuid() != 0 and output.resolve(strict=True) == output)
    scratch = output.lstat()
    require(scratch.st_uid == os.getuid() and stat.S_IMODE(scratch.st_mode) == 0o700)
    require(not any(output.iterdir()))
    p, o, t = (output / name for name in ("platform.sqlite", "oauth.sqlite", "tokens.json"))
    offset = time.time() - time.monotonic()
    platform_id = identity(platform)
    auth_id = identity(oauth)
    auth_meta = metadata(oauth.lstat())
    registry_meta = metadata(registry.lstat())
    require(all(absent(path) for path in sidecars(oauth)))
    with closing(new_target(p)) as pt, closing(new_target(o)) as ot:
        with closing(open_source(oauth, auth_id)) as auth, open(
            registry, "rb", opener=lambda path, flags: os.open(path, flags | os.O_NOFOLLOW)
        ) as handle:
            require(scalar(auth, "PRAGMA journal_mode") == "delete")
            original = registry_state(registry, handle.fileno())
            require(original[0] == registry_meta)
            initial = auth_state(auth)

            def check_clock():
                require(abs(time.time() - time.monotonic() - offset) < 0.25)

            def stable():
                check_clock()
                require(identity(platform) == platform_id)
                require(metadata(oauth.lstat()) == auth_meta and all(absent(path) for path in sidecars(oauth)))
                require(auth_state(auth) == initial and registry_state(registry, handle.fileno()) == original)

            stable()
            time.sleep(QUIET_SECONDS)
            stable()
            start = time.monotonic()
            send(("copies", start, None))
            # No OAuth queries from progress callbacks while its backup is active.
            as_of, baseline = pinned_copy(platform, pt, observe, check_clock, send)
            send(("released", time.monotonic(), None))
            stable()
            started = time.monotonic()
            send(("oauth", started, None))
            copy_pages(auth, ot, lambda: require(time.monotonic() - started < OAUTH_SECONDS))
            stable()
            require(time.monotonic() - start < 10)
        send(("closed", time.monotonic(), None))
        for db in (pt, ot):
            require(scalar(db, "PRAGMA journal_mode=DELETE") == "delete")
    with t.open("xb") as dest:
        dest.write(original[1])
    verify_copy(p, observe, baseline)
    verify_copy(o, lambda db: auth_state(db)[1], initial[1])
    identity(t)
    require(t.read_bytes() == original[1])
    return as_of


def _worker(pipe, *args):
    try:
        value = acquire(*args, pipe.send)
        pipe.send(("verified", time.monotonic(), value))
    except BaseException:
        # Do not send SQLite exceptions, file names, or row values to the parent.
        raise SystemExit(1) from None
    finally:
        pipe.close()


def copy_for_drill(platform, oauth, registry, output, observe, check_conditions):
    """Return the observation time only after clean exit and verification.

    observe(db) is the operator's deterministic read-only platform baseline.
    check_conditions() must raise on a resource, release or filesystem event.
    A failed attempt leaves untrusted scratch for the operator to discard.
    """
    context = multiprocessing.get_context("spawn")
    reader, writer = context.Pipe(duplex=False)
    child = context.Process(target=_worker, args=(writer, platform, oauth, registry, output, observe))
    deadline = time.monotonic() + 90
    copy_end = phase_end = deadline
    wal = sidecars(platform)[0]
    wal_limit = None
    check_conditions()
    child.start()
    writer.close()
    try:
        while True:
            check_conditions()
            require(time.monotonic() < min(deadline, copy_end, phase_end))
            if wal_limit is not None:
                require(wal.lstat().st_size <= wal_limit)
            if not reader.poll(0.025):
                continue
            try:
                phase, start, value = reader.recv()
            except EOFError:
                raise RuntimeError("Drill worker exited without a verified copy") from None
            require(time.monotonic() < min(deadline, copy_end, phase_end))
            if phase == "copies":
                copy_end = start + 10
            elif phase == "platform":
                wal_limit = value + WAL_GROWTH
                phase_end = start + PIN_SECONDS
            elif phase == "oauth":
                phase_end = start + OAUTH_SECONDS
            elif phase == "released":
                phase_end = deadline
                wal_limit = None
            elif phase == "closed":
                phase_end = copy_end = deadline
            elif phase == "verified":
                child.join(max(0, deadline - time.monotonic()))
                require(child.exitcode == 0 and time.monotonic() < deadline)
                check_conditions()
                return value
            else:
                raise RuntimeError("Unknown drill phase")
    finally:
        reader.close()
        if child.is_alive():
            child.kill()
            child.join(1)
            require(not child.is_alive())
        child.close()
