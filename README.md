# Orbit

Orbit is a Node.js AI workspace with email, Google, and Onshape sign-in, chat, photo input, and optional Onshape document creation.

## Run locally

Install dependencies and start the server:

```sh
npm install
npm start
```

Set `PUBLIC_ORIGIN` to the URL users visit. Chat uses Kilo's keyless free API, with free models available in the workspace selector and `kilo-auto/free` as the default. Orbit does not impose a per-message cap; Kilo's own quotas and availability still apply. `KILO_MODEL` can override the default, though other models may require their own credentials. Google sign-in needs `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET`.

Email/password signup uses Supabase Auth. Set `SUPABASE_URL` and either `SUPABASE_ANON_KEY` or `SUPABASE_PUBLISHABLE_KEY` in the server environment; do not use a `service_role` key. Enable email/password sign-in and **Confirm email** in Supabase Auth, set the Site URL to `https://orbit-7fyk.onrender.com`, and allow the redirect URL `https://orbit-7fyk.onrender.com/login.html?verified=1`. Supabase Auth sends the verification emails; configure SMTP in Supabase for production delivery. No email-domain allowlist is applied by Orbit.

## Render and Onshape

Deploy the repository as a Render web service with `npm start` as its start command. Render supplies `PORT`; the current public URL is `https://orbit-7fyk.onrender.com` (set `PUBLIC_ORIGIN` to the service's canonical HTTPS URL if it changes).

On startup, Orbit also installs/starts a free Cloudflare Quick Tunnel and prints its temporary `trycloudflare.com` URL in the service logs. If cloudflared exits or fails to start, Orbit retries with a backoff while the app process stays alive. This is enabled by default; set `CLOUDFLARED_ENABLED=false` to disable it. Cloudflared is installed automatically at runtime if it is not already present. Quick Tunnels are best-effort: the URL changes when the process restarts, and a free tunnel cannot guarantee permanent availability or a permanent URL. Orbit keeps OAuth callbacks on the stable `PUBLIC_ORIGIN`, so use that origin for sign-in; the temporary tunnel URL is not a replacement for registered OAuth callback URLs.

To enable Onshape sign-in and document creation, set `ONSHAPE_CLIENT_ID` and either `ONSHAPE_CLIENT_SECRET` or `ONSHAPE_SECRET_KEY` in the Render environment and register this callback URL in the Onshape OAuth application:

```text
https://orbit-7fyk.onrender.com/auth/onshape/callback
```

Copy the client ID exactly, including any trailing `=` character. `ONSHAPE_REDIRECT_URI` can optionally override the callback URL; otherwise Orbit derives it from `PUBLIC_ORIGIN` or the canonical Render URL above.

The default Onshape scope is `OAuth2ReadPII OAuth2Read OAuth2Write`, matching the app permissions configured in Orbit. Set `ONSHAPE_SCOPE` only if the Onshape app explicitly enables additional scopes.

In CAD mode, when the signed-in session has an Onshape connection, Orbit exposes a Kilo function tool that creates a new Onshape document, editable polygon sketch, and extruded solid. This currently supports one closed straight-edged profile extruded in one direction; curved profiles, cuts, assemblies, and multi-part designs are not supported by this tool. The integration calls Onshape's REST API directly with the user's OAuth session; it is a server-side tool adapter, not an external Onshape MCP server or MCP protocol connection. Without Onshape connected, CAD mode can still return downloadable OpenSCAD source.

The app also uses this URL for Google OAuth: `<PUBLIC_ORIGIN>/auth/google/callback`. Keep provider secrets in Render's environment settings, not in this repository. Onshape photo capture and chat image attachments work without connecting an Onshape account.
