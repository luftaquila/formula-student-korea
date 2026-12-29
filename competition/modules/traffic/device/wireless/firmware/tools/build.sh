#!/bin/sh
set -eu

HERE=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
VENDOR="$HERE/vendor"

checkout_dependency() {
    name=$1 ref=$2 revision=$3 repository=$4
    destination="$VENDOR/$name"
    if [ ! -e "$destination" ]; then
        set -- --depth 1 --branch "$ref"
        if [ "$name" = CMSIS_5 ]; then set -- "$@" --filter=blob:none --sparse; fi
        git clone "$@" "https://github.com/$repository.git" "$destination"
        if [ "$name" = CMSIS_5 ]; then
            git -C "$destination" sparse-checkout set CMSIS/Core/Include
        fi
    fi

    if [ ! -d "$destination/.git" ] ||
       [ "$(git -C "$destination" rev-parse --verify HEAD)" != "$revision" ] ||
       [ "$(git -C "$destination" rev-parse --verify "refs/tags/$ref^{commit}")" != "$revision" ]; then
        echo "Expected $name $ref ($revision) in $destination. Existing files were preserved." >&2
        exit 1
    fi
    changes=$(git --no-optional-locks -C "$destination" status --porcelain --untracked-files=normal)
    if [ -n "$changes" ]; then
        echo "Local changes in $destination. Check the working tree before rebuilding." >&2
        exit 1
    fi
}

while read -r name ref revision repository; do
    checkout_dependency "$name" "$ref" "$revision" "$repository" </dev/null
done < "$HERE/tools/dependencies.lock"

cmake -G Ninja -S "$HERE" -B "$HERE/build" -DCMAKE_BUILD_TYPE=RelWithDebInfo
cmake --build "$HERE/build" --parallel
for ext in elf uf2 bin; do test -s "$HERE/build/traffic_device.$ext"; done
