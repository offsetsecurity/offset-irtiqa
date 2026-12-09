#!/bin/sh
# Can the application still leave an update request once the updater is running?
#
#   sh deploy/docker/check-update-folder.sh <docker|podman> <application image> <updater image>
#
# The two containers share one volume, under different paths, and it is empty
# until somebody presses Update now. Podman 5 gives an empty volume the owner of
# the folder it is mounted over, also when a second container mounts it; where the image
# has no such folder, it gives it to the container's user. The updater's is root.
# So the order here is compose's: the application first, then the updater.
set -eu
engine=$1 app=$2 updater=$3
name=offset-update-folder-$$
export MSYS_NO_PATHCONV=1 # Git Bash on Windows would rewrite the paths below

clean() {
  "$engine" rm -f "$name-app" "$name-updater" >/dev/null 2>&1 || true
  "$engine" volume rm "$name" >/dev/null 2>&1 || true
}
trap clean EXIT
trap 'exit 130' INT TERM

"$engine" volume create "$name" >/dev/null
"$engine" create --name "$name-app" --network none -v "$name:/app/updates/request" --entrypoint sleep "$app" 120 >/dev/null
"$engine" create --name "$name-updater" --network none -v "$name:/updates/request:ro" --entrypoint sleep "$updater" 120 >/dev/null
"$engine" start "$name-app" >/dev/null
"$engine" start "$name-updater" >/dev/null

"$engine" exec "$name-app" ls -ldn /app/updates/request
if ! "$engine" exec "$name-app" sh -c 'echo "{}" > /app/updates/request/check.json'; then
  echo "FAIL ($engine): the application cannot write an update request"
  exit 1
fi
"$engine" exec "$name-updater" cat /updates/request/check.json >/dev/null
echo "ok ($engine): the application writes an update request and the updater reads it"
