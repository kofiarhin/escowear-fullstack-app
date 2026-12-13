#!/usr/bin/env bash
# Post-deploy Docker prune (IDE-284). The Deploy workflow asks Beast for it ("prune")
# only after a successful automatic deploy; escowear-deploy-run starts it from the
# private checkout. It runs, in this order:
#   docker container prune -f   removes every STOPPED container on the host
#   docker image prune -af      removes every image no container uses
# Both are host-wide (all projects on Beast) by owner approval. Running containers
# and Docker volumes are never touched: no --volumes, no volume, system or builder prune.
#
# Rollback protection: deploy.sh --rollback needs the image named in
# .deploy-state/previous-image, which no running container uses. Before the image prune,
# a never-started container (escowear-rollback-pin: no ports, no volumes, no network
# use) is created from it, so image prune keeps it. The next prune's container prune
# removes that pin and a new one is created for the then-current rollback image.
#
# Fails closed: it prunes nothing unless the live escowear service is running and healthy,
# never runs alongside deploy.sh (same lock), and fails if afterwards the live container
# or the pinned rollback image is not exactly as before.
set -Eeuo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
cd "$ROOT"
source "$ROOT/scripts/deploy.conf"

PIN_NAME=escowear-rollback-pin
PIN_LABEL=escowear.rollback-pin

log() { printf '[deploy] prune: %s\n' "$*"; }
fail() { printf '[deploy] prune: ERROR: %s\n' "$*" >&2; exit 1; }
# Docker prints "Total reclaimed space: ..." for each prune; pass only that line on.
report() {
  local what="$1" line
  while IFS= read -r line; do
    if [[ "$line" == "Total reclaimed space:"* ]]; then log "$what: $line"; fi
  done <<< "$2"
}

[[ $# -eq 0 ]] || fail "Usage: deploy-prune.sh (no arguments)"
command -v flock >/dev/null || fail "Missing flock"
read -r -a dk <<< "$DEPLOY_DOCKER"
[[ ${#dk[@]} -gt 0 ]] || fail "Docker command missing"
[[ "$DEPLOY_PROJECT" =~ ^[a-z0-9][a-z0-9_-]*$ ]] || fail "Invalid project"
[[ "$DEPLOY_SERVICE" =~ ^[a-zA-Z0-9][a-zA-Z0-9_-]*$ ]] || fail "Invalid service"
[[ "$DEPLOY_IMAGE" =~ ^[a-z0-9][a-z0-9._/-]*$ ]] || fail "Invalid image"
[[ -f "$DEPLOY_COMPOSE" && "$DEPLOY_COMPOSE" != /* && ! -L "$DEPLOY_COMPOSE" ]] || fail "Invalid Compose file"

state="$ROOT/.deploy-state"
[[ -d "$state" && ! -L "$state" ]] || fail "No release state in $state; nothing pruned"
# deploy.sh's own lock: a prune never overlaps a deploy or rollback.
exec 9>"$state/deploy.lock"
flock -n 9 || fail "A deployment is running; nothing pruned"

compose=("${dk[@]}" compose -p "$DEPLOY_PROJECT" -f "$DEPLOY_COMPOSE")
live="$("${compose[@]}" ps -aq "$DEPLOY_SERVICE" | head -n 1)" || fail "Cannot read the live container; nothing pruned"
[[ -n "$live" ]] || fail "No $DEPLOY_PROJECT/$DEPLOY_SERVICE container; nothing pruned"
# Prints: project service state health image-id (health "none" without a healthcheck).
live_state() {
  "${dk[@]}" inspect -f '{{index .Config.Labels "com.docker.compose.project"}} {{index .Config.Labels "com.docker.compose.service"}} {{.State.Status}} {{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}} {{.Image}}' "$live"
}
info="$(live_state)" || fail "Cannot inspect the live container; nothing pruned"
read -r project service status health live_image <<< "$info"
[[ "$project" == "$DEPLOY_PROJECT" && "$service" == "$DEPLOY_SERVICE" ]] || fail "Live container is not $DEPLOY_PROJECT/$DEPLOY_SERVICE; nothing pruned"
[[ "$status" == running ]] || fail "Live service is $status, not running; nothing pruned"
[[ "$health" == healthy || "$health" == none ]] || fail "Live service health is $health; nothing pruned"
[[ "$live_image" == sha256:* ]] || fail "Unexpected live image ID; nothing pruned"

rollback=""
rollback_id=""
if [[ -e "$state/previous-image" ]]; then
  [[ -f "$state/previous-image" && ! -L "$state/previous-image" ]] || fail "Unsafe previous-image file; nothing pruned"
  saved="$(<"$state/previous-image")"
  [[ "$saved" =~ ^"$DEPLOY_IMAGE":rollback-[0-9]{14}-[0-9a-f]{12}$ ]] || fail "Invalid saved rollback image; nothing pruned"
  if rollback_id="$("${dk[@]}" image inspect -f '{{.Id}}' "$saved" 2>/dev/null)"; then
    [[ "$rollback_id" == sha256:* ]] || fail "Unexpected rollback image ID; nothing pruned"
    rollback="$saved"
  else
    rollback_id=""
    log "Saved rollback image $saved no longer exists; nothing to pin"
  fi
else
  log "No saved rollback image; nothing to pin"
fi

log "Live $DEPLOY_PROJECT/$DEPLOY_SERVICE is $status ($health); pruning stopped containers"
out="$("${dk[@]}" container prune -f)" || fail "docker container prune failed; images not pruned"
report containers "$out"

if [[ -n "$rollback" ]]; then
  # Normally the container prune above already removed the previous pin.
  if pin_label="$("${dk[@]}" container inspect -f "{{index .Config.Labels \"$PIN_LABEL\"}}" "$PIN_NAME" 2>/dev/null)"; then
    [[ "$pin_label" == true ]] || fail "A container named $PIN_NAME exists without the $PIN_LABEL label; images not pruned"
    "${dk[@]}" rm "$PIN_NAME" >/dev/null || fail "Could not remove the old $PIN_NAME; images not pruned"
  fi
  # Created, never started: it only keeps the rollback image referenced.
  "${dk[@]}" create --name "$PIN_NAME" --label "$PIN_LABEL=true" "$rollback" >/dev/null \
    || fail "Could not pin rollback image $rollback; images not pruned"
  [[ "$("${dk[@]}" inspect -f '{{.Image}}' "$PIN_NAME")" == "$rollback_id" ]] \
    || fail "Pin does not hold rollback image $rollback; images not pruned"
  log "Pinned rollback image $rollback"
fi

log "Pruning images no container uses"
out="$("${dk[@]}" image prune -af)" || fail "docker image prune failed"
report images "$out"

info="$(live_state)" || fail "Cannot inspect the live container after pruning; check Beast now"
read -r _ _ status _ image_after <<< "$info"
[[ "$status" == running && "$image_after" == "$live_image" ]] \
  || fail "Live container changed during prune (state $status); check Beast now"
if [[ -n "$rollback" ]]; then
  [[ "$("${dk[@]}" image inspect -f '{{.Id}}' "$rollback" 2>/dev/null)" == "$rollback_id" ]] \
    || fail "Rollback image $rollback is missing after prune; deploy.sh --rollback will not work"
fi
log "Done: live service still running${rollback:+, rollback image $rollback kept}"
