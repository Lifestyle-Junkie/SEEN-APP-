# SEEN API

This is the backend service for SEEN. The GitHub Pages site is a static frontend; this service provides shared accounts, profiles, match records, meeting confirmation, reviews, and review-media upload signing.

## Stack

- Node.js 26 LTS
- Express 5
- PostgreSQL
- Opaque 30-day bearer sessions (random tokens; only SHA-256 token hashes are stored)
- Scrypt password hashing
- S3-compatible object storage for review photos and voice notes

## Local setup

1. Install Node.js 26 LTS and PostgreSQL.
2. From this folder, copy `.env.example` to `.env`.
3. Set `DATABASE_URL` to your PostgreSQL connection string.
4. Install dependencies: `npm install`.
5. Create the database, then run `npm run migrate`.
6. Start the API: `npm start`.
7. Check `http://localhost:3000/api/health`.

For local development, run commands with your environment loaded. Node 26 supports:

```bash
node --env-file=.env src/migrate.js
node --env-file=.env src/index.js
```

## Deploy

The repository includes a root `render.yaml` for a Render web service. Create a managed PostgreSQL database in Render, set the service's `DATABASE_URL` from that database, and set the service environment variables listed below. The Render start command runs the idempotent migration before starting the API.

You can also deploy the `server/` folder as the service root on Railway or another Node host. Use `npm install` as the build command, `npm run migrate` as the release/pre-deploy command, and `npm start` as the start command.

Required environment:
- `DATABASE_URL`
- `CORS_ORIGINS=https://lifestyle-junkie.github.io`
- `NODE_ENV=production`
- `TRUST_PROXY=true`
- `DATABASE_SSL=true` only when your database provider requires SSL

For review photos and audio:
- Create an S3-compatible bucket and access key with the minimum required read/write permissions.
- Set `S3_ENDPOINT`, `S3_REGION`, `S3_BUCKET`, `S3_ACCESS_KEY_ID`, and `S3_SECRET_ACCESS_KEY` (or Railway's native `ENDPOINT`, `REGION`, `BUCKET`, `ACCESS_KEY_ID`, and `SECRET_ACCESS_KEY` variables).
- The API signs direct uploads and short-lived file reads. Keep the bucket private; do not publish it or commit its credentials.
- Configure bucket CORS to allow `PUT` from `https://lifestyle-junkie.github.io` and the `Content-Type` header. See `storage-cors.json` and `../RAILWAY_DEPLOY.md`.
- Configure a lifecycle policy for abandoned uploads and backups/versioning for data you need to retain.

## API overview

All JSON requests use `Content-Type: application/json`. Protected routes require:

```
Authorization: Bearer <session-token>
```

### Accounts
- `POST /api/auth/register` — `{ "email", "password", "displayName" }`
- `POST /api/auth/login` — `{ "email", "password" }`
- `GET /api/auth/me` — current account and profile
- `POST /api/auth/logout` — revoke current session

Passwords must be at least 12 characters. Registration currently creates an account immediately; email verification and password-reset delivery still need to be connected before a public launch.

### Profiles
- `GET /api/profiles` — discover member profiles (requires sign-in; accepts optional `search` and `limit` query parameters)
- `GET /api/profiles/:userId` — public profile
- `PATCH /api/profiles/me` — update the signed-in member's profile

### Matches and meeting confirmation
- `POST /api/matches` — create a request with `{ "targetUserId" }`
- `GET /api/matches` — list the signed-in member's matches
- `POST /api/matches/:matchId/accept` — recipient accepts a request
- `POST /api/matches/:matchId/meeting-checks` — start the meeting check
- `POST /api/matches/:matchId/meeting-confirmation` — either participant sends `{ "confirmed": true }` or `false`
- `GET /api/matches/:matchId/meeting-checks` — current check status

A meetup becomes verified only after both matched accounts separately confirm yes. A no confirmation marks that check as not met.

### Reviews
- `POST /api/media/upload-url` — request a short-lived signed upload URL for one review photo or voice memo
- Upload the file bytes directly to the returned `uploadUrl` using HTTP `PUT` and the returned `requiredHeaders`
- `POST /api/reviews` — `{ "matchId", "rating", "comment", "media": [{ "objectKey", "mediaType", "mimeType", "sizeBytes" }] }`
- `GET /api/profiles/:profileId/reviews` — read reviews for any public profile

The API derives the reviewed member from the accepted match. Clients cannot select an arbitrary review subject. Each participant may submit one review per verified match. Attachments must have been uploaded by the reviewing account.

## Important current boundaries

- This service is committed to GitHub, but it is **not live** until a host, PostgreSQL database, environment variables, and storage bucket are configured.
- The GitHub Pages login/register screen calls the API account endpoints once `api-config.js` contains the deployed Railway URL. Discovery, chat/messaging, Notifications, profile editing, and community-review screens are still browser-demo features and have not yet been migrated to the live API. Do not treat demo activity as real member activity.
- Email verification, password resets, user blocking/reporting, moderation tools, account deletion/export, privacy/retention policy, object cleanup, automated database backups, and production monitoring are launch requirements still to be completed.
- The in-memory rate limiter is suitable for an initial single-instance deployment; use a shared store before horizontally scaling.
- Configure database backups and object-storage access policies before real member data is collected.

## Tests

Run `npm test` for the built-in Node test suite. Database-backed endpoint tests require a configured PostgreSQL database.

## Admin API foundation

The admin API is protected by the existing bearer-session middleware plus a server-side role check. New accounts always receive the database default role `user`; public registration does not accept a role or admin flag.

After migration `002_admin_foundation.sql` has run, promote a trusted existing account manually through Railway's PostgreSQL Console using a verified account email:

```sql
UPDATE users
SET role = 'super_admin', updated_at = NOW()
WHERE email = 'YOUR-VERIFIED-ACCOUNT-EMAIL'
  AND is_active = TRUE;
```

Verify exactly one account was updated. Never expose or share Railway database credentials or console output containing secrets.

Protected endpoints:
- `GET /api/admin/me` — current admin identity and role
- `GET /api/admin/overview` — basic operational counts
- `GET /api/admin/users?page=1&limit=25&search=` — paginated member listing
- `GET /api/admin/audit-logs?limit=50` — recent admin access audit events

These endpoints are read-only. Member suspension, role changes, point adjustments, and other destructive admin actions should be implemented with explicit authorization rules and audit records before being enabled.
