# Send to Kindle with Pouch

These instructions cover the Windows helper. To send from Firefox or Chromium without installing a helper, follow the [step-by-step Google Apps Script guide](https://github.com/zakius/pouch/blob/main/kindle/apps-script/README.md). An existing Windows connection stays in place until you disconnect it. To try the script without changing that connection, use another browser profile and save a test article there.

Manual tests of the Windows helper in Opera confirmed delivery of single articles and collections, Polish characters on Kindle and sending after a browser restart without signing in again.

Use the Chromium build of Pouch in a current version of **Opera on Windows x64**, a Gmail account and one `@kindle.com` address. Setup is per Windows user. One browser profile and one saved Pouch account can be connected at a time.

## 1. Prepare Google and Amazon

1. Sign in with the Gmail account you want to send from. Create a dedicated project in [Google Cloud](https://console.cloud.google.com/) and enable the [Gmail API](https://console.cloud.google.com/apis/library/gmail.googleapis.com) in that project.
2. For your own account, use [Google Auth Platform’s Personal mode](https://console.cloud.google.com/auth/overview/personal) and choose **Desktop app**. Only the project creator can sign in. Google makes this audience choice permanent. If using **External → Testing** instead, add the sender as a test user under **Audience**. With Gmail access, test authorizations [expire after seven days](https://support.google.com/cloud/answer/15549945?hl=en).
3. Under [Clients](https://console.cloud.google.com/auth/clients), create a **Desktop app** OAuth client if you have not created one during setup. Download its JSON file when offered. Keep it private, outside the extension folder and source tree. No API key, Gmail password, app password or manually configured redirect URL is needed.
4. If asked to configure **Data Access**, use only `https://www.googleapis.com/auth/gmail.send` and `https://www.googleapis.com/auth/userinfo.email`. These let the helper send mail and identify the verified sender. They grant no inbox read access. A managed Google Workspace account may require administrator approval.
5. In [Amazon Send to Kindle](https://www.amazon.com/sendtokindle/email), find your device’s **Send-to-Kindle E-Mail** address. In **Manage Your Content and Devices → Preferences → Personal Document Settings**, add the Gmail sender to the **Approved Personal Document E-mail List**.

## 2. Install the helper and load Pouch

1. Download `pouch-kindle-windows-x64-<version>.zip` from [GitHub Releases](https://github.com/zakius/pouch/releases/latest) and extract it into a permanent folder. It includes the unsigned `PouchKindle.exe`. Keep this copy for uninstalling. No Go installation or administrator privileges are required to run it. To verify the download, compare the result of `Get-FileHash .\PouchKindle.exe -Algorithm SHA256` in PowerShell with the `PouchKindle.exe` entry in that release’s `SHA256SUMS`.
2. Open PowerShell in the extracted folder. Substitute the full path to your Google client JSON:

   ```powershell
   .\PouchKindle.exe install "C:\Users\YourName\Downloads\client_secret_example.json"
   ```

3. In `opera://extensions`, turn on **Developer mode**, choose **Load unpacked** and select the extracted `pouch` folder containing `manifest.json`. Leave Developer mode on. The ID must be `hekmnhcdhmakfhnjhklpopfbaecdhkga`. Use a separate Opera profile if you already use another build. Quick Actions is optional.
4. Open Pouch’s gear icon. Select **Browser Bookmarks** and **Save Settings** for a local setup. Pouch can also use existing local copies for LinkAce and Linkwarden; both integrations are experimental and have not been tested with live servers. Switching Pouch accounts can clear stored article copies.
5. Under **Send to Kindle**, select **Windows helper** as the delivery method. Choose **Enable Windows helper** and allow communication with native applications. If **Reload Pouch** appears, save any other changes, click it and reopen Settings. Opera can require a new background worker before the permission takes effect.
6. Enter your Kindle address, choose **Connect Gmail**, and complete Google sign-in in your default browser within three minutes. Return to Settings and check that **Connected as** shows the exact address approved by Amazon. Connecting sends no email.

## 3. Send an EPUB

Save a readable article from its open tab with `Alt+Shift+S` or the popup’s **+** button. Pouch shows **EPUB** and **Kindle** next to articles with local copies. Existing bookmarks and links saved without a readable copy may lack these actions.

- Click **Kindle** to send one article.
- For one book with multiple chapters, choose **Select articles**, check the articles and click **Send to Kindle (n)**. If a copy disappears, Pouch removes it from the selection and sends nothing. Review the remaining selection before trying again.
- **EPUB** and **Download EPUB (n)** still download locally without fetching pictures. Sending leaves the saved articles in place. The maximum EPUB size is 25,000,000 bytes.

### Pictures in Kindle books

Pouch embeds pictures from the saved article in the attachment. Existing copies work if they still contain the image or its URL. When a picture needs access to a new site, Pouch opens a tab with the selected article or collection. Choose **Allow and send** and approve the listed sites in Opera. Subsequent sends from approved sites take one click. **Skip sites and send** skips the listed sites for this book. **Cancel** or denying Opera’s prompt sends nothing.

Pouch fetches pictures over HTTPS during preparation, without cookies, a referrer or redirects. Image hosts can see your IP address and the requested image URL. Saving backend settings or disconnecting Gmail releases optional site permissions that the backend does not need. You can also review site access in `opera://extensions`.

Pouch converts JPEG, PNG, GIF, WebP and AVIF pictures to static JPEGs up to 1,600 pixels on the longest side. It tries up to 60 distinct images per book, with limits of 5 MB per source, 40 MB of downloads and 20 MB of converted images. Pictures that require sign-in, take too long, exceed a limit or fail to load keep a link or alternative text where available. If the attachment is still too large, Pouch rebuilds it without pictures before checking the size again.

Keep the popup or Pouch tab open while it prepares the book. Once the background worker has the EPUB, it can finish with the popup or tab closed and request a browser notification. **Gmail accepted the EPUB** means Gmail accepted the email. Amazon processes it separately and may request confirmation or reject a document. Check Gmail **Sent**, Amazon’s sender list and any response from Amazon if the book does not arrive. If the result is unknown, check **Sent** before sending again. Pouch never automatically retries an upload.

## Disconnect, update or uninstall

- To update the extension in place, replace the contents of the same unpacked `pouch` folder and click **Reload** for Pouch in `opera://extensions`. Keep the same profile and extension ID to retain your saved copies and Gmail connection.
- To change the sender, recipient or Pouch account, click **Disconnect** in Settings first. This clears the local connection, removes the helper’s stored tokens, requests revocation at Google and releases the optional browser permission. If revocation fails or the original browser profile is gone, remove access in [your Google Account](https://myaccount.google.com/connections).
- If permission was revoked, enable the helper again. If the helper is missing, reinstall it with the original client JSON, reopen Settings and disconnect any stale connection. If Google access expired, disconnect and reconnect.
- To update just the helper, download `PouchKindle.exe` from the release and run `install` again with the same OAuth client. To remove it, disconnect first, then run this command from the **extracted** folder:

  ```powershell
  .\PouchKindle.exe uninstall
  ```

  This removes the installed executable, native host manifest and registry key. Remove the extension separately in Opera if desired. Uninstalling alone cannot revoke Google access or delete previously sent mail.

## Where the data goes

Opera starts the helper on demand via Native Messaging. The helper is installed in `%LOCALAPPDATA%\PouchKindle`; its manifest permits only the Pouch extension ID above. It uses a temporary `127.0.0.1` callback, a random state and PKCE for sign-in. Windows DPAPI protects the client configuration and OAuth tokens under `HKCU\Software\Google\Chrome\NativeMessagingHosts\com.mbiniek.pouch.kindle`. The original downloaded JSON remains your responsibility.

The extension keeps the two addresses, a pairing ID and a Pouch account identifier in local browser storage. OAuth tokens stay with the helper. When you send, the helper uploads a single EPUB attachment directly to Gmail for delivery to Amazon. There is no Pouch relay or persistent background service.
