"""Research-only PAX/manifest feasibility probe; never a production extractor."""
import hashlib, io, json, os, pathlib, stat, tarfile, tempfile

checks = []
def check(label, condition):
    assert condition, label
    checks.append(label)

def describe(root):
    entries = []
    for directory, dirs, files in os.walk(root, followlinks=False):
        for name in sorted(dirs + files):
            p = pathlib.Path(directory) / name
            s = p.lstat()
            rel = p.relative_to(root).as_posix()
            if stat.S_ISLNK(s.st_mode):
                entries.append(dict(path=rel, kind="link", target=os.readlink(p)))
            elif stat.S_ISDIR(s.st_mode):
                entries.append(dict(path=rel, kind="dir", mode=stat.S_IMODE(s.st_mode)))
            elif stat.S_ISREG(s.st_mode):
                entries.append(dict(path=rel, kind="file", mode=stat.S_IMODE(s.st_mode), sha256=hashlib.sha256(p.read_bytes()).hexdigest()))
            else:
                raise ValueError("UNSUPPORTED_ENTRY:" + rel)
    return sorted(entries, key=lambda e:e["path"])

def capture(root):
    manifest = describe(root)
    stream = io.BytesIO()
    with tarfile.open(fileobj=stream, mode="w", format=tarfile.PAX_FORMAT) as t:
        for e in manifest:
            t.add(root / e["path"], arcname=e["path"], recursive=False)
    return stream.getvalue(), manifest

def restore(payload, digest, manifest, destination, expected_env, actual_env):
    if expected_env != actual_env:
        raise ValueError("WRONG_ENVIRONMENT")
    if hashlib.sha256(payload).hexdigest() != digest:
        raise ValueError("DIGEST_MISMATCH")
    with tarfile.open(fileobj=io.BytesIO(payload), mode="r:") as t:
        members = t.getmembers()
        names = set()
        links = set()
        for m in members:
            p = pathlib.PurePosixPath(m.name)
            if p.is_absolute() or ".." in p.parts or "\\" in m.name or m.name in names or not p.parts:
                raise ValueError("UNSAFE_MEMBER")
            if not (m.isdir() or m.isfile() or m.issym()):
                raise ValueError("UNSUPPORTED_MEMBER")
            names.add(m.name)
            if m.issym(): links.add(m.name)
        for m in members:
            if any(str(parent) in links for parent in pathlib.PurePosixPath(m.name).parents):
                raise ValueError("SYMLINK_ANCESTOR")
        # Fresh, private staging root; no writes can traverse pre-existing links.
        destination.mkdir()
        for m in sorted(members, key=lambda m:(len(pathlib.PurePosixPath(m.name).parts),m.name)):
            if m.isdir(): (destination / m.name).mkdir(parents=True, exist_ok=True)
        for m in members:
            p = destination / m.name
            if m.isfile():
                p.parent.mkdir(parents=True, exist_ok=True)
                p.write_bytes(t.extractfile(m).read())
                p.chmod(m.mode & 0o7777)
        for m in members:
            if m.issym():
                (destination / m.name).symlink_to(m.linkname)
        # Directory modes last: read-only parents must not break staging writes.
        for m in reversed(members):
            if m.isdir(): (destination / m.name).chmod(m.mode & 0o7777)
    if describe(destination) != manifest:
        raise ValueError("MANIFEST_MISMATCH")

def rejects(label, fn, reason):
    try: fn()
    except ValueError as e: check(label, str(e).startswith(reason))
    else: raise AssertionError("expected rejection:"+label)

with tempfile.TemporaryDirectory(prefix="runx-r107-") as tmp:
    root = pathlib.Path(tmp)
    workspace = root / "source"
    workspace.mkdir()
    (workspace / "empty").mkdir()
    (workspace / "tool").write_bytes(b"#!/bin/sh\necho useful\n")
    (workspace / "tool").chmod(0o751)
    (workspace / "data").write_bytes(b"A\x00B")
    (workspace / "data").chmod(0o640)
    (workspace / "link").symlink_to("data")
    sentinel = root / "outside"
    sentinel.write_text("foreign-state")
    (workspace / "outside-link").symlink_to(str(sentinel))
    payload, manifest = capture(workspace)
    digest = hashlib.sha256(payload).hexdigest()
    restored = root / "replacement"
    restore(payload,digest,manifest,restored,"env-A","env-A")
    check("replacement-manifest-fidelity", describe(restored)==manifest)
    check("executable-mode",stat.S_IMODE((restored/"tool").stat().st_mode)==0o751)
    check("regular-file-bytes",(restored/"data").read_bytes()==b"A\x00B")
    check("outside-link-opaque-not-copied",os.readlink(restored/"outside-link")==str(sentinel) and not (restored/"outside").exists())
    check("outside-sentinel-preserved",sentinel.read_text()=="foreign-state")
    rejects("corrupt-archive",lambda:restore(payload+b"tamper",digest,manifest,root/"corrupt","env-A","env-A"),"DIGEST_MISMATCH")
    rejects("wrong-membership",lambda:restore(payload,digest,manifest,root/"wrong","env-A","env-B"),"WRONG_ENVIRONMENT")
    os.mkfifo(workspace/"pipe")
    rejects("fifo-fails-save-no-silent-omission",lambda:capture(workspace),"UNSUPPORTED_ENTRY")
    (workspace/"pipe").unlink()
    def bad_archive(items):
        buf=io.BytesIO()
        with tarfile.open(fileobj=buf,mode="w") as t:
            for name,kind,target in items:
                m=tarfile.TarInfo(name)
                if kind=="link": m.type=tarfile.SYMTYPE; m.linkname=target
                else: m.size=1
                t.addfile(m, None if kind=="link" else io.BytesIO(b"X"))
        return buf.getvalue()
    for label,items,reason in [
        ("parent-traversal",[("../outside","file","")],"UNSAFE_MEMBER"),
        ("absolute-path",[("/outside","file","")],"UNSAFE_MEMBER"),
        ("symlink-ancestor-write",[("escape","link",str(root)),("escape/outside","file","")],"SYMLINK_ANCESTOR"),
        ("duplicate-path",[("same","file",""),("same","file","")],"UNSAFE_MEMBER")]:
        bad=bad_archive(items)
        rejects(label,lambda bad=bad:restore(bad,hashlib.sha256(bad).hexdigest(),[],root/label,"env-A","env-A"),reason)
    print(json.dumps(dict(hypothesis="H2",status="PASS",checks=checks,archive_sha256=digest,manifest=manifest,python=os.sys.version,kernel=os.uname().release),indent=2))
