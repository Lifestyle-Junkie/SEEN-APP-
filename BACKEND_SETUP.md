# SEEN backend setup

The API code is in [server/](server/README.md). It adds PostgreSQL-backed accounts, member profiles, accepted matches, two-sided meetup verification, and profile reviews with optional S3-compatible media storage.

## Deploying the API

1. Create a PostgreSQL database with your hosting provider.
2. Create a web service from this repository using `server/` as the service root.
3. Set `DATABASE_URL`, `NODE_ENV=production`, `CORS_ORIGINS=https://lifestyle-junkie.github.io`, and `TRUST_PROXY=true`.
4. Run `npm install`, then `npm run migrate` once, then start with `npm start`.
5. Add the S3-compatible variables from `server/.env.example` to enable review photos and voice notes.
6. Confirm the deployed `/api/health` endpoint reports `database: connected`.

Render deployment configuration is in [render.yaml](render.yaml). The hosting provider and database are not created automatically by committing this file; credentials must be supplied in the host dashboard.

## Not live yet

The existing frontend is still a browser-only prototype. The backend is not publicly deployed and the current demo review screens are not yet connected to it. A separate frontend integration pass is required to introduce real sign-in, store the session token safely, and replace browser-local review reads/writes with these API endpoints.
