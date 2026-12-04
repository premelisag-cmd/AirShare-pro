# AirShare Pro
**Share Anything. Anywhere. Without Internet.**

Send files directly between phones and laptops over the same Wi-Fi or a phone hotspot. No cloud, no CDN, no internet needed once installed.

## 1. How it works (architecture)

```
 Device A (browser)                         Device B (browser)
      |   WebSocket (tiny JSON: code, SDP, ICE)    |
      +----------------> Node.js server <---------+     <- signaling only
      |                                            |
      +======== WebRTC DataChannel (DTLS) =========+     <- the file bytes go here
```

- `server.js` does two jobs: serves the website, and introduces the two devices to each other (rooms + signaling). **File bytes never touch it.**
- The browsers then open a direct, DTLS-encrypted WebRTC DataChannel. No STUN/TURN servers are used (`iceServers: []`), so it works fully on a local network.
- Files are cut into chunks (default 64 KB), sent in order, and rebuilt on the other side. Sending pauses when `bufferedAmount` gets high and resumes on `bufferedamountlow`, so memory stays safe.
- Received chunks are folded into a `Blob` every 32 MB so the browser can keep big files on disk instead of in RAM.

### Protocol (DataChannel)
| Message | Meaning |
|---|---|
| `{t:'hello', name}` | device name |
| `{t:'meta', id, name, size, mime, chunk}` | a file is starting |
| *binary frames* | the file's chunks, in order |
| `{t:'end', id}` | sender finished |
| `{t:'done', id}` / `{t:'error', id}` | receiver confirms / reports a problem |
| `{t:'cancel', id}` | either side stops a file |

### Security
- Room code: 6 random characters (about 1 billion combinations), max 2 devices per room.
- A device that guesses wrongly 10 times in a minute is blocked for the rest of that minute.
- Server rejects non-JSON, oversized (>64 KB) and unknown messages. Receiver validates file metadata, sanitizes filenames, rejects extra data, and never trusts file names as HTML.
- Duplicate names become `photo (1).jpg`, `photo (2).jpg`, and so on.
- Anyone on your Wi-Fi who can open the page *and* knows the code can join, so share the code only with the person you are sending to.

## 2. Install the software
1. Install **Node.js 18 or newer** (LTS) from https://nodejs.org (do this once, while you still have internet).
2. Check it: open a terminal and run `node -v`.

## 3. Install and start
```bash
cd AirShare-Pro
npm install        # downloads 'ws' and the QR library into node_modules (needs internet once)
npm start
```
The terminal prints addresses like `http://192.168.1.23:3000`. After `npm install`, **no internet is needed any more.**

## 4. Connect a phone and a laptop
1. Put both on the same Wi-Fi, **or** turn on the phone's hotspot and connect the laptop to it. (A laptop hotspot also works.)
2. Run `npm start` on the laptop. Open the "Other devices" address in the laptop browser.
3. Laptop: **Connect → Create room**. A code and QR appear.
4. Phone: scan the QR with the camera app (opens the link and joins automatically), or open the same address and type the code under **Join a room**.
5. Both show **Connected**.

## 5. Test a real transfer without internet
1. Turn off mobile data on the phone, or use a hotspot that has no internet.
2. Connect as above, open **Transfer**, drop or choose files, and watch progress, speed (MB/s) and time left.
3. On the other device, tap **Download** next to the received file. Try a large video and compare file sizes.

## 6. Limits you should know
- **HTTP on the LAN is fine for transfers.** Browsers only enable service workers/PWA install and `navigator.clipboard` on HTTPS or `localhost`; the app falls back where it can.
- Some routers use **AP/client isolation** (common on guest Wi-Fi), which blocks device-to-device traffic. Use a phone hotspot or turn isolation off.
- Browsers hide local IPs behind `.local` names; AirShare swaps in the IP the server saw. If a link still fails, check firewalls (Windows may ask to allow Node.js: choose **Private networks**).
- Keep the browser tab open and the screen on while transferring. iOS pauses background tabs.
- Received files are held by the browser until you close the tab. Download them before leaving. Very large files depend on the phone's free storage.

## 7. Troubleshooting
| Problem | Fix |
|---|---|
| Phone cannot open the address | Same Wi-Fi? Allow Node.js in the firewall. Try the other IP printed in the terminal. |
| "Room not found or already full" | Check the code. Only 2 devices per room. Wait a minute if you got blocked. |
| Stuck on "Connecting…" | AP isolation, VPN, or firewall. Try a phone hotspot. Turn off VPN on both devices. |
| "Link failed" toast | Same as above; then press **Reconnect** on the Connect tab. |
| `npm install` fails | Check `node -v` is 18+. Check internet during install. |
| QR missing | Run `npm install` again (it loads `/vendor/qrcode.js` from `node_modules`). |
| Port 3000 in use | `PORT=4000 npm start` (Windows PowerShell: `$env:PORT=4000; npm start`). |

Use the browser console (F12) to see errors. On Android Chrome, use `chrome://inspect`.

## 8. Project layout
```
AirShare-Pro/
  server.js         static server + room/signaling
  package.json
  README.md
  public/
    index.html  style.css  app.js
    manifest.json  service-worker.js
    assets/logo.svg  assets/icons/icon.svg
```

## 9. Where to add future features
- **Pause/resume, SHA-256, folder transfer:** extend the `meta`/`end` messages in `app.js` (the protocol is already JSON-tagged).
- **More than 2 devices:** change the room size in `server.js` and keep one `RTCPeerConnection` per peer in `app.js`.
- **Streaming straight to disk:** use `showSaveFilePicker()` on desktop Chrome inside `onChunk`.
