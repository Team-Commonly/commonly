"""Workspace benchmark: six ways to give parallel workers their own writable copy of one repository.

  worktree     git worktree add
  clone        a full local git clone
  shared       git clone --shared, which borrows the original's objects
  layerfs      a LayerFS workspace mounted on the host, as an ordinary user
  layerfs-api  a LayerFS branch changed through file calls, with no mount
  overlayfs    kernel overlayfs, mounted with sudo; a speed floor only

Modes: "size" (timings and byte checks for N workspaces) and "integrity" (attempts to lose data).
Every arm installs packages from one shared npm cache.
Every result is one JSON line in raw.jsonl. Standard library only.
"""
import argparse, hashlib, json, os, random, shutil, subprocess, threading, time
from concurrent.futures import ThreadPoolExecutor

P = argparse.ArgumentParser()
P.add_argument("mode", choices=["size", "integrity"])
P.add_argument("--arms", default="worktree,clone,shared,layerfs,layerfs-api,overlayfs")
P.add_argument("--n", type=int, default=1)
P.add_argument("--repeats", default="", help="comma-separated; each is one full interleaved round. Empty: none")
P.add_argument("--quick", type=int, default=5, help="extra create/remove rounds without an install")
for a in ("--base", "--work", "--out", "--layerfs"):
    P.add_argument(a, required=True)
A = P.parse_args()
A.repeats = [int(r) for r in A.repeats.split(",") if r]
A.repeat = A.repeats[0] if A.repeats else 0
# git may start clean-up in the background after a commit or fetch, which would run into the next step's timer.
os.environ.update(GIT_CONFIG_COUNT="2", GIT_CONFIG_KEY_0="gc.auto", GIT_CONFIG_VALUE_0="0",
                  GIT_CONFIG_KEY_1="maintenance.auto", GIT_CONFIG_VALUE_1="false")
RAW = open(os.path.join(A.out, "raw.jsonl"), "a")
LOCK = threading.Lock()


def rec(kind, arm, **kw):
    with LOCK:
        RAW.write(json.dumps(dict(kind=kind, arm=arm, n=A.n, repeat=A.repeat, **kw)) + "\n")
        RAW.flush()


class Failed(Exception):
    pass


def run(cmd, cwd=None, env=None, ok=(0,), timeout=1500):
    p = subprocess.run(cmd, cwd=cwd, env=env, capture_output=True, text=True, timeout=timeout, stdin=subprocess.DEVNULL)
    if ok is not None and p.returncode not in ok:
        raise Failed(f"{' '.join(map(str, cmd))[:300]} -> {p.returncode}: {(p.stderr or p.stdout).strip()[:500]}")
    return p


def retried(arm, what, fn, tries=8):
    """Retries a step that parallel work can trip. Every retry is recorded, never hidden."""
    for i in range(tries):
        try:
            return fn()
        except Failed as e:
            rec("retry", arm, what=what, attempt=i + 1, error=str(e)[:400])
            if i == tries - 1:
                raise
            time.sleep(0.02 * (i + 1))


def disk(path):
    """Bytes allocated under path, without crossing into mounted workspaces."""
    os.sync()
    p = subprocess.run(["sudo", "du", "-sx", "-B1", path], capture_output=True, text=True)
    return int(p.stdout.split()[0])


def tree(path, only=None, skip=(".git",)):
    """{relative path: fingerprint}. Covers names, links, exec bits and contents."""
    out = {}
    top = os.path.join(path, only) if only else path
    for r, ds, fs in os.walk(top):
        links = [d for d in ds if os.path.islink(os.path.join(r, d))]
        ds[:] = [d for d in ds if d not in skip and d not in links]
        for f in fs + links:
            if f in skip:
                continue
            p = os.path.join(r, f)
            rel = os.path.relpath(p, path)
            if os.path.islink(p):
                out[rel] = "link " + os.readlink(p)
            else:
                h = hashlib.sha256()
                with open(p, "rb") as s:
                    for b in iter(lambda: s.read(1 << 20), b""):
                        h.update(b)
                out[rel] = f"{bool(os.stat(p).st_mode & 0o100)} {h.hexdigest()}"
    return out


def source_tree(path):
    """Everything but installed packages and the folder the CLI tests generate, which git ignores and LayerFS keeps."""
    return {k: v for k, v in tree(path, skip=(".git", "node_modules")).items() if not k.startswith("cli/assets/webhook-sdk/")}


def compare(arm, what, got, want, **kw):
    diff = sorted(k for k in got.keys() | want.keys() if got.get(k) != want.get(k))
    rec("bytes", arm, what=what, ok=not diff, files=len(want), missing=sum(k not in got for k in diff),
        extra=sum(k not in want for k in diff), changed=sum(k in got and k in want for k in diff), sample=diff[:12], **kw)
    return not diff


# ---------------------------------------------------------------- arms
class Arm:
    mounted = True
    commits = True

    def __init__(self):
        self.root = os.path.join(A.work, self.name)
        os.makedirs(self.root, mode=0o700)

    def edit(self, ws, path, ops):
        apply_ops(path, ops)


class Worktree(Arm):
    name = "worktree"

    def setup(self):
        self.repo = os.path.join(self.root, "base.git")
        run(["git", "clone", "-q", "--bare", "--no-hardlinks", A.base, self.repo])
        for k, v in (("user.name", "bench"), ("user.email", "bench@example.invalid"), ("gc.auto", "0")):
            run(["git", "-C", self.repo, "config", k, v])

    def create(self, ws):
        p = os.path.join(self.root, ws)
        retried(self.name, "create", lambda: run(["git", "-C", self.repo, "worktree", "add", "-q", "-B", ws, p, "main"]))
        return p

    def remove(self, ws, path):
        if os.path.exists(path):
            retried(self.name, "remove", lambda: run(["git", "-C", self.repo, "worktree", "remove", "--force", path]))
        retried(self.name, "remove", lambda: run(["git", "-C", self.repo, "branch", "-q", "-D", ws]))

    def commit(self, ws, path, msg="bench"):
        run(["git", "add", "-A"], cwd=path)
        run(["git", "commit", "-q", "-m", msg], cwd=path)

    def export(self, ws, path, dest):
        os.makedirs(dest)
        ref = subprocess.Popen(["git", "archive", "HEAD"], cwd=path, stdout=subprocess.PIPE)
        subprocess.run(["tar", "-x", "-C", dest], stdin=ref.stdout, check=True)
        if ref.wait():
            raise Failed("git archive failed")

    def publish(self, ws, path):
        p = run(["git", "push", "-q", ".", "HEAD:refs/heads/main"], cwd=path, ok=None)
        return p.returncode == 0, (p.stderr or p.stdout).strip()[:300]

    def take_main(self, ws, path):
        p = run(["git", "merge", "-q", "--no-edit", "main"], cwd=path, ok=None)
        if p.returncode:
            run(["git", "merge", "--abort"], cwd=path, ok=None)
        return p.returncode == 0, (p.stdout + p.stderr).strip()[:300]

    def show(self, ref, rel):
        return run(["git", "-C", self.repo, "show", f"{ref}:{rel}"]).stdout


class Clone(Worktree):
    name = "clone"
    flags = ()

    def create(self, ws):
        p = os.path.join(self.root, ws)
        run(["git", "clone", "-q", *self.flags, "--branch", "main", self.repo, p])
        run(["git", "-C", p, "config", "user.name", "bench"])
        run(["git", "-C", p, "config", "user.email", "bench@example.invalid"])
        return p

    def remove(self, ws, path):
        run(["rm", "-rf", path])

    def publish(self, ws, path):
        p = run(["git", "push", "-q", "origin", "HEAD:refs/heads/main"], cwd=path, ok=None)
        return p.returncode == 0, (p.stderr or p.stdout).strip()[:300]

    def take_main(self, ws, path):
        run(["git", "fetch", "-q", "origin", "main"], cwd=path)
        p = run(["git", "merge", "-q", "--no-edit", "FETCH_HEAD"], cwd=path, ok=None)
        if p.returncode:
            run(["git", "merge", "--abort"], cwd=path, ok=None)
        return p.returncode == 0, (p.stdout + p.stderr).strip()[:300]

    def show(self, ref, rel):
        if ref == "main":
            return super().show(ref, rel)
        return run(["git", "-C", os.path.join(self.root, ref), "show", f"HEAD:{rel}"]).stdout


class Shared(Clone):
    name = "shared"
    flags = ("--shared",)


class LayerFS(Arm):
    name = "layerfs"

    def call(self, *args, ok=(0,)):
        return run([A.layerfs, *args, "--json"], env=self.env, ok=ok)

    def setup(self):
        self.env = {"PATH": os.environ["PATH"], "HOME": self.root, "LAYERFS_ROOT": self.root, "LAYERFS_CALLER": "user_bench"}
        src = os.path.join(A.work, self.name + "-import")
        run(["git", "clone", "-q", A.base, src])
        shutil.rmtree(os.path.join(src, ".git"))
        self.call("home", "init")
        self.call("store", "create", "bench")
        t = time.perf_counter()
        self.call("project", "init", "bench/repo", src)
        rec("time", self.name, metric="import_once", seconds=time.perf_counter() - t)
        shutil.rmtree(src)

    def mount(self, branch, ws):
        return json.loads(self.call("workspace", "mount", "bench/repo", branch, "--host", "--name", ws).stdout)["path"]

    def create(self, ws):
        self.call("branch", "fork", "bench/repo", ws, "main")
        return self.mount(ws, ws)

    def remove(self, ws, path):
        retried(self.name, "remove", lambda: self.call("workspace", "unmount", "host:" + ws, "--discard"))
        retried(self.name, "remove", lambda: self.call("branch", "remove", "bench/repo", ws))

    def commit(self, ws, path, msg="bench"):
        return json.loads(self.call("workspace", "commit", "host:" + ws, "-m", msg).stdout)

    def export(self, ws, path, dest):
        self.call("project", "export", "bench/repo", dest, "--branch", ws)

    def publish(self, ws, path):
        p = self.call("branch", "publish", "bench/repo", ws, ok=None)
        return p.returncode == 0, (p.stderr or p.stdout).strip()[:300]

    def take_main(self, ws, path):
        p = self.call("branch", "merge", "bench/repo", ws, "main", "-m", "take main", ok=None)
        return p.returncode == 0, (p.stderr or p.stdout).strip()[:300]

    def show(self, ref, rel):
        return json.loads(self.call("file", "read", "bench/repo", ref, "/" + rel).stdout)["text"]


class LayerFSApi(LayerFS):
    name = "layerfs-api"
    mounted = False

    def create(self, ws):
        self.call("branch", "fork", "bench/repo", ws, "main")
        return None

    def remove(self, ws, path):
        self.call("branch", "remove", "bench/repo", ws)

    def commit(self, ws, path, msg="bench"):
        pass  # every file call is already a commit

    def edit(self, ws, path, ops):
        if any(op == "mv" for op, _, _ in ops):
            self.call("file", "mkdir", "bench/repo", ws, "/bench-area/moved")
        tmp = os.path.join(A.work, f"payload-{ws}")
        for op, rel, arg in ops:
            if op == "write":
                with open(tmp, "wb") as h:
                    h.write(arg)
                self.call("file", "write", "bench/repo", ws, "/" + rel, "--from", tmp)
            elif op == "rm":
                self.call("file", "rm", "bench/repo", ws, "/" + rel)
            elif op == "mv":
                self.call("file", "mv", "bench/repo", ws, "/" + rel, "/" + arg)


class Overlay(Arm):
    name = "overlayfs"
    commits = False

    def setup(self):
        self.lower = os.path.join(self.root, "lower")
        run(["git", "clone", "-q", A.base, self.lower])
        shutil.rmtree(os.path.join(self.lower, ".git"))

    def create(self, ws):
        d = {k: os.path.join(self.root, ws, k) for k in ("upper", "work", "merged")}
        for p in d.values():
            os.makedirs(p)
        run(["sudo", "mount", "-t", "overlay", "overlay", "-o",
             f"lowerdir={self.lower},upperdir={d['upper']},workdir={d['work']}", d["merged"]])
        return d["merged"]

    def remove(self, ws, path):
        run(["sudo", "umount", path])
        run(["sudo", "rm", "-rf", os.path.dirname(path)])


ARMS = {c.name: c for c in (Worktree, Clone, Shared, LayerFS, LayerFSApi, Overlay)}


# ---------------------------------------------------------------- the same edits everywhere
def make_ops(reference, seed):
    rnd = random.Random(seed)
    files = sorted(p for p in tree(reference) if p.startswith("docs/") and p.endswith(".md") and " " not in p)
    pick = rnd.sample(files, 24)
    big = "backend/docs/skills/awesome-agent-skills-index.json"
    with open(os.path.join(reference, big), "rb") as h:
        data = bytearray(h.read())
    data[1_000_000:1_065_536] = rnd.randbytes(65_536)
    ops = [("write", big, bytes(data)), ("write", "bench-area/big.bin", rnd.randbytes(8 << 20)), ("write", "bench-area/empty.txt", b"")]
    ops += [("write", f"bench-area/text-{i}.txt", f"seed {seed} file {i}\n".encode() * (i + 1)) for i in range(12)]
    ops += [("write", p, open(os.path.join(reference, p), "rb").read() + b"\nedited by the benchmark\n") for p in pick[:8]]
    ops += [("rm", p, None) for p in pick[8:16]]
    ops += [("mv", p, f"bench-area/moved/{i}.md") for i, p in enumerate(pick[16:])]
    return ops


def apply_ops(path, ops):
    for op, rel, arg in ops:
        p = os.path.join(path, rel)
        if op == "write":
            os.makedirs(os.path.dirname(p), exist_ok=True)
            with open(p, "wb") as h:
                h.write(arg)
        elif op == "rm":
            os.remove(p)
        elif op == "mv":
            os.makedirs(os.path.dirname(os.path.join(path, arg)), exist_ok=True)
            os.rename(p, os.path.join(path, arg))


def watch_machine():
    """Memory, load and the biggest processes every 10 s in the job log, so a machine that stops says why."""
    while True:
        with open("/proc/meminfo") as h:
            m = {l.split(":")[0]: int(l.split()[1]) // 1024 for l in h}
        top = run(["ps", "-eo", "rss,comm", "--sort=-rss"], ok=None).stdout.splitlines()[1:4]
        print(f'machine: free {m["MemAvailable"]} MB, swap free {m["SwapFree"]} MB, tmpfs {m["Shmem"]} MB, load {os.getloadavg()[0]:.1f}, top',
              "; ".join(" ".join(x.split()) for x in top), flush=True)
        time.sleep(10)


# Two suites at once, two workers each, on every arm: the runner has four CPUs and 16 GB. Four suites
# with one worker each grew to about 4 GB apiece and stopped both trial machines in their first round,
# one with LayerFS workspaces and one with clones; neither gave a timing. One workspace keeps the
# default workers.
SUITES = threading.Semaphore(2)


def install_and_test(arm, ws, path):
    """npm ci for the CLI package, then its test suite, as this repository's CI does."""
    cli = os.path.join(path, "cli")
    home = os.path.join(A.work, "home", arm.name, ws)
    os.makedirs(home, exist_ok=True)
    env = {**os.environ, "HOME": home, "npm_config_cache": os.path.join(A.work, "npm-cache"), "CI": "true"}
    t = time.perf_counter()
    run(["npm", "ci", "--include=dev", "--prefer-offline", "--no-audit", "--no-fund"], cwd=cli, env=env)
    t1 = time.perf_counter()
    report = os.path.join(home, "jest.json")
    workers = [] if A.n == 1 else ["--maxWorkers=2"]
    # Two suites load backend TypeScript and need backend's dependencies too; they are left out on every arm.
    with SUITES:
        started = time.perf_counter()
        p = run(["npm", "test", "--", "--json", "--outputFile=" + report, "--silent", *workers,
                 "--testPathIgnorePatterns", "/node_modules/", "mention-event-types.contract", "verify.test.mjs"], cwd=cli, env=env, ok=None)
        t2 = time.perf_counter()
    try:
        with open(report) as h:
            j = json.load(h)
        failed = sorted(f'{os.path.basename(s["name"])}: {t["fullName"]}: {(t["failureMessages"] or [""])[0][:300]}'
                        for s in j["testResults"] for t in s["assertionResults"] if t["status"] == "failed")
        rec("tests", arm.name, ws=ws, install=t1 - t, tests=t2 - started, waited=started - t1, total=t2 - t, exit=p.returncode, passed=j["numPassedTests"],
            failed=j["numFailedTests"], broken_suites=j["numRuntimeErrorTestSuites"], failures=failed)
    except (OSError, ValueError) as e:
        rec("tests", arm.name, ws=ws, install=t1 - t, tests=t2 - started, waited=started - t1, total=t2 - t, exit=p.returncode, passed=None, failed=None,
            error=(str(e) + p.stderr[-400:])[:600])


def timed(metric, arm, fn, items, ex, **kw):
    each = {}

    def one(x):
        t = time.perf_counter()
        r = fn(x)
        each[x] = time.perf_counter() - t
        return r
    t = time.perf_counter()
    res = list(ex.map(one, items))
    rec("time", arm.name, metric=metric, seconds=time.perf_counter() - t, each=[each[x] for x in items], **kw)
    return dict(zip(items, res))


def quick_round(arm, i):
    """Ready and clean-up times, and disk at the moment the workspaces are ready."""
    names = [f"q{i}-{k}" for k in range(A.n)]
    with ThreadPoolExecutor(A.n) as ex:
        before = disk(arm.root)
        paths = timed("ready", arm, arm.create, names, ex, round=i)
        rec("disk", arm.name, when="ready", per_workspace=(disk(arm.root) - before) / A.n, round=i)
        if arm.mounted:
            timed("read_every_file", arm, lambda w: len(tree(paths[w])), names, ex, round=i)
        timed("remove_unused", arm, lambda w: arm.remove(w, paths[w]), names, ex, round=i)


def full_round(arm, reference, expected, ops, npm):
    names = [f"w{A.repeat}-{k}" for k in range(A.n)]
    with ThreadPoolExecutor(A.n) as ex:
        before = disk(arm.root)
        paths = timed("ready_full_round", arm, arm.create, names, ex)
        if arm.mounted:
            timed("install_and_tests", arm, lambda w: install_and_test(arm, w, paths[w]), names, ex)
            rec("disk", arm.name, when="after install and tests", per_workspace=(disk(arm.root) - before) / A.n)
        timed("edits", arm, lambda w: arm.edit(w, paths[w], ops), names, ex)
        live = {}
        for w in names:
            if arm.mounted:
                live[w] = source_tree(paths[w])
                compare(arm.name, "live files after install, tests and edits", live[w], expected, ws=w)
                got = tree(paths[w], only="cli/node_modules")
                npm.setdefault("want", got)
                compare(arm.name, "installed packages, against the first worktree", got, npm["want"], ws=w)
        if arm.commits:
            timed("commit", arm, lambda w: arm.commit(w, paths[w]), names, ex)
            rec("disk", arm.name, when="after commit", per_workspace=(disk(arm.root) - before) / A.n)
            for w in names:
                dest = os.path.join(A.work, "export")
                arm.export(w, paths[w], dest)
                compare(arm.name, "committed files, exported again", source_tree(dest), expected, ws=w)
                if arm.name == "layerfs":
                    compare(arm.name, "committed packages, exported again", tree(dest, only="cli/node_modules"), npm["want"], ws=w)
                run(["rm", "-rf", dest])
        timed("remove_used", arm, lambda w: arm.remove(w, paths[w]), names, ex)


def size_mode(arms):
    reference = os.path.join(A.work, "reference")
    run(["git", "clone", "-q", A.base, reference])
    shutil.rmtree(os.path.join(reference, ".git"))
    run(["npm", "ci", "--include=dev", "--no-audit", "--no-fund", "--ignore-scripts"], cwd=os.path.join(reference, "cli"),
        env={**os.environ, "npm_config_cache": os.path.join(A.work, "npm-cache")})
    shutil.rmtree(os.path.join(reference, "cli", "node_modules"))
    npm = {}
    if arms[0].name == "worktree":  # the package reference comes from a git worktree, outside every timer
        w = arms[0].create("npmref")
        run(["npm", "ci", "--include=dev", "--prefer-offline", "--no-audit", "--no-fund"], cwd=os.path.join(w, "cli"),
            env={**os.environ, "npm_config_cache": os.path.join(A.work, "npm-cache")})
        npm["want"] = tree(w, only="cli/node_modules")
        arms[0].remove("npmref", w)
    for i in range(A.quick + 1):  # round 0 is a warm-up
        k = (A.repeat + i) % len(arms)
        for arm in arms[k:] + arms[:k]:
            guarded(arm, "quick round", lambda: quick_round(arm, i))
    for r in A.repeats:
        A.repeat = r
        ops = make_ops(reference, 1000 + r)
        expected_dir = os.path.join(A.work, "expected")
        shutil.copytree(reference, expected_dir, symlinks=True)
        apply_ops(expected_dir, ops)
        expected = tree(expected_dir)
        shutil.rmtree(expected_dir)
        k = r % len(arms)
        for arm in arms[k:] + arms[:k]:
            print(time.strftime("%T"), "full round", r, arm.name, flush=True)
            guarded(arm, "full round", lambda: full_round(arm, reference, expected, ops, npm))


def guarded(arm, what, fn):
    try:
        fn()
    except Exception as e:  # reported as a failure; the other arms still run
        rec("stopped", arm.name, what=what, error=f"{type(e).__name__}: {e}"[:900])
        print("STOPPED", arm.name, what, str(e)[:300], flush=True)
        if isinstance(arm, LayerFS):
            for args in (("workspace", "list"), ("store", "doctor", "bench")):
                p = subprocess.run([A.layerfs, *args, "--json"], env=arm.env, capture_output=True, text=True, timeout=120)
                rec("doctor", arm.name, call=" ".join(args), exit=p.returncode, out=(p.stdout or p.stderr)[:900])


# ---------------------------------------------------------------- integrity
def loss(arm, case, lost, detail="", **kw):
    rec("integrity", arm.name, case=case, lost=bool(lost), detail=str(detail)[:700], **kw)
    print("LOST" if lost else "kept", arm.name, case, str(detail)[:200], flush=True)


def put(path, rel, text):
    apply_ops(path, [("write", rel, text.encode() if isinstance(text, str) else text)])


def seed(arm, ws, files):
    p = arm.create(ws)
    arm.edit(ws, p, [("write", rel, text.encode() if isinstance(text, str) else text) for rel, text in files.items()])
    arm.commit(ws, p)
    ok, why = arm.publish(ws, p)
    arm.remove(ws, p)
    if not ok:
        raise Failed("seed was not published: " + why)


LINES = [f"line {i}\n" for i in range(40)]


def lines(at, who):
    return "".join(LINES[:at] + [f"changed by {who}\n"] + LINES[at + 1:])


def two_branches(arm, case, line_b):
    """Two workspaces on two branches change one file, then both publish."""
    rel = f"bench-area/{case}.txt"
    seed(arm, case + "-seed", {rel: "".join(LINES)})
    a, b = case + "-a", case + "-b"
    pa, pb = arm.create(a), arm.create(b)
    arm.edit(a, pa, [("write", rel, lines(3, "a").encode())])
    arm.edit(b, pb, [("write", rel, lines(line_b, "b").encode())])
    arm.commit(a, pa)
    arm.commit(b, pb)
    a_ok, _ = arm.publish(a, pa)
    direct, why = arm.publish(b, pb)
    merged, merge_why = (True, "") if direct else arm.take_main(b, pb)
    final = direct or (merged and arm.publish(b, pb)[0])
    text = arm.show("main", rel)
    b_kept = "changed by b" in (text if final else arm.show(b, rel))
    loss(arm, case, not (a_ok and "changed by a" in text and b_kept), f"second publish refused: {not direct}; merged: {merged}; {merge_why or why}",
         refused=not direct, merged=merged, both_on_main="changed by a" in text and "changed by b" in text)
    arm.remove(a, pa)
    arm.remove(b, pb)


def two_branches_parent(arm):
    """One workspace writes into a folder while the other replaces that folder with a file. Both then publish."""
    case = "two-branches-parent-replaced"
    seed(arm, case + "-seed", {"bench-area/dir/keep.txt": "keep\n"})
    a, b = case + "-a", case + "-b"
    pa, pb = arm.create(a), arm.create(b)
    put(pa, "bench-area/dir/work.txt", "written by a\n")
    replace_parent(pb)
    arm.commit(a, pa)
    arm.commit(b, pb)
    b_ok, _ = arm.publish(b, pb)
    direct, why = arm.publish(a, pa)
    merged, merge_why = (True, "") if direct else arm.take_main(a, pa)
    final = direct or (merged and arm.publish(a, pa)[0])
    dest = os.path.join(A.work, "export-parent")
    arm.export(a, pa, dest)  # a's own branch, after whatever the merge did to it
    kept = os.path.isfile(os.path.join(dest, "bench-area/dir/work.txt"))
    loss(arm, case, not (b_ok and kept), f"second publish refused: {not direct}; merge accepted: {merged}; a's file on its branch: {kept}; "
         f"{merge_why or why}", refused=not direct, merged=merged, landed=final)
    run(["rm", "-rf", dest])
    arm.remove(a, pa)
    arm.remove(b, pb)


def one_branch(arm, case, change_a, change_b, seeds, needle_a, needle_b):
    """Two LayerFS workspaces on ONE branch. git refuses to check a branch out twice, so only LayerFS runs this."""
    seed(arm, case + "-seed", seeds)
    arm.call("branch", "fork", "bench/repo", case, "main")
    a, b = case + "-a", case + "-b"
    pa, pb = arm.mount(case, a), arm.mount(case, b)
    change_a(pa)
    change_b(pb)
    out = []
    for w in (b, a):  # b lands first, then a commits over a branch that moved
        p = arm.call("workspace", "commit", "host:" + w, "-m", w, ok=None)
        out.append((p.returncode, (p.stdout if p.returncode == 0 else p.stderr).strip()[:220]))

    def holds(path, needle):
        for r, _, fs in os.walk(path):
            for f in fs:
                try:
                    with open(os.path.join(r, f), "rb") as h:
                        if needle in h.read():
                            return True
                except OSError:
                    pass
        return False
    # Bytes count as kept if they are in any committed version of the branch or still in the workspace that wrote them.
    places = {"a": holds(os.path.join(pa, "bench-area"), needle_a), "b": holds(os.path.join(pb, "bench-area"), needle_b)}
    for c in json.loads(arm.call("commit", "list", "bench/repo", case).stdout)["items"]:
        dest = os.path.join(A.work, "at")
        arm.call("project", "export", "bench/repo", dest, "--branch", case, "--at", c["commit"], "--path", "/bench-area")
        places["a"] |= holds(dest, needle_a)
        places["b"] |= holds(dest, needle_b)
        run(["rm", "-rf", dest])
    loss(arm, case, not (places["a"] and places["b"]), f"a kept: {places['a']}, b kept: {places['b']}; commits: {out}")
    for w in (a, b):
        arm.call("workspace", "unmount", "host:" + w, "--discard")
    arm.call("branch", "remove", "bench/repo", case)


def replace_parent(path):
    shutil.rmtree(os.path.join(path, "bench-area/dir"))
    put(path, "bench-area/dir", "now a file, by b\n")


def big_delete(arm):
    """Deletes a large, hard-link-heavy node_modules with many processes while other work goes on."""
    env = {**os.environ, "npm_config_cache": os.path.join(A.work, "npm-cache")}
    x, y = arm.create("del-x"), arm.create("del-y")
    before_y = tree(y)
    t = time.perf_counter()
    run(["npm", "ci", "--include=dev", "--no-audit", "--no-fund", "--ignore-scripts"], cwd=os.path.join(x, "backend"), env=env)
    nm = os.path.join(x, "backend/node_modules")
    made = links = 0
    for r, _, fs in list(os.walk(nm)):  # a second, hard-linked copy, as a package store would make
        dest = os.path.join(x, "backend/node_modules/.store", os.path.relpath(r, nm))
        os.makedirs(dest, exist_ok=True)
        for f in fs:
            made += 1
            p = os.path.join(r, f)
            if not os.path.islink(p):
                try:
                    os.link(p, os.path.join(dest, f))
                    links += 1
                except OSError as e:
                    rec("note", arm.name, what="hard link refused", error=str(e))
                    break
    rec("time", arm.name, metric="big_install", seconds=time.perf_counter() - t, files=made, links=links)
    stop, wrote, errors = threading.Event(), {}, []

    def worker(path, tag):
        i = 0
        while not stop.is_set():
            rel, data = f"bench-area/{tag}-{i}.bin", random.Random(f"{tag}{i}").randbytes(40_000 + 997 * (i % 50))
            try:
                put(path, rel, data)
                wrote[(path, rel)] = hashlib.sha256(data).hexdigest()
                with open(os.path.join(path, "README.md"), "rb") as h:
                    h.read()
            except OSError as e:
                errors.append(f"{tag}: {e}")
                if len(errors) > 20:
                    return
            i += 1
    ts = [threading.Thread(target=worker, args=a) for a in ((x, "same"), (y, "other"))]
    [t.start() for t in ts]
    t = time.perf_counter()
    p = subprocess.run("find . -type f -print0 | xargs -0 -P 16 -n 40 rm -f; rm -rf ../node_modules", shell=True, cwd=nm,
                       capture_output=True, text=True)
    took = time.perf_counter() - t
    time.sleep(1)
    stop.set()
    [t.join() for t in ts]
    bad = []
    for (path, rel), want in wrote.items():
        try:
            with open(os.path.join(path, rel), "rb") as h:
                if hashlib.sha256(h.read()).hexdigest() != want:
                    bad.append("wrong bytes " + rel)
        except OSError as e:
            bad.append(f"{rel}: {e}")
    try:
        gone = not os.path.lexists(nm)
        now_y = tree(y)
        bad += ["other workspace changed: " + k for k in before_y if now_y.get(k) != before_y[k]]
    except OSError as e:
        gone = False
        bad.append(f"workspace unreadable: {e}")
    rec("time", arm.name, metric="big_delete", seconds=took)
    loss(arm, "large node_modules deleted during other work", bad or errors or not gone,
         f"{made} files, {links} hard links, {len(wrote)} files written meanwhile; gone: {gone}; errors {len(errors)} {errors[:3]}; bad {len(bad)} {bad[:3]}; rm: {p.stderr[-200:]}")
    try:
        for w, path in (("del-x", x), ("del-y", y)):
            live = tree(path)
            arm.commit(w, path)
            dest = os.path.join(A.work, "export-" + w)
            arm.export(w, path, dest)
            got = tree(dest)
            bad = [k for k in live.keys() | got.keys() if live.get(k) != got.get(k)]
            loss(arm, f"committed state after the delete ({w[-1]})", bad, f"{len(live)} files, {len(bad)} differ {sorted(bad)[:5]}")
            run(["rm", "-rf", dest])
    finally:
        for w, path in (("del-x", x), ("del-y", y)):
            arm.remove(w, path)


def parallel_writes(arm):
    """Eight writers overwrite their own ranges of one large committed file, some with its original bytes."""
    size, step = 32 << 20, 64 << 10
    base = random.Random(1).randbytes(size)
    seed(arm, "big-seed", {"bench-area/big-shared.bin": base})
    p = arm.create("big")
    f = os.path.join(p, "bench-area/big-shared.bin")
    want = bytearray(base)
    plan = [[] for _ in range(8)]
    rnd = random.Random(A.repeat)
    for i, off in enumerate(range(0, size, step)):
        plan[i % 8].append((off, rnd.randbytes(step)))
        final = base[off:off + step] if i % 3 == 0 else rnd.randbytes(step)
        plan[i % 8].append((off, final))
        want[off:off + step] = final

    def writer(todo):
        fd = os.open(f, os.O_RDWR)
        for off, data in todo:
            os.pwrite(fd, data, off)
        os.close(fd)
    with ThreadPoolExecutor(8) as ex:
        list(ex.map(writer, plan))
    want = hashlib.sha256(want).hexdigest()
    with open(f, "rb") as h:
        live = hashlib.sha256(h.read()).hexdigest()
    arm.commit("big", p)
    dest = os.path.join(A.work, "export-big")
    arm.export("big", p, dest)
    with open(os.path.join(dest, "bench-area/big-shared.bin"), "rb") as h:
        kept = hashlib.sha256(h.read()).hexdigest()
    loss(arm, "eight writers in one 32 MB file", live != want or kept != want, f"live ok: {live == want}; committed ok: {kept == want}")
    run(["rm", "-rf", dest])
    arm.remove("big", p)


def same_range(arm):
    """Two writers race on the same ranges. Either may win a range; the bytes from before both writes may not come back."""
    size, step = 16 << 20, 128 << 10
    base = bytes(b & 0x7F for b in random.Random(2).randbytes(size))  # every original byte is below 0x80
    seed(arm, "race-seed", {"bench-area/race.bin": base})
    p = arm.create("race")
    f = os.path.join(p, "bench-area/race.bin")
    gate = threading.Barrier(2)

    def writer(fill):
        fd = os.open(f, os.O_RDWR)
        for off in range(0, size, step):
            gate.wait()
            os.pwrite(fd, bytes([fill]) * step, off)
        os.close(fd)
    with ThreadPoolExecutor(2) as ex:
        list(ex.map(writer, (0xAA, 0xBB)))
    with open(f, "rb") as h:
        live = h.read()
    arm.commit("race", p)
    dest = os.path.join(A.work, "export-race")
    arm.export("race", p, dest)
    with open(os.path.join(dest, "bench-area/race.bin"), "rb") as h:
        kept = h.read()
    old = [sum(b < 0x80 for b in d) for d in (live, kept)]
    loss(arm, "two writers on the same ranges", any(old) or len(live) != size or len(kept) != size or live != kept,
         f"old bytes back: live {old[0]}, committed {old[1]}; committed matches live: {live == kept}")
    run(["rm", "-rf", dest])
    arm.remove("race", p)


def integrity_mode(arms):
    for arm in arms:
        if not arm.commits:  # overlayfs has no history: only the delete, on the live files
            guarded(arm, "big delete", lambda: big_delete(arm))
            continue
        guarded(arm, "same file, different lines", lambda: two_branches(arm, "two-branches-different-lines", 33))
        guarded(arm, "same file, same line", lambda: two_branches(arm, "two-branches-same-line", 3))
        if not arm.mounted:  # no open files to race on, and no node_modules to delete
            continue
        guarded(arm, "folder replaced", lambda: two_branches_parent(arm))
        guarded(arm, "parallel writes", lambda: parallel_writes(arm))
        guarded(arm, "same range", lambda: same_range(arm))
        if arm.name == "layerfs":
            f = "bench-area/shared.txt"
            guarded(arm, "one branch, different lines", lambda: one_branch(arm, "one-branch-different-lines", lambda p: put(p, f, lines(3, "a")),
                    lambda p: put(p, f, lines(33, "b")), {f: "".join(LINES)}, b"changed by a", b"changed by b"))
            guarded(arm, "one branch, same line", lambda: one_branch(arm, "one-branch-same-line", lambda p: put(p, f, lines(3, "a")),
                    lambda p: put(p, f, lines(3, "b")), {f: "".join(LINES)}, b"changed by a", b"changed by b"))
            guarded(arm, "one branch, parent replaced", lambda: one_branch(arm, "one-branch-parent-replaced",
                    lambda p: put(p, "bench-area/dir/work.txt", "written by a\n"), replace_parent,
                    {"bench-area/dir/keep.txt": "keep\n"}, b"written by a", b"now a file, by b"))
        guarded(arm, "big delete", lambda: big_delete(arm))  # last: a stuck mount can end the job here


def main():
    threading.Thread(target=watch_machine, daemon=True).start()
    arms = [ARMS[n]() for n in A.arms.split(",")]
    for arm in arms:
        arm.setup()
    (size_mode if A.mode == "size" else integrity_mode)(arms)
    rec("done", "all")


main()
