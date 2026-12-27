# Security policy

## Supported versions

The latest commit on `master` is supported. Fixes land there and are then deployed to the hosted copy at <https://notjust.today>, which runs a commit from `master`, named by the "Version" label on its pages; a copy you run yourself gets them when you update it.

## Reporting a vulnerability

Please report it privately, not in a public issue:

- through GitHub's private vulnerability reporting: the **Security** tab of this repository, then **Report a vulnerability**, or
- by email to hello@cedarwood.studio.

Include what you found, how to reproduce it, and what an attacker could do with it. You'll get an acknowledgement within 7 days, and then either a fix or a plain account of what we decided and why. We'll credit you in the fix's changelog entry if you'd like.

## Scope

In scope: the Worker in `src/server/` and the code it runs, including the Google sign-in (OAuth 2.0 with PKCE), the session cookie, the encryption of stored Google access, the read API and its rate limits, the security headers, and the Pro preorder's Stripe handling (the thanks page, the webhook signature check, the stored records).

Out of scope: Google's, Cloudflare's and Stripe's own services, and the settings of a copy someone else runs.

Please don't test against other people's accounts or data. A Google account of your own, or a copy you deploy yourself, is enough to show any issue in this code.
