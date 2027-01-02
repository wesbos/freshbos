# Two-factor sign-in and passkeys

Each team member can protect their own sign-in in two ways:

- **Two-factor authentication** asks for a code from an authenticator app after the password.
- **Passkeys** let you sign in with your fingerprint, face or device PIN instead of a password.

Both belong to your login, so they work in every business you belong to. FreshBooks offers two-factor codes by email. BosBooks uses an authenticator app and passkeys instead.

## Two-factor authentication

### Turn it on

1. Open the account menu (your name, bottom left) and choose **Your account**.
2. Under **Two-factor authentication**, enter your password and click **Set up**.
3. Scan the QR code with an authenticator app such as 1Password, Google Authenticator or Authy. You can also type the key shown under the code.
4. Enter the 6-digit code the app shows and click **Turn on**.
5. Save the **backup codes** somewhere safe. Each one signs you in once if you lose your phone. They aren't shown again.

From then on, signing in with your password also asks for a code. **Don't ask again on this device for 30 days** skips the code on that browser for 30 days.

### Backup codes and turning it off

In the same place, enter your password and a code from the app (or a backup code):

- **New backup codes** replaces all your backup codes with new ones.
- **Turn off** stops asking for a code.

After 10 wrong codes in 15 minutes, codes are refused for 15 minutes.

## Passkeys

A passkey lives on your phone, laptop, security key or password manager, such as iCloud Keychain, Google Password Manager, 1Password or Bitwarden. Unlocking it with your fingerprint, face or PIN proves it's you, so a passkey sign-in doesn't also ask for a two-factor code. Password sign-in still asks for one.

### Add a passkey

1. Open the account menu and choose **Your account**, or open **My Account** (**My Account →** in that window, or go to `/account`).
2. Under **Passkeys**, type a name you'll recognize, such as "Work laptop", and click **Add a passkey**.
3. Enter your password, and a two-factor code if two-factor is on, then click **Continue**.
4. Follow your browser's prompt.

If you signed up through single sign-on and have no password, you can add a passkey within 10 minutes of signing in.

### Sign in with a passkey

On the sign-in page, click **Sign in with a passkey**. In browsers that support it, your passkeys also appear in the suggestions under **Email or username**.

You get the same role and permissions as with your password. If you're no longer an active member of any business, the passkey doesn't sign you in.

### Rename or remove a passkey

Each passkey under **Passkeys**, in **Your account** and in **My Account**, has **Rename** and **Remove** buttons. Removing a passkey asks you to confirm. Also delete it from the device or password manager. You can remove your last passkey and keep signing in with your password.

### Where passkeys work

Passkeys aren't available in the public demo.

A passkey belongs to the address you added it on. A passkey made on `books.example.com` doesn't work on your `*.workers.dev` address, and one made on `localhost` works only on `localhost`. If you move BosBooks to a new domain, add your passkeys again there.

Backups don't include passkeys. After a restore, add your passkeys again.

## Audit log

**Reports → Audit Log** records these changes:

- turning two-factor on or off, and new backup codes
- wrong codes and lockouts
- passkeys added, renamed or removed
- each sign-in, and whether it used a two-factor code, a backup code or a passkey

## For developers

Both use [Better Auth](https://www.better-auth.com/) running in the directory Durable Object: its `two-factor` plugin and the official [`@better-auth/passkey`](https://www.better-auth.com/docs/plugins/passkey) plugin. The relying party ID is the host the page is served from. The endpoints are listed in [API architecture](api-architecture.md#sign-in-endpoints).
