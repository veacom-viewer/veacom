# Study intake

Takes deformity plans a reader shares with a study (docs/deformity-labels.md, "Sharing with a study") and writes
them into one private bucket. It is separate from usage telemetry and from crash reports: neither of those ever
carries a plan, a landmark or a value.

- **One plan per request**, `POST /v1/study/plans`, JSON, at most 200 kB, with the reader's study code as
  `Authorization: Bearer`.
- **The code** has four parts: study, centre, reader, and 20 random characters. The service holds only the SHA-256
  of each code in force (`STUDY_CODE_HASHES`, from the `study-code-hashes` secret). `tools/study-code.mjs` makes a
  code and its hash.
- **What is stored** is rebuilt by `electron/study-share.mjs`, the same whitelist the viewer applies before sending:
  points, cuts, values and times. No pixel, no patient field, no file, folder or plan name. The film is known by a key
  that links reads of one film within one study and centre.
- **Where**: `gs://<bucket>/<study>/<centre>/<reader>/<film key, 16 characters>-<content hash>.json`. Objects are
  created, never replaced; the same plan sent again is answered with 200 and stores nothing.
- **The service account** may create objects in that bucket and nothing else. It cannot read or list them.
- **No request log**: `telemetry/gcp/10-study-intake.sh` excludes this service's request logs, which carry addresses.
- Answers: 201 stored, 200 there already, 400 not a plan the whitelist can rebuild, 401 unknown code, 413 too large,
  415 not JSON, 429 too many at once, 503 storage did not take it.

Deploy: `telemetry/gcp/10-study-intake.sh`. Tests: `tests/study-intake.test.ts`, `tests/study-send.test.ts`.

## When the whitelist changes

The service carries its own copy of `electron/study-share.mjs`. When that file learns a new landmark, state or
field, deploy again: until then the service answers 400 to plans that use it, and the viewer shows them as "could not
be included".

## After each deploy, check twice-sent plans

Send the same plan twice with a test code. The second answer must be 200. It relies on Cloud Storage answering 412 to
a create-only request for a name that exists; if the service account's rights make that a 403, the viewer would show
"not sent" for plans that are there, and the service has to treat that answer as "there already" for this bucket.
