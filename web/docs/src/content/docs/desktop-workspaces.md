---
title: "Desktop workspaces"
description: "Switch Signet Desktop between personal local memory and an organization instance."
---

Signet Desktop opens your local workspace by default. A personal workspace needs no account or sign-in.

If you turned your local workspace into an organization, even one just for yourself, the tray can show **Signed out: run signet login on this machine**. Sign in so the tray, **Quick Capture**, and **Search Memories** can use it:

```bash
signet login --url http://127.0.0.1:3850
```

## Connect to your organization

You need the URL of your [organization](/organization/) instance. A remote instance must use HTTPS.

1. Open the Signet tray menu and choose **Workspaces…**.
2. Select **Organization**, enter the **Instance URL**, and choose **Use workspace**. The app reopens in organization mode.
3. Choose **Sign in through your browser**. Check that the code on the workspace screen matches the code in your browser, then approve the device.
4. Return to Signet and choose **Open organization dashboard**.

In organization mode, the tray has no **Quick Capture** or **Search Memories**. To create API keys or invitations, use the dashboard in a browser or the CLI.

## Session status

The workspace screen shows your organization name and when your session expires.

| Status | What to do |
| --- | --- |
| Sign in to your organization | Choose **Sign in through your browser**. |
| Approve this device | Approve the code in your browser. |
| Session expired | Choose **Sign in again**. |
| Instance unreachable | Restore the connection, then choose **Retry connection**. |
| Access not permitted (403) | Ask an administrator for access, then choose **Retry connection**. |
| Workspace unavailable | Check that the URL is your organization's instance. |

## Sign out

**Sign out** on the workspace screen ends the session. Signet Desktop and `signet login` share one login for each instance, so signing in or out in one affects the other. The login is kept in the OS keychain or, if that is unavailable, in a protected file.

Connector keys are separate and are revoked separately.

## Return to local memory

Open **Workspaces…**, select **Local**, and choose **Use workspace**. The app reopens on your local dashboard. This does not copy organization memory to your machine, and it does not sign you out of the organization.
