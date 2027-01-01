# Send to Kindle with Google Apps Script

Pouch turns one saved article or a selection into an EPUB. A script in your Google account sends the book through Gmail to your Kindle. You need a desktop browser, a Gmail account and a Send-to-Kindle email address. No desktop helper or separate OAuth client is required.

Already sending from another browser or a test profile? [Connect another profile to the same script](#connect-another-browser-profile).

## What we tested

- **Opera on Windows:** A manual test with a real Gmail account confirmed setup and EPUB delivery to Kindle through Apps Script.
- **Chrome, Opera and Firefox on Linux:** Tests with simulated Google services covered single articles, collections, embedded pictures and EPUB uploads up to 25,000,000 bytes. We also checked both Kindle buttons before setup, while connected and after disconnecting.

This method is still experimental. The maximum size Google will accept in practice and how pictures appear on a physical Kindle still need verification.

## Install or update Pouch

If Pouch already offers **Google Apps Script**, skip to [step 1](#1-approve-your-gmail-address-on-amazon). Otherwise, open [GitHub Releases](https://github.com/zakius/pouch/releases/latest) and expand **Assets**.

- **Updating an unpacked Chromium copy:** Download `pouch-chromium-<version>.zip`. Keep the same browser profile and extension folder. Back up the folder, replace its contents with the extracted files and click **Reload** on the Pouch card. Removing the extension can erase local articles and settings.
- **New installation in Opera, Chrome or Edge:** Download `pouch-chromium-<version>.zip` and extract it to a permanent folder. Open `opera://extensions`, `chrome://extensions` or `edge://extensions`. Enable **Developer mode**, click **Load unpacked** and select the folder containing `manifest.json`.
- **Firefox:** Download the signed `.xpi` file. Open `about:addons`, click the gear, choose **Install Add-on From File…** and select the downloaded file. For an unsigned pull request build, follow the [temporary installation instructions](../../README.md#send-to-kindle-with-google-apps-script).

## 1. Approve your Gmail address on Amazon

1. Sign in to [Send to Kindle](https://www.amazon.com/sendtokindle/email) with the Amazon account used on your Kindle.
2. Find your device’s **Send-to-Kindle E-Mail** address. Copy the full address ending in `@kindle.com` for step 5.
3. Go to **Manage Your Content and Devices → Preferences → Personal Document Settings**.
4. Under **Approved Personal Document E-mail List**, add the Gmail address you will send from. If it is already listed, leave it in place.

## 2. Open the setup files in Pouch

**Already connected to the Windows helper?** Pouch allows one connection per profile. To keep it while testing, use a separate browser profile. To switch in place, click **Disconnect** under **Send to Kindle** before choosing **Google Apps Script**. This removes the helper’s saved tokens and requests revocation of its Google access.

1. Click the Pouch toolbar icon, then the **Settings** gear.
2. In a fresh profile, choose **Service → Browser Bookmarks** and click **Save Settings**. If your current service already keeps local article copies, keep it. Switching accounts can delete those copies.
3. Scroll to **Send to Kindle**. If you see **Delivery method**, choose **Google Apps Script**.
4. Expand **Set up Google Apps Script**. Keep this tab open. The two file links open plain text for your installed version of Pouch.

## 3. Create your Google project

1. Open [Google Apps Script](https://script.google.com/home) in a second tab. Check that the signed-in account matches the Gmail address you approved on Amazon.
2. Click **New project**. Click the project name, rename it `Pouch Kindle` and keep the project private.
3. In Pouch, open **Code.gs**. Copy the entire [script](Code.gs).
4. In the Google editor, select `Code.gs`, replace all the sample code with the copied text and save.

## 4. Enable Gmail in the project

1. In Apps Script, click the **Project Settings** gear on the left.
2. Enable **Show "appsscript.json" manifest file in editor**.
3. Return to **Editor** and select `appsscript.json`.
4. In Pouch, open **this manifest**. Copy the entire [manifest](appsscript.json), replace the contents of `appsscript.json` in Google and save.

This enables the advanced Gmail service. Keep the default Google Cloud project that Apps Script creates. If you chose a standard Cloud project, [enable the Gmail API separately](https://developers.google.com/apps-script/guides/services/advanced#step_2_enable_the_google_cloud_api).

## 5. Add your Kindle address and profile key

1. In Pouch, click **Generate key** once. Leave the tab open until you connect. Clicking again replaces the key.
2. In Apps Script, go to **Project Settings → Script Properties**.
3. Click **Add script property** for each row below. Use the exact name and value from your browser for the second row.

   | Property | Value |
   | --- | --- |
   | `KINDLE_ADDRESS` | Your `@kindle.com` address from step 1 |
   | **Script property name** from Pouch (for example, `POUCH_8d90acb41f05`) | The 64-character **Profile key** from Pouch |

4. Click **Save script properties**. Keep the key private. Never put it in a URL, source file or screenshot.

## 6. Deploy the script as a web app

1. In Apps Script, click **Deploy → New deployment**.
2. Click the gear next to **Select type** and choose **Web app**.
3. Set **Execute as** to **Me** and **Who has access** to **Anyone**. Pouch sends signed requests without signing in to Google. Some managed Workspace accounts block this option.
4. Click **Deploy**, then **Authorize access** if prompted. Select the Gmail account from step 1.
5. If Google shows an unverified app warning, check that this is your own `Pouch Kindle` project and review the code. Continue only if you trust it. The script needs permission to see your email address (`userinfo.email`) and send email (`gmail.send`). Stop if the account or permissions differ.
6. Under **Web app**, copy the **URL**. It should look like `https://script.google.com/macros/s/…/exec`. The deployment ID and the test URL ending in `/dev` will not work.

Anyone can reach the web app URL. Only requests signed with a profile key can send a book. Keep editor access to yourself.

## 7. Connect Pouch

1. Return to the Pouch settings tab and paste the URL into **Web app URL**. Use only your own deployment: it receives the entire EPUB and file name.
2. Click **Connect Apps Script**. Allow access to `script.google.com` for uploads and `script.googleusercontent.com` for replies.
3. Check that **Connected as** shows your approved Gmail address followed by **→** and your Kindle address. The setup fields disappear. Connecting sends no email.

## 8. Send your first book

1. Open a short article with a picture. Click the Pouch icon, then **+** to save it. Look for **EPUB** and **Kindle** beside the article.
2. Click **Kindle** beside the saved article. Keep Pouch open while it prepares the book.
3. If a Pouch tab lists new image sites, choose **Allow and send** and approve the sites in your browser. **Skip sites and send** leaves out pictures from those sites for this book. **Cancel** sends nothing. [How Pouch handles pictures](../README.md#pictures-in-kindle-books).
4. When Pouch says **Gmail accepted the EPUB**, open Gmail **Sent** and look for **Pouch EPUB** addressed to your Kindle. Amazon processes the attachment separately. Check for any confirmation request from Amazon, then sync your Kindle and open the book to check the text and pictures.
5. To try a collection, save two more articles. Click **Select articles**, check all three and click **Send to Kindle (3)**. Open the new book on your Kindle and check the table of contents and chapters.

Sending keeps the articles in Pouch. Without a Kindle connection, **Kindle** and **Send to Kindle (n)** stay hidden. **EPUB** and **Download EPUB (n)** remain available for local copies and save a file without sending mail or fetching pictures.

| Before setup or after disconnecting | Connected to Kindle |
| --- | --- |
| ![Saved article with the EPUB button](images/list-local.png) | ![Saved article with EPUB and Kindle buttons](images/list-connected.png) |
| ![Three selected articles with Download EPUB](images/collection-local.png) | ![Three selected articles with Download EPUB and Send to Kindle](images/collection-connected.png) |

## Connect another browser profile

Use the **same project and web app URL** with a **new key for each profile**. This also works when moving from a test profile to your usual one.

1. In the new profile, [install or update Pouch](#install-or-update-pouch) if needed. Follow [step 2](#2-open-the-setup-files-in-pouch) and click **Generate key**.
2. In your existing `Pouch Kindle` project, open **Project Settings → Script Properties**. Add just the new **Script property name** and **Profile key** as one more row. Keep `KINDLE_ADDRESS`, other profiles’ keys and `RECENT_REQUESTS` intact. Save the properties.
3. Find the existing URL under **Deploy → Manage deployments → Web app → URL**. Property changes take effect without redeploying or authorizing Google again.
4. [Connect Pouch](#7-connect-pouch) in the new profile and send a test article. Local copies and keys do not sync between profiles.

## Troubleshooting

| What you see | What to check |
| --- | --- |
| **Generate key** is disabled | Save a service that keeps local article copies. Use **Browser Bookmarks** in a fresh profile to test. |
| **Cannot verify Apps Script** | Check the `/exec` URL, **Anyone** access, both project files, authorization and the two properties from step 5. Check your computer’s clock: signed requests expire after two minutes. |
| **Kindle** is missing | Check **Connected as** for the current Pouch account. If prompted, click **Allow Apps Script access**. Try a newly saved article that has an **EPUB** button. If the browser lost the local key, disconnect and pair again with a fresh key. |
| **Delivery status unknown** | **Check Gmail Sent before clicking again.** The message may already be on its way. Each click creates a new request. |
| Gmail shows the message but the book is missing | Check the recipient, Amazon’s approved sender list and any email from Amazon about verification or conversion. |
| A large collection fails | Check **Sent**, then try fewer articles. Pouch caps the EPUB at 25,000,000 bytes. Base64 increases the upload size. Google quotas, memory, network speed and the 25-second timeout per request can lower the practical limit. |

## Updates, access and privacy

- **Update the script:** Replace both files with the copies supplied by Pouch. Choose **Deploy → Manage deployments → Edit → New version → Deploy**. Review any permission changes. Updating in place keeps the same URL.
- **Disconnect one profile:** Click **Disconnect** in Pouch. This removes the local key and asks the script to delete the matching property. If offline or if you lose access to a browser, delete that profile’s `POUCH_…` property manually. Other profiles keep working. Disconnect before changing either address and generate a fresh key when reconnecting.
- **Stop all access:** Archive the deployments and remove the script’s authorization in your [Google Account](https://myaccount.google.com/connections).

Google and Amazon process the email and attachment. Pouch verifies the script’s signed reply and checks the account and recipient before uploading. The script sends only to `KINDLE_ADDRESS`. It keeps recent request IDs and expiry times in `RECENT_REQUESTS` to reject repeat uploads. It does not save articles to Drive or log request bodies. Someone with the URL can still consume script execution quota.

The browser stores the URL, property name, addresses, Pouch account and pairing identifier locally. It keeps a non-exportable signing key in IndexedDB and receives no Google OAuth tokens. Protect access to your browser profile and the script editor.
