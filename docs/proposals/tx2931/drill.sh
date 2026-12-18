#!/usr/bin/env bash
# Read-only preflight. No fault injection, rollout, drain, delete or apply.
set -euo pipefail
: "${KUBE_CONTEXT:?Set the approved isolated practice context}"
: "${KUBE_NAMESPACE:?Set the isolated practice namespace}"
case "$KUBE_NAMESPACE" in *stage*|*prod*|default|kube-*) echo 'Shared/system namespace rejected' >&2; exit 2;; esac
k=(kubectl --context "$KUBE_CONTEXT" -n "$KUBE_NAMESPACE")
"${k[@]}" get nodes
"${k[@]}" get deploy,pods,pdb,pvc,endpointslices
"${k[@]}" get events --sort-by=.lastTimestamp
"${k[@]}" auth can-i list pods
"${k[@]}" auth can-i patch deployment/inspection-consumer
