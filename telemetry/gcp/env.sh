# The telemetry backend's Google Cloud project, sourced by every script here.
# Commands name the account and project themselves, so gcloud's own default
# (which may point at another project) is never used or changed.
PROJECT=veacom-platform
ACCOUNT=${GCP_ACCOUNT:-hello@jobclerk.com}  # GCP_ACCOUNT=you@example.com to use your own login
REGION=europe-west2
ZONE=europe-west2-b
# Images are pinned by digest, because a tag can be moved to other content. To upgrade, look up the new tag's
# index digest (docker buildx imagetools inspect IMAGE:TAG) and change the tag comment with it.
CLICKHOUSE_IMAGE=clickhouse/clickhouse-server@sha256:d426d2f612e1e189c90f9a3f8dcd85a03c6851273833817a296bb327e63aa7a7  # 26.8.36.3; 26.8 is a long-term-support line
COLLECTOR_IMAGE=docker.io/otel/opentelemetry-collector-contrib@sha256:340c9ca6a36617084c6661bdc4f0fe92b7cda5a805d61673ec8db375fddc522b  # 0.164.0
BUCKET=veacom-platform-telemetry

g() { gcloud "$@" --project "$PROJECT" --account "$ACCOUNT"; }

# A collector reads its config once at startup. Pin the version so a config change creates
# a revision and a rollback loads that revision's config even after a cold start.
publish_config() {
    local secret=$1 file=$2 version
    if ! g secrets describe "$secret" >/dev/null 2>&1; then
        g secrets create "$secret" --replication-policy=user-managed --locations="$REGION" >/dev/null || return 1
    fi
    version=$(g secrets versions add "$secret" --data-file="$file" --format='value(name)') || return 1
    version=${version##*/}
    if [[ ! $version =~ ^[0-9]+$ ]]; then
        echo "No version returned for $secret" >&2
        return 1
    fi
    echo "$version"
}

# A service pinned to an earlier revision can report a successful deploy with no traffic on the new one.
route_latest() {
    local service=$1
    g run services update-traffic "$service" --region="$REGION" --to-latest --quiet
    g run services describe "$service" --region="$REGION" --format=json | python3 -c '
import json, sys
s = json.load(sys.stdin)["status"]
ready = s.get("latestReadyRevisionName")
traffic = sum(t.get("percent", 0) for t in s.get("traffic", []) if t.get("revisionName") == ready)
if not ready or ready != s.get("latestCreatedRevisionName") or traffic != 100:
    sys.exit("The newest revision of " + sys.argv[1] + " is not ready with all traffic.")
' "$service"
}
