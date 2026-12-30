#!/usr/bin/env bash
# The study intake (telemetry/study-intake): plans a reader shares with a study, written into one private bucket.
# Ships only the whitelist and the server. Run by the project's owner; study codes are made with tools/study-code.mjs
# and only their hashes are stored here.
set -euo pipefail
source "$(dirname "$0")/env.sh"
root=$(cd "$(dirname "$0")/../.." && pwd)
stage=$(mktemp -d)
trap 'rm -rf "$stage"' EXIT
mkdir -p "$stage/electron" "$stage/telemetry/study-intake"
cp "$root/electron/study-share.mjs" "$stage/electron/"
cp "$root/telemetry/study-intake/server.cjs" "$stage/telemetry/study-intake/"
cp "$root/telemetry/study-intake/Dockerfile" "$stage/"
service=veacom-study-intake
bucket=veacom-platform-study-submissions
sa="study-intake@$PROJECT.iam.gserviceaccount.com"
g services enable cloudbuild.googleapis.com artifactregistry.googleapis.com run.googleapis.com storage.googleapis.com secretmanager.googleapis.com
if ! g iam service-accounts describe "$sa" >/dev/null 2>&1; then
  g iam service-accounts create study-intake --display-name="VEAcom study intake"
fi
# The bucket: private, in the telemetry region, every version kept. The service may create objects and nothing else:
# it can neither read nor list what readers sent.
if ! g storage buckets describe "gs://$bucket" >/dev/null 2>&1; then
  g storage buckets create "gs://$bucket" --location="$REGION" --uniform-bucket-level-access --public-access-prevention
  g storage buckets update "gs://$bucket" --versioning
fi
g storage buckets add-iam-policy-binding "gs://$bucket" --member="serviceAccount:$sa" --role=roles/storage.objectCreator >/dev/null
# The hashes of the codes in force: one SHA-256 per line. An empty secret takes no plan from anyone.
if ! g secrets describe study-code-hashes >/dev/null 2>&1; then
  printf '\n' | g secrets create study-code-hashes --replication-policy=user-managed --locations="$REGION" --data-file=- >/dev/null
fi
g secrets add-iam-policy-binding study-code-hashes --member="serviceAccount:$sa" --role=roles/secretmanager.secretAccessor >/dev/null
# Exclude request logs before the service can receive traffic. These logs carry IPs and URLs.
filter="resource.type=\"cloud_run_revision\" AND resource.labels.service_name=\"$service\" AND logName:\"run.googleapis.com%2Frequests\""
if ! g logging sinks describe _Default --format=json | python3 -c 'import json,sys; f=sys.argv[1]; sys.exit(not any(x.get("name")=="study-intake-requests" and x.get("filter")==f and not x.get("disabled") for x in json.load(sys.stdin).get("exclusions", [])))' "$filter"; then
  g logging sinks update _Default --add-exclusion="name=study-intake-requests,filter=$filter" >/dev/null
fi
g run deploy "$service" --region="$REGION" --source="$stage" --service-account="$sa" --allow-unauthenticated \
  --port=8080 --cpu=1 --memory=256Mi --min-instances=0 --max-instances=1 --concurrency=20 --timeout=20 \
  --set-env-vars="STUDY_BUCKET=$bucket" --set-secrets="STUDY_CODE_HASHES=study-code-hashes:latest" --labels=app=veacom,purpose=study --quiet
g run services update-traffic "$service" --region="$REGION" --to-latest --quiet
echo "Study intake: $(g run services describe "$service" --region="$REGION" --format='value(status.url)')/v1/study/plans"
echo "Put that address in STUDY_ENDPOINT (electron/label-folder.cjs) to offer Share results in the packaged viewer."
