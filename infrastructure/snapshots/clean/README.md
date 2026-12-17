# Clean database snapshot — 2026-12-07

The lab database as it was on 2026-12-07, after the real two-robot tests of 2026-12-06 (lab faults, rolling evidence video, AI investigation). The map in use is **MAP-ONE-V032** (map version 32, the only PUBLISHED one). The snapshot holds 2 robots (RBT-001 and RBT-002), 11 workflows, 35 Transport Requests, 61 Jobs, 79 Containers, 16 stock vouchers, 63 AI cases and 185 evidence journals.

| File | Content | Tool |
|---|---|---|
| `warotrans_postgres_clean_20261207.dump` | database `warotrans` (all modules, including the `ai` schema) | `pg_dump -Fc` |
| `warotrans_evidence_clean_20261207.dump` | database `warotrans_evidence` (Evidence Recorder) | `pg_dump -Fc` |
| `warotrans_mongo_operations_clean_20261207.archive.gz` | database `warotrans_operations` (audit logs, issues, notifications), dumped from a copy named `snap_operations` | `mongodump --archive --gzip` |

## What was cleaned

This repository is public, so the snapshot was taken from copies of the databases and cleaned before it was dumped:

- Every account has a demo email (`<username>@warotrans.local`) and a demo full name. Last-login times were cleared.
- The three people accounts use the development seed passwords (below). The `svc-ai` service account got a random password nobody knows.
- `identity.refresh_tokens` is empty.
- The robot tokens in `evidence.robot_credentials` were replaced by random hashes. After a restore, issue new robot tokens before a robot can upload evidence.
- `sourceIp` and `userAgent` were removed from the audit logs.
- A scan for real emails, cloud keys, OpenAI keys, JWTs, private keys and passwords found nothing left.

| Username | Password | Role |
|---|---|---|
| `admin` | `Admin@123` | ADMIN |
| `staff` | `Staff@123` | STAFF |
| `technician` | `Technician@123` | TECHNICIAN |

These passwords are for local development only. Change them on any machine others can reach.

## Restore (local Docker stack from `infrastructure/docker-compose.yml`)

**Warning:** these steps replace the local databases.

1. Stop the Host and the Evidence Recorder first.
2. Back up the current databases if they still matter.
3. Run the commands below from the repository root.

```bash
D=infrastructure/snapshots/clean

# PostgreSQL
for db in warotrans warotrans_evidence; do
  docker exec warotrans-postgres psql -U warotrans -d postgres -c "drop database if exists $db with (force)" -c "create database $db"
done
docker exec -i warotrans-postgres pg_restore -U warotrans -d warotrans --no-owner < $D/warotrans_postgres_clean_20261207.dump
docker exec -i warotrans-postgres pg_restore -U warotrans -d warotrans_evidence --no-owner < $D/warotrans_evidence_clean_20261207.dump

# MongoDB (the archive holds snap_operations; restore it as warotrans_operations)
docker exec -i warotrans-mongodb mongorestore -u warotrans -p warotrans --authenticationDatabase admin \
  --archive --gzip --drop --nsFrom='snap_operations.*' --nsTo='warotrans_operations.*' \
  < $D/warotrans_mongo_operations_clean_20261207.archive.gz
```

## What is not in the snapshot

- **Map image files.** The map files (yaml/pgm and the semantic bundle) are not in the database. They live in the map-assets folder, or in S3 when the system runs on AWS. `map_versions` only points to them.
- **Evidence video files.**
- **The WaroTrans.AI knowledge base** (`warotrans_ai_kb` on port 5434). It is rebuilt from the knowledge pack.
