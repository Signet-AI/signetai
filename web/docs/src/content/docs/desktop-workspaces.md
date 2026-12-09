---
title: "Desktop workspaces"
description: "Switch Signet Desktop between personal local memory and an organization instance."
---

Signet Desktop opens your local workspace by default. Local mode needs no account or browser sign-in, and keeps its daemon and tray controls.

If your local workspace is a claimed single-user or team instance, the tray, **Quick Capture**, and **Search Memories** use the login stored for that daemon's address. That is the same login `signet login --url http://127.0.0.1:3850` writes. Without one, the tray makes no memory requests and shows **Signed out: run signet login on this machine**.

## Connect to your organization

1. Open the Signet tray menu and choose **Workspaces…**.
2. Select **Organization**, enter your instance's HTTPS URL, and choose **Use workspace**. The app reopens in organization mode. Plain HTTP is accepted only for a loopback address, for development.
3. Choose **Sign in through your browser**. Check that the code on the workspace screen matches the code in your browser, then approve the device.
4. Return to Signet and choose **Open organization dashboard**.

In organization mode:

- The app never starts a local daemon.
- Requests go to the instance through the desktop app's main process. The dashboard page never receives your access or refresh token.
- The instance must run in `team` mode. Otherwise the workspace screen shows **Workspace unavailable**.

## Where your login is stored

The app remembers which workspace you chose, not your credentials. The login lives in the OS keychain under the service `signet-login`, with the instance address as the account. If the keychain is unavailable, Signet uses a protected login file instead.

Signet Desktop and `signet login` share this login. Signing in or out in one affects the other. Connector keys are separate and are revoked separately.

The `signet://auth/complete` link only brings the app to the front. It never carries a token or code, and it does not sign you in. The app finishes sign-in by checking with the instance after you approve the device.

## Session status

The workspace screen shows your organization name and when your session expires, with the time zone. When you are signed in, **Open organization dashboard** is the main action and **Sign out** is next to it.

| Status | What to do |
| --- | --- |
| Sign in to your organization | Choose **Sign in through your browser**. |
| Approve this device | Approve the code in your browser. |
| Session expired | Choose **Sign in again**. |
| Instance unreachable | Restore the connection, then choose **Retry connection**. |
| Access not permitted (403) | If the message names the missing access, get it. If it only says "Signed in, but not permitted (403)", ask an administrator what you need. Then choose **Retry connection**. |
| Workspace unavailable | Check the instance URL and that the instance runs in `team` mode. |

When the expiry time shown is no longer confirmed by the instance, it is labeled **Last session expiry**. A network failure never switches you to local mode silently.

**Sign out** revokes the session and removes the shared CLI and desktop login. If the instance does not confirm the revocation, sign-out fails and keeps the login so you can try again. If an administrator already revoked your session, sign in again.

## Return to local memory

Open **Workspaces…**, select **Local**, and choose **Use workspace**. The app reopens on your local dashboard. This does not copy organization memory to your machine, and it does not sign you out of the organization.
