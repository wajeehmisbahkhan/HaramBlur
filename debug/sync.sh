#!/usr/bin/env bash
# Runs in the Chromebook's Linux terminal. Keeps the unpacked debug extension in the shared
# Downloads folder up to date with the debug server; the extension reloads itself after each sync.
# Stop it with Ctrl+C.
set -u

SERVER="__SERVER__"
# where ChromeOS mounts shared folders differs between Linux setups (Crostini vs. containerless)
find_downloads() {
    for dir in "${HB_DOWNLOADS:-}" /mnt/chromeos/MyFiles/Downloads /mnt/shared/MyFiles/Downloads \
        /mnt/chromeos/MyFiles /mnt/shared/MyFiles; do
        if [ -n "$dir" ] && [ -d "$dir" ] && [ -w "$dir" ]; then
            echo "$dir"
            return
        fi
    done
    find /mnt /media "$HOME" -maxdepth 5 -type d -name Downloads -path "*MyFiles*" 2>/dev/null | head -1
}
DOWNLOADS="$(find_downloads)"

if [ -z "$DOWNLOADS" ]; then
    echo "Can't find the shared Downloads folder from Linux; sending details to the debug server."
    {
        echo "user: $(id)"
        echo "--- mounts"
        mount | grep -iE "chromeos|shared|myfiles|9p|virtiofs|fuse" || true
        echo "--- ls /mnt (depth 3)"
        find /mnt -maxdepth 3 2>&1 | head -80
        echo "--- dirs named Downloads"
        find / -xdev -maxdepth 6 -type d -name Downloads 2>/dev/null | head -20
    } | curl -fsS --max-time 10 -X POST --data-binary @- "$SERVER/diag" >/dev/null 2>&1
    echo "Sent. If it isn't shared yet: in the Files app, right-click Downloads and choose 'Share with Linux'."
    exit 1
fi
DEST="$DOWNLOADS/hb-debug"
echo "Using $DOWNLOADS"
for tool in curl tar; do
    if ! command -v "$tool" >/dev/null; then
        echo "$tool is missing; install it with: sudo apt-get install -y $tool"
        exit 1
    fi
done

current=""
[ -f "$DEST/src/debug-build.txt" ] && current="$(cat "$DEST/src/debug-build.txt")"
echo "Syncing from $SERVER into $DEST (Ctrl+C to stop)"
[ -n "$current" ] && echo "Have build $current"

while true; do
    remote="$(curl -fsS --max-time 5 "$SERVER/build-id" 2>/dev/null)"
    if [ -z "$remote" ]; then
        echo "$(date +%T) server not reachable, retrying..."
        sleep 5
        continue
    fi
    if [ "$remote" != "$current" ]; then
        echo "$(date +%T) downloading $remote"
        tmp="$DEST.new"
        rm -rf "$tmp" && mkdir -p "$tmp"
        if curl -fsS --max-time 300 "$SERVER/build.tar.gz" | tar -xzf - -C "$tmp" &&
            [ "$(cat "$tmp/src/debug-build.txt" 2>/dev/null)" = "$remote" ]; then
            # swap the whole folder so the extension never loads half-copied files
            rm -rf "$DEST.old"
            [ -d "$DEST" ] && mv "$DEST" "$DEST.old"
            mv "$tmp" "$DEST"
            rm -rf "$DEST.old"
            current="$remote"
            curl -fsS --max-time 5 -X POST "$SERVER/synced?build=$remote" >/dev/null 2>&1
            echo "$(date +%T) synced $remote"
        else
            echo "$(date +%T) download failed or changed mid-way, retrying"
            rm -rf "$tmp"
            sleep 2
        fi
    fi
    sleep 2
done
