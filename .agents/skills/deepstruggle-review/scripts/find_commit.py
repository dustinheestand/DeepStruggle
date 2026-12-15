#!/usr/bin/env python3
"""Print the newest commit whose engine sources hash to a given engine fingerprint.
An Export Replay names the fingerprint but not the commit. Run from inside the repo."""
import io, pathlib, subprocess, sys, tarfile, tempfile
sys.path.insert(0, ".")
from tools.lib.engine_fingerprint import fingerprint

want = sys.argv[1]
if fingerprint() == want:   # already there: no reason to move the checkout to an older commit
    print(subprocess.check_output(["git", "rev-parse", "HEAD"], text=True).strip()); sys.exit(0)
PATHS = ["CMakeLists.txt", "engine", "bindings"]
# --all: a game from a newer build than the checkout is on a fetched branch, not in HEAD's history.
commits = subprocess.check_output(["git", "log", "--all", "--format=%H", "--", *PATHS], text=True).split()
if subprocess.run(["git", "rev-parse", "--is-shallow-repository"], capture_output=True, text=True).stdout.strip() == "true":
    print("find_commit: shallow clone, history is incomplete", file=sys.stderr)
for c in commits[:400]:
    got = subprocess.run(["git", "archive", c, *PATHS], capture_output=True)
    if got.returncode:   # an old commit from before one of these paths existed
        continue
    blob = got.stdout
    with tempfile.TemporaryDirectory() as d:
        tarfile.open(fileobj=io.BytesIO(blob)).extractall(d, filter="data")
        if fingerprint(pathlib.Path(d)) == want:
            print(c); sys.exit(0)
print(f"find_commit: no commit in the last {min(len(commits), 400)} engine changes matches {want}", file=sys.stderr)
sys.exit(1)
