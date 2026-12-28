"""Workspace benchmark: git worktree vs LayerFS. Standard library only.

Every measurement is one JSON line in raw.jsonl. Round 0 is a warm-up: recorded, not summarised.
Timers cover only the commands; edits, checks and disk reads happen outside them.
"""
import argparse, hashlib, json, os, shutil, statistics, subprocess, time
from concurrent.futures import ThreadPoolExecutor

P = argparse.ArgumentParser()
P.add_argument("--sides", required=True)
P.add_argument("--rounds", type=int, default=10)
P.add_argument("--source", required=True)
P.add_argument("--work", required=True)
P.add_argument("--out", required=True)
P.add_argument("--layerfs", default="")
A = P.parse_args()
N = 8
RAW = open(os.path.join(A.out, "raw.jsonl"), "w")
FAILED_CHECKS = []


def rec(**kw):
    RAW.write(json.dumps(kw) + "\n")
    RAW.flush()


class Failed(Exception):
    pass


def run(cmd, cwd=None, env=None, ok=(0,), stdin=None):
    """Runs one command. Returns (seconds, exit code, stdout, stderr)."""
    t = time.perf_counter()
    p = subprocess.run(cmd, cwd=cwd, env=env, capture_output=True, text=True, timeout=300,
                       **({"input": stdin} if stdin is not None else {"stdin": subprocess.DEVNULL}))
    s = time.perf_counter() - t
    if ok is not None and p.returncode not in ok:
        raise Failed(f"{' '.join(cmd)} -> {p.returncode}: {(p.stderr or p.stdout).strip()[:600]}")
    return s, p.returncode, p.stdout, p.stderr


def retried(side, what, fn, tries=8):
    """Runs one side's step, retrying when parallel work trips it. Every retry is recorded, never hidden."""
    for i in range(tries):
        try:
            return fn()
        except Failed as e:
            rec(kind="retry", side=side.name, what=what, attempt=i + 1, error=str(e)[:400])
            if i == tries - 1:
                raise
            time.sleep(0.02 * (i + 1))


def disk(path):
    """Bytes allocated under path, not crossing into mounted workspaces."""
    os.sync()
    p = subprocess.run(["du", "-sx", "-B1", path], capture_output=True, text=True)
    return int(p.stdout.split()[0])


def read_all(path):
    """Reads every file once, as a first build or search would."""
    t, files, size = time.perf_counter(), 0, 0
    for r, ds, fs in os.walk(path):
        ds[:] = [d for d in ds if d != ".git"]
        for f in fs:
            p = os.path.join(r, f)
            if f == ".git" or os.path.islink(p):
                continue
            with open(p, "rb") as h:
                size += len(h.read())
            files += 1
    return time.perf_counter() - t, files, size


def digest(path):
    """One hash over names, types, exec bits and contents, to prove a workspace is a true copy."""
    rows = []
    for r, ds, fs in os.walk(path):
        ds[:] = sorted(d for d in ds if d != ".git")
        for f in fs + [d for d in ds if os.path.islink(os.path.join(r, d))]:
            p = os.path.join(r, f)
            if f == ".git":
                continue
            rel = os.path.relpath(p, path)
            if os.path.islink(p):
                rows.append(f"{rel} link {os.readlink(p)}")
            else:
                with open(p, "rb") as h:
                    rows.append(f"{rel} {bool(os.stat(p).st_mode & 0o100)} {hashlib.sha256(h.read()).hexdigest()}")
    return hashlib.sha256("\n".join(sorted(rows)).encode()).hexdigest(), len(rows)


class Git:
    name = "git"

    def setup(self):
        self.root = os.path.join(A.work, "git")
        self.repo = os.path.join(self.root, "base.git")
        os.makedirs(os.path.join(self.root, "wt"))
        s, *_ = run(["git", "clone", "-q", "--bare", "--depth", "1", "file://" + A.source, self.repo])
        run(["git", "-C", self.repo, "update-ref", "refs/heads/main", "HEAD"])
        run(["git", "-C", self.repo, "symbolic-ref", "HEAD", "refs/heads/main"])
        for k, v in (("user.name", "bench"), ("user.email", "bench@example.invalid"), ("gc.auto", "0")):
            run(["git", "-C", self.repo, "config", k, v])
        return s

    def create(self, name):
        p = os.path.join(self.root, "wt", name)
        s, *_ = run(["git", "-C", self.repo, "worktree", "add", "-q", "-b", name, p, "main"])
        return s, p

    def remove(self, name, path):
        t = time.perf_counter()
        if os.path.exists(path):
            retried(self, "remove", lambda: run(["git", "-C", self.repo, "worktree", "remove", "--force", path]))
        retried(self, "remove", lambda: run(["git", "-C", self.repo, "branch", "-q", "-D", name]))
        return time.perf_counter() - t

    def commit(self, name, path, msg):
        a, *_ = run(["git", "add", "-A"], cwd=path)
        b, *_ = run(["git", "commit", "-q", "-m", msg], cwd=path)
        return a + b

    def publish(self, name, path):
        """Moves main to this branch; refused when main has moved on."""
        s, code, out, err = run(["git", "push", "-q", ".", "HEAD:refs/heads/main"], cwd=path, ok=None)
        return s, code == 0, (err or out).strip()[:400]

    def take_main(self, name, path):
        """Merges main into the branch. False means a conflict that a person or agent must resolve."""
        s, code, out, err = run(["git", "merge", "-q", "--no-edit", "main"], cwd=path, ok=None)
        if code:
            run(["git", "merge", "--abort"], cwd=path, ok=None)
        return s, code == 0, (out + err).strip()[:400]

    def read_main(self, rel):
        return run(["git", "-C", self.repo, "show", "main:" + rel])[2]


class LayerFS:
    name = "layerfs"

    def call(self, *args, ok=(0,)):
        return run([A.layerfs, *args, "--json"], env=self.env, ok=ok)

    def setup(self):
        self.root = os.path.join(A.work, "layerfs")
        os.makedirs(self.root, mode=0o700)
        self.env = {"PATH": os.environ["PATH"], "HOME": self.root, "LAYERFS_ROOT": self.root,
                    "LAYERFS_CALLER": "user_bench"}
        tree = os.path.join(A.work, "import")
        shutil.copytree(A.source, tree, symlinks=True, ignore=shutil.ignore_patterns(".git"))
        self.call("home", "init")
        self.call("store", "create", "bench")
        s, *_ = self.call("project", "init", "bench/repo", tree)
        shutil.rmtree(tree)
        rec(kind="note", side=self.name, what="home get --detail", text=self.call("home", "get", "--detail")[2].strip())
        return s

    def create(self, name):
        a, *_ = self.call("branch", "fork", "bench/repo", name, "main")
        b, _, out, _ = self.call("workspace", "mount", "bench/repo", name, "--host")
        return a + b, json.loads(out)["path"]

    def remove(self, name, path):
        t = time.perf_counter()
        retried(self, "remove", lambda: self.call("workspace", "unmount", "host:" + name, "--discard"))
        retried(self, "remove", lambda: self.call("branch", "remove", "bench/repo", name))
        return time.perf_counter() - t

    def commit(self, name, path, msg):
        return self.call("workspace", "commit", "host:" + name, "-m", msg)[0]

    def publish(self, name, path):
        s, code, out, err = self.call("branch", "publish", "bench/repo", name, ok=None)
        return s, code == 0, (err or out).strip()[:400]

    def take_main(self, name, path):
        s, code, out, err = self.call("branch", "merge", "bench/repo", name, "main", "-m", "take main", ok=None)
        return s, code == 0, (err or out).strip()[:400]

    def read_main(self, rel):
        return json.loads(self.call("file", "read", "bench/repo", "main", "/" + rel)[2])["text"]


def check(side, rnd, what, good, detail=""):
    rec(kind="check", side=side.name, round=rnd, what=what, ok=bool(good), detail=str(detail)[:400])
    if not good:
        FAILED_CHECKS.append(f"{side.name} round {rnd}: {what} {detail}")


def write(path, rel, text):
    p = os.path.join(path, rel)
    os.makedirs(os.path.dirname(p), exist_ok=True)
    with open(p, "w") as h:
        h.write(text)


def land(side, name, path):
    """Publishes, taking main in and retrying while another worker got there first."""
    t, tries = time.perf_counter(), 0
    while tries < 60:
        tries += 1
        _, ok, why = side.publish(name, path)
        if ok:
            return time.perf_counter() - t, tries, ""
        _, merged, why2 = side.take_main(name, path)
        if not merged and tries > 50:
            return time.perf_counter() - t, tries, why2 or why
    return time.perf_counter() - t, tries, why


def one_round(side, rnd):
    def m(metric, seconds=None, **kw):
        rec(kind="time", side=side.name, round=rnd, metric=metric, seconds=seconds, **kw)

    pre = f"r{rnd}"
    # 1. One workspace: create, read everything once, commit, publish, remove.
    before = disk(side.root)
    s, path = side.create(pre + "-one")
    m("create_one", s, disk_bytes=disk(side.root) - before)
    if rnd == 0:
        got, want = digest(path), digest(A.source)
        check(side, rnd, "workspace is a true copy of the source", got == want, f"{got} {want}")
    s, files, size = read_all(path)
    m("first_read_all", s, files=files, bytes=size)
    for i in range(5):
        write(path, f"bench-area/one/{i}.txt", f"round {rnd} file {i}\n" * 20)
    with open(os.path.join(path, "README.md"), "a") as h:
        h.write(f"\nbench round {rnd}\n")
    before = disk(side.root)
    m("commit_one", side.commit(pre + "-one", path, f"round {rnd}"), disk_bytes=disk(side.root) - before)
    s, ok, why = side.publish(pre + "-one", path)
    m("publish_one", s, ok=ok)
    check(side, rnd, "published change is on main", ok and f"bench round {rnd}" in side.read_main("README.md"), why)
    m("remove_one", side.remove(pre + "-one", path))

    # 2. Eight at once: create together, commit together, land together on one main.
    names = [f"{pre}-p{i}" for i in range(N)]
    paths = {}
    with ThreadPoolExecutor(N) as ex:
        def make(n):
            s, paths[n] = side.create(n)
            return s
        before, t = disk(side.root), time.perf_counter()
        each = list(ex.map(make, names))
        m("create_8_wall", time.perf_counter() - t, each=each)
        m("create_8_disk", None, disk_bytes=disk(side.root) - before)
        for n in names:
            write(paths[n], f"bench-area/parallel/{n}.txt", n + "\n")
        t = time.perf_counter()
        each = list(ex.map(lambda n: side.commit(n, paths[n], n), names))
        m("commit_8_wall", time.perf_counter() - t, each=each)
        t = time.perf_counter()
        landed = list(ex.map(lambda n: land(side, n, paths[n]), names))
        m("land_8_wall", time.perf_counter() - t, each=[x[0] for x in landed], tries=[x[1] for x in landed],
          errors=[x[2] for x in landed if x[2]])
        lost = []
        for n in names:
            try:
                if side.read_main(f"bench-area/parallel/{n}.txt").strip() != n:
                    lost.append(n)
            except Failed as e:
                lost.append(f"{n}: {e}")
        check(side, rnd, "all 8 parallel changes are on main", not lost, lost)
        t = time.perf_counter()
        list(ex.map(lambda n: side.remove(n, paths[n]), names))
        m("remove_8_wall", time.perf_counter() - t)

    # 3. Two workspaces change the same file: first different lines, then the same line.
    for case in ("different_lines", "same_line"):
        rel = f"bench-area/same/{pre}-{case}.txt"
        lines = [f"line {i}\n" for i in range(40)]
        seed, a, b = (f"{pre}-{case}-{x}" for x in ("seed", "a", "b"))
        _, p = side.create(seed)
        write(p, rel, "".join(lines))
        side.commit(seed, p, "seed")
        ok = side.publish(seed, p)[1]
        side.remove(seed, p)
        (_, pa), (_, pb) = side.create(a), side.create(b)
        la, lb = list(lines), list(lines)
        la[3] = "changed by a\n"
        lb[3 if case == "same_line" else 33] = "changed by b\n"
        write(pa, rel, "".join(la))
        write(pb, rel, "".join(lb))
        side.commit(a, pa, "a")
        side.commit(b, pb, "b")
        _, a_ok, _ = side.publish(a, pa)
        s1, b_ok, b_why = side.publish(b, pb)
        s2, merged, merge_why = side.take_main(b, pb)
        final_ok = side.publish(b, pb)[1] if merged else False
        text = side.read_main(rel)
        rec(kind="same_file", side=side.name, round=rnd, case=case, seed_ok=ok, first_publish_ok=a_ok,
            second_publish_accepted=b_ok, second_publish_message=b_why, merge_ok=merged, merge_message=merge_why,
            final_publish_ok=final_ok, a_on_main="changed by a" in text, b_on_main="changed by b" in text,
            refuse_seconds=s1, merge_seconds=s2)
        check(side, rnd, f"{case}: the first change is never lost", a_ok and "changed by a" in text)
        side.remove(a, pa)
        side.remove(b, pb)


def pct(v, q):
    v = sorted(v)
    return v[min(len(v) - 1, round(q * (len(v) - 1)))]


def summary(sides):
    rows = [json.loads(x) for x in open(os.path.join(A.out, "raw.jsonl"))]
    out = ["# Workspace benchmark", "", f"{A.rounds} measured rounds, order alternated, warm-up round left out.", "",
           "| Measure | " + " | ".join(f"{s} median (min to p90)" for s in sides) + " |",
           "|---|" + "---|" * len(sides)]
    keep = [r for r in rows if r["kind"] == "time" and r["round"] > 0]
    for metric in dict.fromkeys(r["metric"] for r in keep):
        cells = []
        for s in sides:
            v = [r["seconds"] * 1000 for r in keep if r["side"] == s and r["metric"] == metric and r["seconds"] is not None]
            d = [r["disk_bytes"] / 1048576 for r in keep if r["side"] == s and r["metric"] == metric and "disk_bytes" in r]
            c = f"{statistics.median(v):.0f} ms ({min(v):.0f} to {pct(v, .9):.0f})" if v else ""
            if d:
                c += f"{', ' if c else ''}{statistics.median(d):.2f} MB disk"
            cells.append(c or "no data")
        out.append(f"| {metric} | " + " | ".join(cells) + " |")
    out += ["", "## Same file changed in two workspaces", "",
            "| Side | Case | Second publish refused | Then merged cleanly | Both changes on main | First change lost |", "|---|---|---|---|---|---|"]
    for s in sides:
        for case in ("different_lines", "same_line"):
            r = [x for x in rows if x["kind"] == "same_file" and x["side"] == s and x["case"] == case and x["round"] > 0]
            n = len(r)
            out.append(f"| {s} | {case} | {sum(not x['second_publish_accepted'] for x in r)}/{n} | {sum(x['merge_ok'] for x in r)}/{n} | "
                       f"{sum(x['a_on_main'] and x['b_on_main'] for x in r)}/{n} | {sum(not x['a_on_main'] for x in r)}/{n} |")
    out += ["", "## Retries caused by parallel work", ""]
    for s in sides:
        r = [x for x in rows if x["kind"] == "retry" and x["side"] == s]
        out.append(f"- {s}: {len(r)}" + (f", for example: {r[0]['error'][:200]}" if r else ""))
    out += ["", "## Checks", "", f"{sum(r['kind'] == 'check' and r['ok'] for r in rows)} passed, {len(FAILED_CHECKS)} failed."]
    out += [f"- {x}" for x in FAILED_CHECKS[:20]]
    return "\n".join(out) + "\n"


def main():
    names = A.sides.split(",")
    sides = [{"git": Git, "layerfs": LayerFS}[n]() for n in names]
    failures = dict.fromkeys(names, 0)
    try:
        for s in sides:
            rec(kind="setup", side=s.name, seconds=s.setup(), disk_bytes=disk(s.root))
        for rnd in range(A.rounds + 1):
            for s in (sides if rnd % 2 else sides[::-1]):
                if failures[s.name] >= 3:
                    continue
                try:
                    one_round(s, rnd)
                except Failed as e:  # the round is reported as failed; later rounds still run
                    failures[s.name] += 1
                    FAILED_CHECKS.append(f"{s.name} round {rnd} stopped: {e}")
                    rec(kind="stopped", side=s.name, round=rnd, error=str(e))
            print(f"round {rnd} done", flush=True)
    except Failed as e:
        FAILED_CHECKS.append(f"stopped: {e}")
        rec(kind="stopped", error=str(e))
    text = summary(names)
    with open(os.path.join(A.out, "summary.md"), "w") as h:
        h.write(text)
    print(text)
    raise SystemExit(1 if FAILED_CHECKS else 0)


main()
