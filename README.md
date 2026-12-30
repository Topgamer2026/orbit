# Orbit

Orbit is a Node.js AI workspace with Google sign-in, chat, photo input, and optional Onshape document creation.

## Run locally

Install dependencies and start the server:

```sh
npm install
npm start
```

Set `PUBLIC_ORIGIN` to the URL users visit. Chat uses Kilo's keyless free model (`kilo-auto/free`) by default. `KILO_MODEL` can override it, though other models may require their own credentials. Google sign-in needs `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET`.

## Render and Onshape

Deploy the repository as a Render web service with `npm start` as its start command. Render supplies `PORT`; set `PUBLIC_ORIGIN` to the service's canonical HTTPS URL.

To enable Onshape, set `ONSHAPE_CLIENT_ID` and `ONSHAPE_CLIENT_SECRET` in the Render environment and register this callback URL in the Onshape OAuth application:

```text
<PUBLIC_ORIGIN>/auth/onshape/callback
```

The app also uses this URL for Google OAuth: `<PUBLIC_ORIGIN>/auth/google/callback`. Keep provider secrets in Render's environment settings, not in this repository. Onshape photo capture and chat image attachments work without connecting an Onshape account.
