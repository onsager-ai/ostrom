"""Linux copy primitive for an offline restore drill. No live entry point.

The operator supplies read-only mounts, isolated scratch, the platform observation
and an independent monitor. Never use this output for handover or rollback.
"""
from contextlib import closing
import ctypes
from datetime import datetime, timezone
import multiprocessing
import os
from pathlib import Path
import signal
import sqlite3
import stat
import time


TOTAL_SECONDS = 90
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


def clock_sample():
    return {"utcNs": time.time_ns(), "monotonicNs": time.monotonic_ns()}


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
            first = clock_sample()
            versions = rows(db, "SELECT version FROM platform_schema_version ORDER BY version LIMIT 63")
            last = clock_sample()
            elapsed = last["monotonicNs"] - first["monotonicNs"]
            utc_elapsed = last["utcNs"] - first["utcNs"]
            require(utc_elapsed >= 0 and abs(utc_elapsed - elapsed) < 250_000_000)
            seconds, nanos = divmod(last["utcNs"], 1_000_000_000)
            instant = datetime.fromtimestamp(seconds, timezone.utc).replace(microsecond=nanos // 1000)
            as_of = instant.isoformat(timespec="milliseconds").replace("+00:00", "Z")
            require(versions == [(i,) for i in range(1, 63)])
            pinned()
            baseline = observe(db)
            pinned()
            copy_pages(db, target, pinned)
        finally:
            rows(db, "ROLLBACK")
    require(time.monotonic() - started < PIN_SECONDS)
    return {"asOf": as_of, "pinStart": first, "pinEnd": last}, baseline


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
                require(auth_state(auth) == initial)
                require(registry_state(registry, handle.fileno()) == original)
                require(scalar(auth, "PRAGMA data_version") == initial[0])
                require(metadata(oauth.lstat()) == auth_meta and identity(oauth) == auth_id)
                require(not auth.in_transaction)
                check_clock()

            stable()
            send(("quiet", time.monotonic(), None))
            time.sleep(QUIET_SECONDS)
            stable()
            start = time.monotonic()
            send(("copies", start, None))
            # No OAuth queries from progress callbacks while its backup is active.
            observation, baseline = pinned_copy(platform, pt, observe, check_clock, send)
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
    return observation


def _worker(pipe, parent_pid, deadline, *args):
    try:
        # Linux delivers these signals even when Python is inside a blocking
        # SQLite call. Only this disposable child arms a timer or death signal.
        parent_death_signal = 1  # PR_SET_PDEATHSIG
        require(ctypes.CDLL(None).prctl(parent_death_signal, signal.SIGKILL, 0, 0, 0) == 0)
        require(os.getppid() == parent_pid)
        signal.signal(signal.SIGALRM, signal.SIG_DFL)
        signal.pthread_sigmask(signal.SIG_UNBLOCK, {signal.SIGALRM})
        copy_end = deadline

        def arm(end):
            remaining = min(end, copy_end, deadline) - time.monotonic()
            require(remaining > 0)
            signal.setitimer(signal.ITIMER_REAL, remaining)

        def notify(message):
            nonlocal copy_end
            phase, start, _ = message
            if phase == "copies":
                copy_end = start + 10
            elif phase == "closed":
                copy_end = deadline
            duration = {"platform": PIN_SECONDS, "oauth": OAUTH_SECONDS}.get(phase)
            arm(start + duration if duration else deadline)
            pipe.send(message)
            if duration:
                # Startup covers initial reads. Recheck capacity before the
                # pinned platform transaction and the OAuth backup.
                require(pipe.recv() == phase)

        arm(deadline)
        value = acquire(*args, notify)
        pipe.send(("verified", time.monotonic(), value))
    except BaseException:
        # No SQLite exceptions, paths or row values in the parent or logs.
        raise SystemExit(1) from None
    finally:
        pipe.close()


def copy_for_drill(platform, oauth, registry, output, observe, check_conditions):
    """Return asOf and private pin timing only after clean exit and verification.

    observe(db) reads the platform baseline. check_conditions(phase) must
    raise on monitor loss, resource, release or filesystem events. Unaccepted
    scratch always remains under the operator's control.
    """
    context = multiprocessing.get_context("spawn")
    reader, writer = context.Pipe()
    deadline = time.monotonic() + TOTAL_SECONDS
    child = context.Process(target=_worker, args=(
        writer, os.getpid(), deadline, platform, oauth, registry, output, observe))
    wal = sidecars(platform)[0]
    wal_limit = None
    phase = "startup"
    copy_end = phase_end = deadline

    def guard():
        end = min(deadline, copy_end, phase_end)
        require(time.monotonic() < end)
        check_conditions(phase)
        if wal_limit is not None:
            require(wal.lstat().st_size <= wal_limit)
        require(time.monotonic() < end)

    try:
        guard()
        child.start()
        writer.close()
        while True:
            guard()
            if not reader.poll(0.025):
                continue
            try:
                message = reader.recv()
            except EOFError:
                raise RuntimeError("Drill worker exited without a verified copy") from None
            require(time.monotonic() < min(deadline, copy_end, phase_end))
            phase, start, value = message
            if phase == "quiet":
                continue
            if phase == "copies":
                copy_end = start + 10
            elif phase in ("platform", "oauth"):
                if phase == "platform":
                    wal_limit = value + WAL_GROWTH
                phase_end = start + (PIN_SECONDS if phase == "platform" else OAUTH_SECONDS)
                guard()
                reader.send(phase)
            elif phase == "released":
                phase_end = deadline
                wal_limit = None
            elif phase == "closed":
                phase_end = copy_end = deadline
            elif phase == "verified":
                while child.is_alive():
                    guard()
                    child.join(0.025)
                require(child.exitcode == 0)
                phase = "exit"
                guard()
                return value
            else:
                raise RuntimeError("Unknown drill phase")
    finally:
        writer.close()
        reader.close()
        if child.pid is not None and child.is_alive():
            child.kill()
            child.join(1)
            require(not child.is_alive())
        child.close()
