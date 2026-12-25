---
title: "Desktop workspaces"
description: "Switch Signet Desktop between personal local memory and an organization instance."
---

Signet Desktop opens your local workspace by default. Local mode needs no account or browser sign-in.

If your local workspace is a claimed single-user or team instance, sign in on this machine so the tray, **Quick Capture**, and **Search Memories** can use it:

```bash
signet login --url http://127.0.0.1:3850
```

Until you do, the tray shows **Signed out: run signet login on this machine**.

## Connect to your organization

1. Open the Signet tray menu and choose **Workspaces…**.
2. Select **Organization**, enter your instance's HTTPS URL, and choose **Use workspace**. The app reopens in organization mode.
3. Choose **Sign in through your browser**. Check that the code on the workspace screen matches the code in your browser, then approve the device.
4. Return to Signet and choose **Open organization dashboard**.

The instance must run in `team` mode. In organization mode, the app never starts a local daemon.

## Where your login is stored

Your login is stored in the OS keychain under the service `signet-login`. If the keychain is unavailable, Signet uses a protected login file instead.

Signet Desktop and `signet login` share this login, so signing in or out in one affects the other. Connector keys are separate and are revoked separately.

## Session status

The workspace screen shows your organization name and when your session expires.

| Status | What to do |
| --- | --- |
| Sign in to your organization | Choose **Sign in through your browser**. |
| Approve this device | Approve the code in your browser. |
| Session expired | Choose **Sign in again**. |
| Instance unreachable | Restore the connection, then choose **Retry connection**. |
| Access not permitted (403) | Get the access the message names, or ask an administrator what you need. Then choose **Retry connection**. |
| Workspace unavailable | Check the instance URL and that the instance runs in `team` mode. |

A network failure never switches you to local mode.

**Sign out** revokes the session and removes the shared CLI and desktop login. If the instance can't confirm it, you stay signed in and can try again.

## Return to local memory

Open **Workspaces…**, select **Local**, and choose **Use workspace**. The app reopens on your local dashboard. This does not copy organization memory to your machine, and it does not sign you out of the organization.
