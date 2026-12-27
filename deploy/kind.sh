#!/bin/bash
# A local Kubernetes cluster running the same chart as the cloud.
#   deploy/kind.sh up | deploy | down
set -euo pipefail
cd "$(dirname "$0")/.."
# Keep this cluster out of your own ~/.kube/config.
mkdir -p .kube
export KUBECONFIG="$PWD/.kube/config"
NS=quakewave
K="kubectl --context kind-quakewave -n $NS"
IMAGES="ingest windower associator gateway scorer tools"

build() {
  for s in ingest windower associator; do
    docker build -q -f services/Dockerfile --target service --build-arg SERVICE=$s -t quakewave/$s:dev . &
  done
  docker build -q -f services/Dockerfile --target gateway --build-arg SERVICE=gateway -t quakewave/gateway:dev . &
  docker build -q -f services/Dockerfile --target service --build-arg SERVICE=qwtool -t quakewave/tools:dev . &
  docker build -q -t quakewave/scorer:dev services/scorer &
  wait
  docker image inspect $(printf 'quakewave/%s:dev ' $IMAGES) >/dev/null
}

secret() {
  set -a; . ./.env; set +a
  local hash
  hash=$(printf '%s' "$QW_ADMIN_PASSWORD" | htpasswd -niB admin | cut -d: -f2)
  $K create secret generic quakewave-secrets --dry-run=client -o yaml \
    --from-literal=database-url="postgres://quakewave:$QW_DB_PASSWORD@postgres:5432/quakewave" \
    --from-literal=postgres-password="$QW_DB_PASSWORD" --from-literal=admin-password-hash="$hash" \
    --from-literal=session-key="$QW_SESSION_KEY" --from-literal=internal-token="$QW_INTERNAL_TOKEN" | $K apply -f - >/dev/null
}

deploy() {
  build
  for i in $IMAGES; do kind load docker-image -q quakewave/$i:dev --name quakewave; done
  secret
  helm upgrade --install quakewave deploy/helm/quakewave --kube-context kind-quakewave -n $NS \
    -f deploy/helm/quakewave/values-kind.yaml --set gateway.service.type=NodePort --set gateway.service.nodePort=30080 --set-string buildStamp="$(date +%s)" --wait --timeout 8m
  $K get pods -o wide
  echo "Open http://localhost:8091"
  echo "For kubectl: export KUBECONFIG=$KUBECONFIG"
}

case "${1:-}" in
  up)
    deploy/env.sh
    kind get clusters 2>/dev/null | grep -qx quakewave || kind create cluster --config deploy/kind.yaml --wait 2m
    kubectl --context kind-quakewave create namespace $NS --dry-run=client -o yaml | kubectl --context kind-quakewave apply -f - >/dev/null
    deploy
    ;;
  deploy) deploy ;;
  down) kind delete cluster --name quakewave ;;
  *) echo "usage: $0 up|deploy|down" >&2; exit 2 ;;
esac
