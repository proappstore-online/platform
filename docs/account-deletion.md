---
description: "Run a whole ProAppStore account deletion after a person's request: dry run, blockers, what is kept, and the follow-up."
---

# Delete a whole PAS account

The [privacy policy](https://proappstore.online/privacy#data-deletion) lets a person ask for
their whole account to be deleted. A platform admin runs it, only after confirming that the
request came from the account's owner. Deleting an account in one app is separate and never does
this.

## Run it

1. Find the user ID (`gh:…`, `google:…` or `cred:…`).
2. Dry run. It writes nothing and does not call Google.

   ```
   POST /v1/admin/users/{userId}/delete
   ```

   It returns the rows per column and what happens to each, the files, the Google and MCP
   connections, `blockers`, and `apps_to_check`.
3. Settle each blocker. The deletion answers 409 and changes nothing while the person owns an
   app, a project or a team alone, has an open ownership transfer, a subscription that would
   renew, unsettled money, or is a platform admin. Apps are never deleted or orphaned here:
   transfer them or remove them first.
4. Delete. `confirm` must name the same user ID.

   ```json
   { "confirm": "delete gh:123" }
   ```

5. If it fails part way, run it again. Every step can be repeated.

The order is: revoke at Google (the shared account and every app-context identity), revoke MCP
connections, delete files, then one database transaction with the account itself last.

## Finish the request

- **`apps_to_check`**: each app's own database is out of the platform's reach. Ask each of these
  apps to erase the person's rows. The request is complete only then.
- **`google.failed`**: ask the person to remove ProAppStore in their Google Account connections.
  The token is gone, so it cannot be tried again. `google.in_use` means another PAS account uses
  the same Google identity, so its access was left alone.
- **`mcp_connections.failed`**: run it again.
- **`run_again_after`**: a session issued earlier stays valid for up to 30 days and can write new
  rows. Run it once more after that date.

## What is kept

`packages/backend/src/lib/user-id-columns.ts` lists every column that holds a user ID, what
happens to it, and why. A test fails when a migration adds one that is not listed.

- **Kept with the ID**: payment, payout and service records, append-only audit records, app
  ownership history, and the per-app "deleted" markers.
- **Kept without the ID**: records that belong to an app or to someone else, such as who changed
  a setting.
- **Not covered**: email addresses in an app's own mail and enquiry records, IDs inside free text
  or JSON, Stripe's records, and data that expires by itself (webhook deliveries after 7 days,
  MCP audit entries after 90 days, database recovery history).

The run leaves one `user.delete` record in `account_audit_events`, with user IDs and counts but
no email or name.
