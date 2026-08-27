# GHL Webhook Test Server

A minimal Node.js + Express server for testing a GoHighLevel (GHL) Voice AI
Custom Action webhook. When a caller asks about today's schedule, it looks
up today's classes from Mindbody and responds with a short, natural-sounding
summary for GHL to read back to the caller.

## Endpoints

- `POST /webhooks/ghl-schedule-query` — reads `userQuery` and `date` from
  the body. If `date` is "today" (or missing), fetches today's classes from
  Mindbody and responds with `{ "response": "<spoken summary>" }`. Any other
  date phrase isn't handled yet and gets a placeholder response. Mindbody
  failures are caught and return a friendly fallback response instead of
  an error.
- `GET /health` — returns `{ "status": "ok" }`.

## Running locally

1. Install dependencies:

   ```
   npm install
   ```

2. Set up your environment variables:

   ```
   cp .env.example .env
   ```

   Then fill in `MINDBODY_API_KEY`, `MINDBODY_STAFF_USERNAME`, and
   `MINDBODY_STAFF_PASSWORD` in `.env`. The server fetches and caches its
   own Mindbody access token automatically using those staff credentials.
   The server will refuse to start if either is missing.

3. Start the server:

   ```
   npm start
   ```

   You should see:

   ```
   GHL webhook test server listening on http://localhost:3000
   ```

4. Confirm it's alive:

   ```
   curl http://localhost:3000/health
   ```

## Exposing it to GoHighLevel via ngrok

GHL needs a public URL to send the webhook to, so we use ngrok to tunnel
into your local port 3000.

1. In a separate terminal, run:

   ```
   ngrok http 3000
   ```

2. ngrok will print a public HTTPS URL, e.g.:

   ```
   Forwarding   https://abcd1234.ngrok-free.app -> http://localhost:3000
   ```

3. In your GoHighLevel Voice AI Custom Action configuration, set the
   webhook URL to:

   ```
   https://abcd1234.ngrok-free.app/webhooks/ghl-schedule-query
   ```

   (Use your own ngrok URL — it changes each time you restart ngrok unless
   you have a paid/reserved domain.)

4. Trigger the Custom Action from GHL (e.g. by asking the Voice AI about
   the schedule during a test call). Watch your `npm start` terminal —
   you should see the full payload printed under
   `--- GHL Custom Action received ---`, followed by the spoken summary
   that gets sent back.

## Notes

- Copy `.env.example` to `.env` and fill in your Mindbody credentials
  before starting the server — it will exit immediately if they're
  missing.
- No signature verification or database is implemented yet.
- Only "today" is currently handled for the `date` field — other phrasing
  (e.g. "tomorrow", "next Tuesday") will be added later.
