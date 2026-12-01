# Clean database snapshot — 2026-11-30

The lab database as it was on 2026-11-30, after the real two-robot payload-recovery tests. The map in use is **MAP-ONE-V030** (map version 30, the only PUBLISHED one). The snapshot holds 2 robots (RBT-001 and RBT-002), 73 Transport Requests and 131 Jobs.

| File | Content | Tool |
|---|---|---|
| `warotrans_postgres_clean_20261130.dump` | database `warotrans` (all modules) | `pg_dump -Fc` |
| `warotrans_evidence_clean_20261130.dump` | database `warotrans_evidence` (Evidence Recorder) | `pg_dump -Fc` |
| `warotrans_mongo_operations_clean_20261130.archive.gz` | database `warotrans_operations` (audit logs, issues, notifications) | `mongodump --archive --gzip` |

## What was cleaned

This repository is public, so the snapshot was taken from a copy of the database and cleaned before it was dumped:

- Every account has a demo email (`<username>@warotrans.local`) and a demo full name. Last-login times were cleared.
- Passwords were reset to the development seed passwords (below). The `svc-ai` service account got a random password nobody knows.
- `identity.refresh_tokens` is empty.
- A scan for real emails, names, cloud keys and tokens found nothing left.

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
docker exec -i warotrans-postgres pg_restore -U warotrans -d warotrans --no-owner < $D/warotrans_postgres_clean_20261130.dump
docker exec -i warotrans-postgres pg_restore -U warotrans -d warotrans_evidence --no-owner < $D/warotrans_evidence_clean_20261130.dump

# MongoDB
docker exec -i warotrans-mongodb mongorestore -u warotrans -p warotrans --authenticationDatabase admin \
  --archive --gzip --drop < $D/warotrans_mongo_operations_clean_20261130.archive.gz
```

## What is not in the snapshot

- **Map image files.** The map files (yaml/pgm and the semantic bundle) are not in the database. They live in the map-assets folder, or in S3 when the system runs on AWS. `map_versions` only points to them.
- **Evidence video files.**
- **The older raw snapshots in `infrastructure/snapshots/`.** They hold real personal data, so `.gitignore` keeps them out of git.
