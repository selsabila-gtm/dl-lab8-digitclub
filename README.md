# Digit Club

A shared handwritten-digit collector for the CNN lab. Contributors choose a digit, upload a photo or draw on the pad, and submit it. The leaderboard and personal totals refresh every four seconds.

## Run locally

Install Node.js 24 or later. From the project folder, run these PowerShell commands.

```powershell
$env:ADMIN_KEY = [guid]::NewGuid().ToString("N") + [guid]::NewGuid().ToString("N")
$env:ADMIN_KEY
npm start
```

Open [http://localhost:3000](http://localhost:3000). Save the administrator key privately if you want to reuse it. There are no npm dependencies.

## Host on Railway

1. Push this project to a GitHub repository. Create a Railway project and choose **Deploy from GitHub repo**. Railway uses the included Dockerfile.
2. Attach a persistent volume to the service and mount it at `/data`. The app automatically uses the volume mount path. Keep one service replica so all contributors share the same SQLite database.
3. Set `ADMIN_KEY` in the service variables to a long random secret. Redeploy after changing variables or adding the volume if Railway prompts you.
4. Open **Settings → Networking → Public Networking** and choose **Generate Domain**. Use the generated HTTPS URL and share it with your group. Before collecting, submit a sample locally to familiarize yourself with the workflow.

[Railway deployment guide](https://docs.railway.com/quick-start) · [Railway volume setup](https://docs.railway.com/volumes)

## Collect images and export

- Choose English, Français, or العربية in the header or the setup popup. Arabic uses a right-to-left layout, and the browser remembers your language choice.
- For the paper-based lab protocol, ask contributors to write on paper and use **Upload photo**. Crop each photo to one digit. Use dark ink, even lighting, and a light background. The drawing pad is available for a separate input method. The manifest records which method each contribution used.
- On the first visit, a popup asks for a nickname, writing hand, and consent to including your contributions in the lab dataset. The browser remembers these details. Choose **Maybe later** to browse first, or **Edit details** to update a saved profile. **Your progress** shows your total and a count for each digit from 0 to 9. Anyone using the exact same nickname shares its totals and leaderboard entry. Capitalization matters, so `Ali` and `ali` are counted separately.
- The suggested digit starts at 0, advances after each successful submission, and returns to 0 after 9. You can choose a different label before submitting a drawing or photo.
- The leaderboard shows the total number of submissions and starts with the top 10 contributors. Choose **See all** to show the complete ranking when there are more than 10.
- Editing your nickname moves samples linked to your current browser profile to the new name. Samples from other browsers and samples collected before this feature keep their recorded nickname.
- Click **Dataset export** at the bottom of the site, enter `ADMIN_KEY`, and click **Download ZIP**. Keep the key with the organizers. Five incorrect guesses within 15 minutes lock exports for that IP address. The first lockout lasts 15 minutes, and subsequent lockouts double up to 24 hours. A correct key resets the lockout history once exports are available again. The history also expires after 24 hours without a new attempt window or lockout.
- In **Dataset export**, enter `ADMIN_KEY` and click **Browse samples**. Browse folders **By digit** or **By nickname**. Click **Delete sample** beside an image to remove just that image. To act on an entire folder, enable **Select all in this folder**, then choose **Export selected** or **Delete selected**. The selection includes every page in the folder. Nickname folders use the exact nickname, including capitalization. Browsing, deleting, and downloading share the same key and lockout.
- The ZIP contains grayscale 28×28 PNGs with light ink on a black background, in folders `0/` through `9/`. The `manifest.json` records the image ID, path, label, nickname, writing hand, consent, source, and UTC timestamp. Older samples may have `null` for writing hand and consent. When merging an older ZIP with a current export, match by the ID in the PNG filename because the folder paths differ.

SQLite stores contributions at `data/digits.sqlite` locally or on the Railway volume in production. Use the ZIP to move the samples into your lab notebook. If your notebook expects input in the [0, 1] range, load the PNGs as grayscale and divide by 255.
