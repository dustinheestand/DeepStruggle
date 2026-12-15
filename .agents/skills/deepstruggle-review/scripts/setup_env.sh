#!/usr/bin/env bash
# Build a DeepStruggle checkout able to re-run a game exactly. Safe to re-run.
#   setup_env.sh <dir> [commit | engine-fingerprint]
# Everything lives inside <dir>; nothing is installed system-wide.
set -euo pipefail
DIR="${1:?usage: setup_env.sh <dir> [commit|engine-fingerprint]}"
WANT="${2:-}"
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

[ -d "$DIR/.git" ] || git clone https://github.com/mihaild/DeepStruggle.git "$DIR"
cd "$DIR"
# New games are played on new builds, and the leaderboard (which names the strongest model) moves with them.
git fetch --quiet origin || echo "setup_env: couldn't fetch from GitHub; using the commits already here" >&2
# Keep the skill's own folders out of git (once each). reviews/ holds the reports and downloaded weights.
for d in .bootstrap/ .python/ reviews/; do grep -qxF "$d" .git/info/exclude || echo "$d" >> .git/info/exclude; done

# Python: uv-managed, inside the project, so the machine's own Python doesn't matter.
export UV_PYTHON_INSTALL_DIR="$PWD/.python" UV_PYTHON_PREFERENCE=only-managed
[ -x .bootstrap/bin/uv ] || { python3 -m venv .bootstrap; .bootstrap/bin/pip -q install uv; }
[ -x .venv/bin/python ] || .bootstrap/bin/uv venv --python "$(cat .python-version | sed 's/^ts-//')" .venv
.bootstrap/bin/uv pip install -q --python .venv/bin/python cmake 'nanobind>=2.15.0' 'numpy>=2.5.0' \
    'torch>=2.13.0' 'onnx>=1.23.0' 'onnxruntime>=1.30.0'

# Check out the engine the game was played on: a different engine can replay a different game.
if [ -n "$WANT" ]; then
    COMMIT="$WANT"
    if [ "${#WANT}" -eq 64 ]; then
        COMMIT="$(.venv/bin/python "$HERE/find_commit.py" "$WANT")"
    fi
    if [ "$(git rev-parse HEAD)" != "$(git rev-parse "$COMMIT")" ]; then
        if [ -n "$(git status --porcelain)" ]; then
            echo "setup_env: $DIR has local changes; not switching commits." >&2; exit 2
        fi
        # Git overwrites ignored files without asking when a commit tracks the same path.
        if [ -n "$(git ls-tree -r --name-only "$COMMIT" -- reviews | head -1)" ]; then
            echo "setup_env: commit $COMMIT tracks files under reviews/, which would overwrite saved reports; not switching." >&2
            echo "setup_env: move $DIR/reviews somewhere safe first." >&2; exit 2
        fi
        git checkout --quiet --detach "$COMMIT"
    fi
fi

# Build. On macOS there is no libgomp.so.1 and clang's LTO needs LLVM tools Apple doesn't ship.
ARGS=(-DPython_EXECUTABLE="$PWD/.venv/bin/python3")
if [ "$(uname)" = "Darwin" ]; then
    SHIM="$PWD/build/mac_shim"; mkdir -p "$SHIM"
    cat > "$SHIM/gomp_shim.c" <<'C'
/* The three OpenMP symbols ts_engine calls, on one thread. Loops are independent chunks, so results
 * are the same; only batch search speed is affected, and reviewing games doesn't depend on it. */
void GOMP_parallel(void (*fn)(void*), void* data, unsigned num_threads, unsigned flags) {
    (void)num_threads; (void)flags; fn(data);
}
int omp_get_thread_num(void) { return 0; }
int omp_get_num_threads(void) { return 1; }
C
    clang -O2 -dynamiclib -install_name "$SHIM/libgomp.dylib" -o "$SHIM/libgomp.dylib" "$SHIM/gomp_shim.c"
    ARGS+=(-DTS_LTO=OFF -DTS_LIBGOMP="$SHIM/libgomp.dylib")
fi
PATH="$PWD/.venv/bin:$PATH" cmake -B build/release -S . "${ARGS[@]}" > build_configure.log 2>&1 \
    || { tail -20 build_configure.log >&2; exit 1; }
PATH="$PWD/.venv/bin:$PATH" cmake --build build/release -j8 > build.log 2>&1 \
    || { grep -E 'error|Error' build.log | tail -20 >&2; exit 1; }
rm -f build_configure.log build.log
PYTHONPATH=.:build/release .venv/bin/python -c "
import pathlib
from tools.lib.engine_fingerprint import write_stamp
print('engine', write_stamp(pathlib.Path('build/release')))
import ts_engine; print('import ok')"
echo "commit $(git rev-parse HEAD)"
