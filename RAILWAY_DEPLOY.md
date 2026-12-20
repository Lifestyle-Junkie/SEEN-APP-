# Put SEEN's API live on Railway

The API source is in `server/`. This repository is a monorepo: the website lives at the repository root and the API package lives inside `server/`.

## Fix the current "npm: not found" build failure

The API's `package.json` is inside `server/`. Railway must build from that folder so its Node runtime and npm are present. There is now also an explicit Dockerfile at `server/Dockerfile`, based on the official Node 26 image, so the API can build without depending on Railpack's language detection.

In the Railway `seen-api` service:

1. Open **Settings → Build**.
2. Set **Builder** to **Dockerfile**.
3. Set **Root Directory** to `/server`.
4. Set **Dockerfile Path** to `Dockerfile` (relative to the root directory, if the setting is shown).
5. Clear any custom **Build Command** such as `npm install`. The Dockerfile installs production dependencies itself.
6. Open **Settings → Deploy**. Clear any custom **Start Command** if present. The Dockerfile starts the service and runs `npm run migrate` before `npm start`.
7. Save the settings and redeploy the latest commit.

The build now runs inside `node:26.15.1-bookworm-slim`, where Node and npm are already installed. See the official Node image: https://hub.docker.com/_/node

## 1. Create the Railway project

1. Sign in to [Railway](https://railway.com/) and create a new empty project named `SEEN`.
2. Add a service, choose GitHub Repository, and connect `Lifestyle-Junkie/SEEN-APP-` on the `main` branch.
3. Configure its build settings as shown above. The root directory must be `/server`.

Railway's monorepo guide explains the service Root Directory setting: https://docs.railway.com/deployments/monorepo

## 2. Add PostgreSQL

1. On the Railway project canvas, select **+ New** and add a **PostgreSQL** database.
2. Leave the database private; the API is in the same Railway project and can reach it over Railway's private network.
3. In the API service's Variables tab, add:

```env
DATABASE_URL=${{Postgres.DATABASE_URL}}
NODE_ENV=production
DATABASE_SSL=false
CORS_ORIGINS=https://lifestyle-junkie.github.io
TRUST_PROXY=true
```

Replace `Postgres` in the reference with the exact display name of your database service if you renamed it. Railway's PostgreSQL service exposes `DATABASE_URL` for internal service connections: https://docs.railway.com/databases/postgresql

## SEEN AI screenshot analysis (optional)

SEEN AI uses an Ollama-hosted vision model through Ollama's /api/chat endpoint to read a screenshot and generate three reply suggestions. The screenshot is sent from the browser to the SEEN API and then to the configured Ollama host for processing. SEEN does not write screenshot bytes or generated conversation text to its database; point transactions record only the action and cost.

To enable live generation, first run Ollama on a machine or hosting service that can handle a vision model and is reachable securely from Railway. Then add these variables to the Railway API service:

```env
OLLAMA_BASE_URL=https://your-ollama-host.example.com
OLLAMA_MODEL=qwen2.5vl:7b
```

Pull the model on the Ollama host with `ollama pull qwen2.5vl:7b`. Use a private network, authenticated reverse proxy, or equivalent protection for the Ollama endpoint; do not expose an unrestricted model server to the public internet. Ollama/model weights can be free to use under their licenses, but hosting the model for SEEN users still costs compute. The example is a vision-capable model that accepts images through Ollama's chat API.

Without both variables, the SEEN AI screen still loads, but the API returns a setup message and does not charge points. The PWA manifest also registers SEEN as an image share target on compatible installed devices; screenshot upload remains available in browsers that do not support incoming app shares. The action prices are 25 points for the first analysis, 10 for regenerate, 5 for changing style, and 10 for refining one suggestion. Points are charged only after a usable AI result is returned.

## 3. Add private review-media storage

1. On the project canvas, select **+ New** and add a **Bucket**. Name it `SeenMedia` and choose a region.
2. Open the bucket's Credentials tab and add its credentials to the API service, or manually add these variables to the API service. Replace `SeenMedia` in each reference if you used a different bucket name:

```env
ENDPOINT=${{SeenMedia.ENDPOINT}}
REGION=${{SeenMedia.REGION}}
BUCKET=${{SeenMedia.BUCKET}}
ACCESS_KEY_ID=${{SeenMedia.ACCESS_KEY_ID}}
SECRET_ACCESS_KEY=${{SeenMedia.SECRET_ACCESS_KEY}}
FORCE_PATH_STYLE=false
```

The API accepts these Railway variable names directly. Railway Buckets are private; the API creates short-lived upload and download URLs so files are not exposed as a public bucket. Railway's bucket endpoint uses virtual-hosted-style URLs by default: https://docs.railway.com/storage-buckets

3. Configure the bucket's CORS settings so the browser can upload directly from GitHub Pages. The matching JSON rule is in `server/storage-cors.json`. Apply it with the AWS CLI from a terminal with the bucket credentials loaded:

```bash
export AWS_ACCESS_KEY_ID="$ACCESS_KEY_ID"
export AWS_SECRET_ACCESS_KEY="$SECRET_ACCESS_KEY"
export AWS_DEFAULT_REGION="$REGION"
aws s3api put-bucket-cors \
  --bucket "$BUCKET" \
  --endpoint-url "$ENDPOINT" \
  --cors-configuration file://server/storage-cors.json
```

Use the bucket's write credentials when setting CORS. Do not paste credentials into GitHub, chat, or the repository. Railway's file-upload guide discusses presigned URLs and browser uploads: https://docs.railway.com/storage-buckets/uploading-serving

## 4. Deploy and generate the API domain

1. Review and deploy the staged changes in Railway.
2. Open the API service's Deployments tab and check that the container builds and the database migration succeeds.
3. Open Settings → Networking → Public Networking → **Generate Domain**.
4. Open `https://YOUR-DOMAIN.up.railway.app/api/health`. It should return JSON with `"status":"ok"` and `"database":"connected"`.

Railway does not assign a public domain automatically. Generate one in the service's Networking settings: https://docs.railway.com/networking/public-networking

## 5. Connect the GitHub Pages login screen

After the API domain is live, edit `api-config.js` in this repository and set:

```js
window.SEEN_API_BASE_URL = 'https://YOUR-DOMAIN.up.railway.app';
```

Commit that change to `main`. The login/register screen at https://lifestyle-junkie.github.io/SEEN-APP-/ will then call Railway for account creation and sign-in.

## 6. What is and is not live after this deployment

The API will have persistent accounts, profiles, match requests, mutual meetup verification, and review records. The existing login/register screen is wired to the account endpoints.

This is the first production foundation, not yet a complete public launch. The Discover, chat/messaging, Notifications, profile editor, and community-review UI still need to be switched from their browser-only demo storage to the live API. Until that integration is completed, use test accounts only and do not promote the app as a fully working live social network. Email verification, password reset, moderation/reporting, account deletion/export, database backups, and monitoring also remain launch requirements.
