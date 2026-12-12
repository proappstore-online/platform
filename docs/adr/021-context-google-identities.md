---
description: "Connect separate Google booking accounts within app contexts while preserving existing shared Google access."
---

# ADR-021: Optional app-context Google identities

**Status:** Accepted for implementation under #733; qualifies ADR-014 decisions 1 and 2 for explicit context connections. Its existing shared-account behavior is unchanged.

An app may request an opaque context key for a separate Google booking identity. The platform binds it to the initiating PAS user and app. The PAS actor remains the person who personally signs in and approves; the selected Google identity may differ. Existing connections without a context retain ADR-014's shared identity behavior.

Context credentials, authorization receipts, pending OAuth and resource grants have separate storage. A context reconnect invalidates only its own grants; no global account is replaced. All browser, CSRF, contract, deletion, publisher-transfer, one-use callback and credential CAS protections remain mandatory. Apps derive context keys from their own authorized domain scope; a context key does not grant app permissions. Resource operations resolve the context from the opaque grant, never a caller-supplied identity.

The consent page distinguishes a context connection from shared Google access and confirms an explicit requested Google email. Context disconnect erases local access. Google revocation affects an entire OAuth-client/Google-subject grant: never revoke remotely while any shared or context credential still uses that subject. Provider consent may therefore remain after local access ends. App-ID renaming requires fresh context consent because encrypted credentials bind the original ID. Per-app deletion and connector changes erase context credentials and invalidate pending flows and grants. Legacy global disconnect retains its documented shared-account scope and does not erase separate context connections.
