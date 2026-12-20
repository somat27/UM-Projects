# GID — Single sign-on and role-based access

App A and App B share a Keycloak realm. Each has a separate OIDC client and session. The shared Express server uses the authorization code flow with PKCE and checks the admin role before displaying the admin page.

## Local demo

From this directory, with Node.js 20+ and Docker Compose installed, run `node setup.mjs` once and then `docker compose up --build`. The setup generates local credentials in .env and realm-export.json. Keep both files private. Use a disposable development environment.

1. Open [App A](http://localhost:13001) and sign in as alice with DEMO_ALICE from .env. The admin page should return 403.
2. Open [App B](http://localhost:13002) in the same browser and select Login. Keycloak should reuse the existing login.
3. In a separate browser profile, sign in as admin with DEMO_ADMIN. The admin page should open.

Run `docker compose down` to stop the demo. This teaching example uses HTTP and in-memory sessions. It is intended for local use only.

This public edition omits course materials, private reports, screenshots, attack scripts and the intentionally vulnerable mode.
