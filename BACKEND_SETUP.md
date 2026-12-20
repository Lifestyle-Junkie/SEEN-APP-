# SEEN backend deployment

The API source is in [server/](server/README.md). For the Railway setup steps, use [RAILWAY_DEPLOY.md](RAILWAY_DEPLOY.md).

The backend includes PostgreSQL-backed accounts, member profiles, match requests, two-sided meetup verification, community reviews, and private S3-compatible review media. The GitHub Pages login screen now calls the account API when `api-config.js` contains the Railway public API URL.

## Required before login works

1. Deploy the service and provision PostgreSQL on Railway.
2. Set the API service environment variables described in `RAILWAY_DEPLOY.md`.
3. Generate a public Railway domain and verify `/api/health`.
4. Set `window.SEEN_API_BASE_URL` in `api-config.js` to that domain and commit it to GitHub.

The API is not automatically deployed by a GitHub commit; you must create/connect the Railway service in your Railway account and provide the database/bucket resources. Do not commit Railway credentials.

## Current integration boundary

The root login/register page is wired to API account registration and login. Discovery, chat, notifications, profile editing, and review UI still use demo/local browser data and need a separate integration pass before SEEN should be promoted as a fully live social network. Continue to use test accounts only until those sections are migrated.
