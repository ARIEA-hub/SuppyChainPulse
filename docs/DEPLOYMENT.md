# Deploying SupplyChainPulse

One server, Docker Compose, HTTPS. This is the smallest arrangement that is safe to put on a network.
For development use `docker-compose.yml` instead; it has a known database password and open ports and
must not be used here.

## What you need

- A Linux server with Docker and Compose v2, at least 4 GB of memory and 20 GB of disk.
- A host name whose DNS points at the server, with ports 80 and 443 reachable (for the certificate).
- This repository on the server.

## First start

```bash
npm run preflight -- --init=.env.production --operator=YourName
```

Without Node on the server, run the same thing in a container:

```bash
docker run --rm -v "$PWD":/w -w /w node:24-alpine sh -c "npm ci --silent && npm run preflight -- --init=.env.production --operator=YourName"
```

Then:

1. Open `.env.production`, set `DOMAIN`, and restrict who can read the file (`chmod 600`).
2. Copy `IDENTIFIER_ENCRYPTION_KEY` into your password manager. It must not live only on this
   server, and never beside the backups.
3. Start:

```bash
docker compose -f docker-compose.prod.yml --env-file .env.production up -d --build
```

Nothing starts until the preflight check passes. To see why it refused:

```bash
docker compose -f docker-compose.prod.yml --env-file .env.production logs preflight
```

4. Visit `https://<DOMAIN>/login` and sign in with the token from `OPERATOR_TOKENS` (the part after
   `=`).
5. Load reference data you need (each is a command you run when you choose to):

```bash
docker compose -f docker-compose.prod.yml --env-file .env.production run --rm worker-pipeline npx tsx scripts/load-boundaries.ts
```

The others are `scripts/load-sanctions-lists.ts`, `scripts/load-ports.ts` and
`scripts/regulatory.ts --poll`. See `docs/GUIDE.md`. Until the sanctions list is loaded, nobody is
cleared; that is intended.

Without `OPENAI_API_KEY` the stack runs, but the signal-ingestion worker waits idle and says so in
its log.

## What has been tested

On 2026-12-06, on one Windows machine with `DOMAIN=localhost` and generated throwaway secrets: the
stack built and started; every page except the open list redirected to sign-in and the API answered
401; sign-in, sign-out and the redirects worked through HTTPS; the security headers were present; a
backup was taken, a failed backup left no partial file, and a restore into a new database showed all
34 migrations; a weak password was refused. Re-checked on 2026-12-27 after a hardening pass: the
worker can write its outbox (a persistent volume), the proxy refuses request bodies over 1 MB (413) and
sends a permissions policy, the session cookie is `Secure`, and database or network error text no
longer appears in redirect URLs. **Not tested:** a public host name and real certificate,
a Linux host, real email or model providers, and load.

## What is protected

| Protection | How |
|---|---|
| Only HTTPS is exposed | the proxy is the only service with published ports |
| Reading needs sign-in | `REQUIRE_SIGN_IN=1`; open: `/login`, `/api/auth`, `/api/health`, unsubscribe pages, bounce webhooks (which check their own secret) |
| No weak configuration | the preflight check blocks start-up |
| No secrets in images | `.env.production` is excluded from git and from the image build |
| Statutory identifiers | encrypted at rest with `IDENTIFIER_ENCRYPTION_KEY` |
| Queue is not open | Redis requires `REDIS_PASSWORD` (the preflight check blocks a weak one) |
| Small requests only | the proxy refuses bodies over 1 MB |
| Errors stay private | database and network error text goes to the server log, not to the browser |
| Nothing sends by itself | `EMAIL_PROVIDER=file`; real sending stays a command a person runs |

Secrets are kept in one file readable by the administrator. Moving them to a managed secrets service
is a provider choice (`docs/PROVIDERS.md`); the application reads only environment variables, so no
code changes.

Sign-in is limited to 8 failed attempts per client address per 15 minutes (kept in memory, so a
restart resets it; one web container assumed). Generated tokens are 256-bit random values, which
makes guessing impractical; do not replace them with passwords a person would choose.

## Backups

The `backup` service dumps the database once at start and then daily into the `backups` volume, keeps
`BACKUP_KEEP_DAYS` (14) days, and turns **unhealthy** if the newest one is older than 26 hours.

```bash
docker compose -f docker-compose.prod.yml --env-file .env.production ps backup
```

**These backups are on the same server.** Copy them elsewhere on a schedule; where to is your
provider choice:

```bash
docker compose -f docker-compose.prod.yml --env-file .env.production cp backup:/backups ./backups-copy
```

A dump holds business and personal data. Protect the copy as you protect the server.

### Restoring

Restore into a **new** database first and look at it. Nothing is overwritten.

```bash
docker compose -f docker-compose.prod.yml --env-file .env.production exec backup sh -c 'ls /backups'
```

```bash
docker compose -f docker-compose.prod.yml --env-file .env.production exec backup sh /deploy/restore.sh /backups/<file>.dump scp_restored
```

To switch to it: stop `web`, the three workers, `routing` and `backup` (all of them hold database connections, and a rename fails while any is connected), rename the databases with `ALTER DATABASE`
(`supplychainpulse` to a dated name, `scp_restored` to `supplychainpulse`), and start them again.
Practise this once before you need it. You also need the same `IDENTIFIER_ENCRYPTION_KEY`.

## Updating

If your `.env.production` was made before 2026-12-27 it has no `REDIS_PASSWORD`, and the stack will
refuse to start until you add one: a line `REDIS_PASSWORD=` followed by at least 20 letters, digits, `-`
or `_`.

```bash
docker compose -f docker-compose.prod.yml --env-file .env.production exec backup sh /deploy/backup.sh once
```

```bash
git pull
```

```bash
docker compose -f docker-compose.prod.yml --env-file .env.production up -d --build
```

Migrations run before the new web and workers start, and only go forwards. To go back after a
migration, restore the backup taken above and check out the previous commit.

## Watching it

- `https://<DOMAIN>/api/health` for an outside monitor.
- `docker compose ... ps` for container health, including `backup`.
- `docker compose ... run --rm worker-pipeline npx tsx scripts/ops-health.ts` for silent failures
  (exit 0 fine, 1 needs a person, 2 stop sending, 3 could not check).

Nothing pages you by itself. Which monitoring and alerting service to use is your choice.

## Before sending real email

1. Choose a provider and set its keys, the sender identity and `OUTREACH_PUBLIC_BASE_URL`.
2. Publish SPF, DKIM and DMARC: `scripts/outreach-dns.ts` prints them, `--check` verifies them.
3. Point the provider's bounce webhook at `/api/outreach/feedback/<ses|postmark|resend>`.

## Not covered

More than one server, automatic failover, off-site backup copies, alerting, a managed secrets
service and a web application firewall. The safe-to-say channel stays off until a lawyer has reviewed
it (`docs/SAFE_TO_SAY.md`).
