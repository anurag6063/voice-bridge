# Relay Vobiz (+91) + Gemini Live Voice Bridge

This Node.js server bridges real incoming cellular calls (forwarded by your Indian SIM when Relay declines a call) from **Vobiz Audio Streams** (`audio/x-l16` PCM) into the **Gemini Live API** (`16kHz PCM` in / `24kHz PCM` out) so Gemini answers and speaks directly with callers.

## Best Low-Hassle, Secure Hosting Options

1. **Google Cloud Run (`asia-south1` Mumbai) — Best for India latency & security**
   - Deploy from the `voice-bridge` folder with the included `Dockerfile`:
     ```bash
     cd voice-bridge
     gcloud run deploy relay-voice-bridge \
       --source . \
       --region asia-south1 \
       --allow-unauthenticated \
       --min-instances 0 \
       --timeout 3600 \
       --set-env-vars GEMINI_API_KEY=your_key_here,RELAY_OWNER_NAME=YourName
     ```
   - Gives an automatic HTTPS/WSS URL, keeps traffic in Mumbai (`asia-south1`), and supports WebSockets cleanly. Set `--min-instances 1` if you want zero cold-start delay on the first call.

2. **Railway — Easiest UI-only deploy**
   - Push this repo to GitHub (never commit `.env`), create a New Project in Railway, set the service **Root Directory** to `voice-bridge`, add `GEMINI_API_KEY` and `RELAY_OWNER_NAME` in **Variables**, and generate a public domain.

3. **Render (Paid Starter) — Avoid Free tier for live calls**
   - Render's Free tier sleeps after 15 minutes and takes ~50s to wake up, which is too slow for an incoming ring. Use Cloud Run or Railway instead unless you use a paid always-on Render instance.

## Configure Vobiz & Relay
1. In your **Vobiz Dashboard**, set your `+91` number's **Voice Answer URL** (`HTTP POST`) to:
   `https://<your-bridge-domain>/vobiz/inbound`
2. In the **Relay Android App > Profile & Setup**:
   - Select **Forward to AI Voice Bridge**
   - Enter your **Vobiz `+91` number**
   - Enter `https://<your-bridge-domain>/relay/preflight` and tap **Test**
   - Choose **India · Airtel / Vi / BSNL** (`**67*<number>#`) or **India · Reliance Jio** (`*405*<number>#`) and activate Busy Forwarding (or set it in **Phone App > Settings > Call Forwarding > When busy**).