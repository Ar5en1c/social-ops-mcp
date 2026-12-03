# Setup

Each platform is optional. Set up the ones you use and skip the rest. After any change, restart your MCP client and ask the assistant to run `connector_status`. It shows which platforms are ready and which variable names are still missing.

Portals and menus change. If a button has moved, the scope names are the part that matters.

The quickest route is `node dist/index.js auth` (1-click localhost OAuth callback wizard + `gh` CLI token import) or `npm run init`, which writes `$SOCIAL_OPS_ENV_FILE`, `~/.config/social-ops-mcp/env` (if present), or `~/.social-ops-mcp/.env` with mode 600. Pass `--google-client-json <path>` to `auth google` to link Search Console and YouTube in one consent flow. This page explains where each value comes from.

Keep tokens out of git. Put them in a dotenv file outside your repos and point `SOCIAL_OPS_ENV_FILE` at it, or paste them into your client's `env` block. Start from [.env.example](.env.example).

## Google Search Console

Read-only.

Variables: `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GSC_REFRESH_TOKEN`, `GSC_SITE_URL`. A ready-made `GSC_ACCESS_TOKEN` also works, but it expires after an hour.

Scope: `https://www.googleapis.com/auth/webmasters.readonly`

1. In [Google Cloud Console](https://console.cloud.google.com/), create a project and enable the Google Search Console API.
2. Configure the OAuth consent screen. Add your own Google account as a test user.
3. Create an OAuth client of type Web application. Add `https://developers.google.com/oauthplayground` as an authorized redirect URI. Copy the client id and secret into `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET`.
4. Open the [OAuth Playground](https://developers.google.com/oauthplayground/). In its settings, tick "Use your own OAuth credentials", paste the client id and secret, and set Access type to Offline.
5. Authorize the scope above with the Google account that owns the Search Console property, then exchange the code. Copy the refresh token into `GSC_REFRESH_TOKEN`.
6. Set `GSC_SITE_URL` to the property exactly as Search Console lists it, for example `sc-domain:example.com` or `https://example.com/` with the trailing slash.

While the consent screen is in Testing status, Google expires refresh tokens after 7 days. Publish the consent screen to production to avoid that.

## YouTube

Channel stats, Analytics, and uploads as private or unlisted drafts.

Variables: `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `YOUTUBE_REFRESH_TOKEN`. `YOUTUBE_ACCESS_TOKEN` also works for a short test.

Scopes, all three on one refresh token:

- `https://www.googleapis.com/auth/youtube.readonly`
- `https://www.googleapis.com/auth/yt-analytics.readonly`
- `https://www.googleapis.com/auth/youtube.upload`

1. In the same Google Cloud project, enable YouTube Data API v3 and YouTube Analytics API. You can reuse the OAuth client from the Search Console steps.
2. In the OAuth Playground, authorize the three scopes. When Google asks which account or channel, pick the channel you want to manage.
3. Exchange the code and copy the refresh token into `YOUTUBE_REFRESH_TOKEN`.

Uploads from a Google Cloud project that hasn't passed YouTube's API audit are forced to private, whatever privacy status the request asks for. The server defaults to private anyway.

Skip the upload scope if you only want stats. The Analytics scope is also optional: without it `youtube_channel_stats` still works and reports an `analytics_error`.

## Instagram

Needs an Instagram Creator or Business account.

Variables: `INSTAGRAM_ACCESS_TOKEN`, `INSTAGRAM_USER_ID`. Optional: `INSTAGRAM_GRAPH_HOST`, `META_GRAPH_VERSION`.

Pick one login type.

Instagram API with Facebook Login (default host `graph.facebook.com`):

- Permissions: `instagram_basic`, `instagram_content_publish`, `instagram_manage_insights`, `pages_show_list`, `pages_read_engagement`
- Link the Instagram account to a Facebook Page.
- `INSTAGRAM_USER_ID` is the Instagram account id. Get it with `GET /me/accounts?fields=instagram_business_account` using a user token.

Instagram API with Instagram Login (set `INSTAGRAM_GRAPH_HOST=graph.instagram.com`):

- Permissions: `instagram_business_basic`, `instagram_business_content_publish`, `instagram_business_manage_insights`
- `INSTAGRAM_USER_ID` is the id returned by `GET /me?fields=user_id,username`.

Steps:

1. Create an app at [developers.facebook.com](https://developers.facebook.com/) and add the Instagram product.
2. Add your Instagram account as a tester (or use a live app after review) and generate a token with the permissions above.
3. Exchange it for a long-lived token. Those last about 60 days, so plan to refresh it.
4. Media for publishing must be at a public https URL that Instagram can download. Local files don't work.

`instagram_account_stats` reports your publishing quota straight from the API.

## LinkedIn

Profile check, text posts and `.mp4` video posts (up to 200 MB via the LinkedIn Videos API with SHA-256 tamper verification), with an optional first comment.

Variables: `LINKEDIN_ACCESS_TOKEN`. Optional: `LINKEDIN_AUTHOR_URN`, `LINKEDIN_API_VERSION`. Run `node dist/index.js auth linkedin` to authorize via `http://127.0.0.1:8787/callback`.

Scopes: `openid`, `profile`, `w_member_social`

1. Create an app at [linkedin.com/developers](https://www.linkedin.com/developers/apps). It needs to be associated with a LinkedIn Page.
2. On the Products tab, add "Sign In with LinkedIn using OpenID Connect" and "Share on LinkedIn".
3. On the Auth tab open the OAuth token generator, tick the three scopes, and copy the token into `LINKEDIN_ACCESS_TOKEN`. Member tokens last about 60 days.
4. By default posts go out as the token owner, resolved through the userinfo endpoint. To post as a company Page, set `LINKEDIN_AUTHOR_URN=urn:li:organization:<id>`. That also needs the `w_organization_social` scope and LinkedIn's approval for page posting.
5. The Posts API wants a `LinkedIn-Version` header in `YYYYMM` form. The built-in default is `202611`. LinkedIn retires old versions after about a year. If you see a version error, set `LINKEDIN_API_VERSION` to a newer month.

The server escapes the characters LinkedIn treats as markup (`( ) [ ] { } < > @ | ~ _ * \`) so a post doesn't get cut off mid-sentence. Hashtags stay as typed.

## X

Account stats, bookmarks, plus single posts and threads.

Variables: `X_ACCESS_TOKEN` for posting, reading your bookmarks, and reading your own account. Set `X_CLIENT_ID`, `X_REFRESH_TOKEN` (and optional `X_CLIENT_SECRET`) for automatic token refresh on expiry or HTTP 401 (persisted back to `SOCIAL_OPS_ENV_FILE`). `X_BEARER_TOKEN` is optional and allows read-only lookups of any public handle.

Scopes: `tweet.read`, `tweet.write`, `users.read`, `bookmark.read`, `offline.access`

1. In the [X developer portal](https://developer.x.com/), create a project and an app.
2. Under user authentication settings, enable OAuth 2.0 with Read and write permissions, and add `http://127.0.0.1:8787/callback` as a callback URL.
3. Run `node dist/index.js auth x` (OAuth 2.0 + PKCE `S256`) to capture `X_ACCESS_TOKEN` and `X_REFRESH_TOKEN` automatically.
4. For the optional app-only token, generate a Bearer Token on the app's Keys and tokens page and set `X_BEARER_TOKEN`.

OAuth 2.0 user access tokens expire after about two hours; when `X_CLIENT_ID` and `X_REFRESH_TOKEN` are set, this server refreshes and rotates them automatically. What you can read or post depends on your X developer plan.

## Reddit

Read-only. There is no setup for posting because the server never posts.

Variables: `REDDIT_CLIENT_ID`, `REDDIT_CLIENT_SECRET`, `REDDIT_USER_AGENT`. A ready-made `REDDIT_ACCESS_TOKEN` also works.

1. Go to [reddit.com/prefs/apps](https://www.reddit.com/prefs/apps) and create an app of type script (web also works). The redirect URI can be `http://localhost:8080`, it isn't used.
2. The client id is the short string under the app name. The secret is labeled secret.
3. Set `REDDIT_USER_AGENT` to something descriptive such as `social-ops-mcp/0.1 by u/your_username`. Reddit throttles generic agents.

The server fetches an app-only token with the client credentials grant. That token can read public data and can't post, vote or comment. Reddit has been tightening API access, so check its current Data API terms if the app request is refused.

## GitHub

Read-only. The token is optional.

Variable: `GITHUB_TOKEN`

Without a token, public repos work at GitHub's low unauthenticated rate limit.

For a fine-grained personal access token, scoped to the repos you want:

- Metadata: read (always on)
- Contents: read, for recent commits
- Pull requests: read, for private repos
- Administration: read, for the traffic views and clones

A classic token with the `repo` scope (or `public_repo` for public repos only) also works. Traffic data needs push access to the repository, and without it `github_repo_stats` reports traffic as unavailable and returns everything else.

## Optional server settings

| Variable | What it does |
| --- | --- |
| `SOCIAL_OPS_STATE_DIR` | Where drafts and `audit.jsonl` are stored. Default `~/.social-ops-mcp`. |
| `SOCIAL_OPS_DRAFT_TTL_MINUTES` | Draft lifetime, default 60. |
| `SOCIAL_OPS_APPROVAL_SECRET` | Any long random string. Turns approval hashes into an HMAC. |
| `SOCIAL_OPS_DRY_RUN` | Set to `1` to run every check without posting. |
| `SOCIAL_OPS_LINT` | `warn` (default), `strict` or `off`. |
| `SOCIAL_OPS_ENV_FILE` | Path to a dotenv file loaded at startup. |

## Check it works

1. Run `connector_status` and confirm your platforms say `configured`.
2. Call one read tool per platform, for example `github_repo_stats` with a repo you own.
3. Set `SOCIAL_OPS_DRY_RUN=1`, stage a post, and publish it. You should get `dry_run: true` and nothing on the platform.
4. Remove the dry run flag only when you're ready to post for real.
