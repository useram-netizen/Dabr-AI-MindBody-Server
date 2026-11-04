// server.js
//
// A minimal Express server used to test a GoHighLevel (GHL) Voice AI
// Custom Action webhook. When a caller asks about the schedule, GHL sends
// a request here with the caller's question and a parsed "date" phrase.
// This server:
//   1. Reads the caller's query + date from the request body
//   2. If the date is "today" (or missing), asks Mindbody for today's
//      class schedule
//   3. Turns that into a short, natural-sounding spoken summary
//   4. Sends that summary back to GHL so the Voice AI can read it to the
//      caller
//
// There is no database and no signature checking yet — this is still a
// test server, just one that now talks to a real schedule.

require("dotenv").config();
const express = require("express");
const { DateTime } = require("luxon");
const chrono = require("chrono-node");

const app = express();

// GHL will send JSON in the request body. This middleware parses that
// JSON body and makes it available to us as `req.body` in our routes.
app.use(express.json());

// The port our server listens on. GHL / ngrok will point at this port.
const PORT = 3000;

// --- Startup env var check --------------------------------------------------
// Mindbody's API requires all three of these to authenticate (the access
// token itself is fetched automatically at request time — see
// getMindbodyAccessToken() below). If any are missing, fail loudly and
// immediately instead of limping along and failing on the first real request.
const { MINDBODY_API_KEY, MINDBODY_STAFF_USERNAME, MINDBODY_STAFF_PASSWORD } =
    process.env;

if (!MINDBODY_API_KEY || !MINDBODY_STAFF_USERNAME || !MINDBODY_STAFF_PASSWORD) {
    console.error(
        "Missing required environment variables. Please set MINDBODY_API_KEY, MINDBODY_STAFF_USERNAME, and MINDBODY_STAFF_PASSWORD (see .env.example).",
    );
    process.exit(1);
}

// Each location can live on a different Mindbody Site ID. Albertson and
// East Meadow share a site; Fresh Meadows is on its own.
const LOCATION_SITE_IDS = {
    Albertson: 5744518,
    "East Meadow": 5756786,
    "Fresh Meadows": 5755023,
};
const DEFAULT_SITE_ID = 5744518;

// If no location is given by the caller, assume they mean this one.
const DEFAULT_LOCATION = "Albertson";

// The full set of valid locations for this client, used when we need to
// tell a caller their requested location wasn't recognized.
const KNOWN_LOCATIONS = ["Albertson", "East Meadow", "Fresh Meadows"];

// Don't let the spoken summary ramble on forever — only mention the
// next few upcoming classes.
const MAX_CLASSES_IN_SUMMARY = 5;

// Mindbody's StartDateTime values have no timezone info, but they
// represent the studio's local time in this zone. Every time we parse
// or generate a date/time for comparison against the schedule, we must
// do it in this zone — not the server's own local timezone.
const STUDIO_TIMEZONE = "America/New_York";

/**
 * Wraps fetch() with basic retry-with-backoff and rate-limit protection.
 * Retries on a thrown error (network failure/timeout) or a 429/5xx
 * response, up to `retries` additional attempts beyond the initial one. On
 * a 429 with a Retry-After header, waits that many seconds instead of the
 * default delay.
 *
 * This is purely additive: on final failure it returns the failed response
 * (or throws the final error) exactly as a plain fetch() would, so all the
 * existing per-item try/catch and !response.ok handling in this file keeps
 * working unchanged on top of it.
 */
async function fetchWithRetry(url, options, retries = 2, delayMs = 1000) {
    for (let attempt = 0; attempt <= retries; attempt++) {
        let response;

        try {
            response = await fetch(url, options);
        } catch (error) {
            if (attempt === retries) {
                throw error;
            }

            console.warn(
                `fetchWithRetry: ${url} threw "${error.message}" — retrying in ${delayMs}ms (attempt ${attempt + 1}/${retries})`,
            );
            await new Promise((resolve) => setTimeout(resolve, delayMs));
            continue;
        }

        const shouldRetry = response.status === 429 || response.status >= 500;

        if (!shouldRetry || attempt === retries) {
            return response;
        }

        let waitMs = delayMs;

        if (response.status === 429) {
            const retryAfterHeader =
                response.headers && response.headers.get
                    ? response.headers.get("Retry-After")
                    : null;
            const retryAfterSeconds = Number(retryAfterHeader);

            if (Number.isFinite(retryAfterSeconds) && retryAfterSeconds > 0) {
                waitMs = retryAfterSeconds * 1000;
            }
        }

        console.warn(
            `fetchWithRetry: ${url} returned ${response.status} — retrying in ${waitMs}ms (attempt ${attempt + 1}/${retries})`,
        );
        await new Promise((resolve) => setTimeout(resolve, waitMs));
    }
}

// --- Mindbody access token caching -------------------------------------
// Mindbody access tokens expire, so instead of a hardcoded env var, we
// fetch one on demand and cache it in memory until it's about to expire.
// Tokens are site-specific (confirmed via a real 401 "User token site id
// does not match requested site" error), so the cache is keyed per site ID.
const tokenCacheBySite = {}; // { [siteId]: { token, expiresAt } }

// Returns a valid Mindbody access token for the given site ID, fetching a
// fresh one if we don't have one cached for that site or it's about to expire.
async function getMindbodyAccessToken(siteId) {
    const cached = tokenCacheBySite[siteId];
    if (cached && Date.now() < cached.expiresAt - 5 * 60 * 1000) {
        return cached.token;
    }

    const response = await fetchWithRetry(
        "https://api.mindbodyonline.com/public/v6/usertoken/issue",
        {
            method: "POST",
            headers: {
                "Api-Key": MINDBODY_API_KEY,
                SiteId: String(siteId),
                "Content-Type": "application/json",
            },
            body: JSON.stringify({
                Username: process.env.MINDBODY_STAFF_USERNAME,
                Password: process.env.MINDBODY_STAFF_PASSWORD,
            }),
        },
    );

    if (!response.ok) {
        throw new Error(
            `Failed to fetch Mindbody access token: ${response.status} ${await response.text()}`,
        );
    }

    const data = await response.json();
    const token = data.AccessToken;

    // Decode the JWT's payload (the middle segment) to read its real "exp"
    // claim, rather than assuming a fixed lifetime.
    const payload = JSON.parse(
        Buffer.from(token.split(".")[1], "base64").toString(),
    );

    const expiresAt = payload.exp * 1000;
    tokenCacheBySite[siteId] = { token, expiresAt };

    console.log(
        `Fetched new Mindbody access token for site ${siteId}, expires at ${new Date(expiresAt).toISOString()}`,
    );

    return token;
}

// --- Health check endpoint -------------------------------------------------
// A simple way to confirm the server is up and responding, without
// needing to send it a real webhook payload. Useful for a quick
// "is this thing running?" check in a browser or with curl.
app.get("/health", (req, res) => {
    res.status(200).json({ status: "ok" });
});

// --- Helpers -----------------------------------------------------------

// Resolves a natural-language date phrase (e.g. "today", "tomorrow",
// "next Tuesday") into a Luxon DateTime at the start of that day in the
// studio's timezone. Falls back to today if the phrase is missing or
// chrono can't parse it.
function resolveRequestedDate(dateField) {
    const nowInStudioZone = DateTime.now().setZone(STUDIO_TIMEZONE);
    // Use a plain JS Date as the chrono reference so "tomorrow" etc. resolve
    // relative to NY time, not the server's local timezone.
    const referenceDate = nowInStudioZone.toJSDate();

    if (!dateField || !dateField.trim()) {
        return nowInStudioZone.startOf("day");
    }

    // forwardDate ensures ambiguous phrases like a bare weekday name
    // ("Wednesday") resolve to the next upcoming occurrence, not the most
    // recent past one.
    const parsed = chrono.parseDate(dateField, referenceDate, {
        forwardDate: true,
    });
    if (!parsed) {
        console.warn(
            `Could not parse date phrase "${dateField}" — falling back to today.`,
        );
        return nowInStudioZone.startOf("day");
    }

    return DateTime.fromJSDate(parsed).setZone(STUDIO_TIMEZONE).startOf("day");
}

// Formats a Mindbody StartDateTime ("2026-08-20T07:00:00") into a
// readable spoken time, e.g. "7:00 AM" -> "7 AM", "8:15 AM" stays as is.
// Parsed in the studio's timezone since the raw string has none of its own.
function formatClassTime(startDateTime) {
    const dt = DateTime.fromISO(startDateTime, { zone: STUDIO_TIMEZONE });

    // Drop ":00" for on-the-hour times so it reads more naturally when spoken.
    if (dt.minute === 0) {
        return dt.toFormat("h a");
    }
    return dt.toFormat("h:mm a");
}

// True if the class's location name contains the requested location,
// case-insensitive, partial match — so "Albertson" matches Mindbody
// location names like "SWEATLAB:54 - Albertson". Also strips a trailing
// "s"/"'s" from the requested location so possessive/plural phrasing like
// "Albertsons" or "East Meadows" still matches "Albertson"/"East Meadow".
function classMatchesLocation(mbClass, location) {
    const name = mbClass.Location?.Name ?? "";
    const normalizedLocation = location.toLowerCase().replace(/'?s$/, "");
    return name.toLowerCase().includes(normalizedLocation);
}

// Normalizes a location string for comparison: lowercase, strip a trailing
// "s" or "'s" (handles both "caller said plural of a singular real name"
// and "caller said singular of a plural real name" via substring logic below).
function normalizeLocationForMatch(str) {
    return str.toLowerCase().replace(/'?s$/, "").trim();
}

// Resolves a caller's raw location phrase to one of the canonical
// KNOWN_LOCATIONS entries, tolerating singular/plural/possessive mismatches
// in either direction. Returns null if nothing matches.
function resolveKnownLocation(rawLocation) {
    if (!rawLocation || !rawLocation.trim()) return null;

    const normalizedInput = normalizeLocationForMatch(rawLocation);

    for (const known of KNOWN_LOCATIONS) {
        const normalizedKnown = normalizeLocationForMatch(known);
        if (
            normalizedInput === normalizedKnown ||
            normalizedKnown.includes(normalizedInput) ||
            normalizedInput.includes(normalizedKnown)
        ) {
            return known;
        }
    }

    return null;
}

// True if the caller's className (if any) matches this class's real name.
// If no className was given, always returns true (no filtering applied —
// preserves existing behavior when this feature isn't used).
function classMatchesName(mbClass, className) {
    if (!className || !className.trim()) return true;

    const normalize = (str) =>
        str
            .toLowerCase()
            .replace(/&/g, "and")
            .replace(/[:(){}\[\]]/g, " ")
            .replace(/\s+/g, " ")
            .trim();

    const realNameWords = normalize(mbClass.ClassDescription?.Name ?? "")
        .split(" ")
        .filter(Boolean);
    const searchWords = normalize(className).split(" ").filter(Boolean);

    return searchWords.every((word) => realNameWords.includes(word));
}

// True if the class's start time is still in the future relative to `nowInStudioZone`.
// Both sides are Luxon DateTime objects in the studio's timezone so the
// comparison is correct no matter what timezone the server itself runs in.
function classIsUpcoming(mbClass, nowInStudioZone) {
    const classStart = DateTime.fromISO(mbClass.StartDateTime, {
        zone: STUDIO_TIMEZONE,
    });
    return classStart > nowInStudioZone;
}

// Pulls just the fields we care about out of a raw Mindbody class object.
function simplifyClass(mbClass) {
    return {
        name: (mbClass.ClassDescription?.Name ?? "Unknown class").replace(/\s*\{[^}]*\}/g, "").trim(),
        time: formatClassTime(mbClass.StartDateTime),
        instructor: mbClass.Staff?.Name ?? "TBD",
        location: mbClass.Location?.Name ?? "the studio",
    };
}

// Returns the spoken day prefix for the summary opening line.
// "Today", "Tomorrow", or "On Saturday, August 22nd" etc.
function dayPrefix(resolvedDate) {
    const todayStart = DateTime.now().setZone(STUDIO_TIMEZONE).startOf("day");
    const diff = resolvedDate.startOf("day").diff(todayStart, "days").days;
    if (diff === 0) return "Today";
    if (diff === 1) return "Tomorrow";
    // e.g. "On Saturday, August 22nd"
    const weekday = resolvedDate.toFormat("cccc"); // "Saturday"
    const month = resolvedDate.toFormat("LLLL"); // "August"
    const day = resolvedDate.toFormat("d"); // "22"
    const dayNum = resolvedDate.day; // numeric day of month
    let suffix = "th";
    if (dayNum % 10 === 1 && dayNum !== 11) suffix = "st";
    else if (dayNum % 10 === 2 && dayNum !== 12) suffix = "nd";
    else if (dayNum % 10 === 3 && dayNum !== 13) suffix = "rd";
    return `On ${weekday}, ${month} ${day}${suffix}`;
}

// Turns a list of simplified classes into one natural, spoken-style
// summary sentence for the Voice AI to read out loud. `remainingCount` is
// how many additional matching classes exist beyond what's listed here
// (e.g. after slicing to MAX_CLASSES_IN_SUMMARY) — pass 0 if none.
function buildSpokenSummary(
    classes,
    resolvedDate,
    remainingCount = 0,
    resolvedLocation,
) {
    const prefix = dayPrefix(resolvedDate);
    const dayLabel = prefix === "Today" ? "today" : prefix.toLowerCase();

    if (classes.length === 0) {
        return `There are no classes on the schedule for ${dayLabel} at ${resolvedLocation}.`;
    }

    const phrases = classes.map(
        (c) =>
            `${c.name} at ${c.time} with ${c.instructor} at the ${c.location} location`,
    );

    const joined =
        phrases.length === 1
            ? phrases[0]
            : `${phrases.slice(0, -1).join(", ")}, and ${phrases[phrases.length - 1]}`;

    let summary = `${prefix} we have ${joined}.`;

    if (remainingCount > 0) {
        summary += ` There are also ${remainingCount} more classes later that day — let me know if you'd like to hear those too.`;
    }

    return summary;
}

// --- GHL Custom Action webhook endpoint ------------------------------------
// This is the URL you will paste into the GoHighLevel Voice AI Custom
// Action configuration (via your ngrok URL + this path).
app.post("/webhooks/ghl-schedule-query", async (req, res) => {
    const { userQuery, date, location, className } = req.body;

    const locationWasExplicit = Boolean(location && location.trim());

    // Resolve the caller's raw location phrase to a canonical known location,
    // tolerating singular/plural/possessive differences (e.g. "Fresh Meadow"
    // should resolve to "Fresh Meadows"). If nothing matches, fall through
    // with the raw phrase so the existing "location not recognized" branch
    // further down still fires correctly with the caller's original wording.
    const matchedKnownLocation = resolveKnownLocation(location.trim());
    const resolvedLocation = matchedKnownLocation ?? location.trim();
    const resolvedSiteId = matchedKnownLocation
        ? LOCATION_SITE_IDS[matchedKnownLocation]
        : DEFAULT_SITE_ID;

    console.log("--- GHL Custom Action received ---");
    console.dir(req.body, { depth: null });
    console.log("Resolved location:", resolvedLocation);

    const resolvedDate = resolveRequestedDate(date);
    const dateString = resolvedDate.toFormat("yyyy-MM-dd");

    // Snapshot the current time once so "upcoming" is judged consistently
    // for every class, no matter how long the filtering takes.
    const rawNow = DateTime.now();
    const nowInStudioZone = rawNow.setZone(STUDIO_TIMEZONE);
    const isToday = resolvedDate.hasSame(nowInStudioZone.startOf("day"), "day");

    // Human-readable label for the log ("today", "tomorrow", or the date string).
    const todayStart = nowInStudioZone.startOf("day");
    const diffDays = resolvedDate.diff(todayStart, "days").days;
    const dateLabel =
        diffDays === 0 ? "today" : diffDays === 1 ? "tomorrow" : dateString;
    console.log(`Resolved date: ${dateString} (${dateLabel})`);
    console.log(
        `Now (server local time): ${rawNow.toISO()} | Now (${STUDIO_TIMEZONE}): ${nowInStudioZone.toISO()}`,
    );

    try {
        const url = new URL(
            "https://api.mindbodyonline.com/public/v6/class/classes",
        );
        url.searchParams.set("StartDateTime", `${dateString}T00:00:00`);
        url.searchParams.set("EndDateTime", `${dateString}T23:59:59`);

        console.log("Mindbody request URL:", url.toString());

        let accessToken = await getMindbodyAccessToken(resolvedSiteId);

        let mbResponse = await fetchWithRetry(url, {
            method: "GET",
            headers: {
                "Api-Key": MINDBODY_API_KEY,
                SiteId: String(resolvedSiteId),
                Authorization: `Bearer ${accessToken}`,
            },
        });

        // If the token was rejected (e.g. it expired between our cache check
        // and Mindbody actually validating it), force a fresh one and retry
        // exactly once before giving up.
        if (mbResponse.status === 401) {
            console.warn(
                "Mindbody API returned 401 — refreshing access token and retrying once.",
            );
            delete tokenCacheBySite[resolvedSiteId];
            accessToken = await getMindbodyAccessToken(resolvedSiteId);
            mbResponse = await fetchWithRetry(url, {
                method: "GET",
                headers: {
                    "Api-Key": MINDBODY_API_KEY,
                    SiteId: String(resolvedSiteId),
                    Authorization: `Bearer ${accessToken}`,
                },
            });
        }

        if (!mbResponse.ok) {
            throw new Error(
                `Mindbody API returned ${mbResponse.status}: ${await mbResponse.text()}`,
            );
        }

        const mbData = await mbResponse.json();
        const rawClasses = mbData.Classes ?? [];

        // Narrow down to: this location, not canceled, and (only for today) not
        // already started/finished.
        const filteredClasses = rawClasses
            .filter((c) => classMatchesLocation(c, resolvedLocation))
            .filter((c) => c.IsCanceled !== true)
            .filter((c) => !isToday || classIsUpcoming(c, nowInStudioZone))
            .filter((c) => classMatchesName(c, className));

        // Soonest first, then only keep the next few so the spoken summary
        // stays short.
        filteredClasses.sort(
            (a, b) =>
                DateTime.fromISO(a.StartDateTime, { zone: STUDIO_TIMEZONE }) -
                DateTime.fromISO(b.StartDateTime, { zone: STUDIO_TIMEZONE }),
        );
        const classesToAnnounce = filteredClasses.slice(0, MAX_CLASSES_IN_SUMMARY);
        const remainingCount = Math.max(
            0,
            filteredClasses.length - MAX_CLASSES_IN_SUMMARY,
        );

        const classes = classesToAnnounce.map(simplifyClass);

        // If we came up empty but the caller named a specific location, check
        // whether that location matched anything at all in the day's full
        // (unfiltered) class list. If it didn't, the location name itself was
        // probably the problem, so ask them to clarify instead of implying
        // there's simply nothing on the schedule.
        let summary;
        if (classes.length === 0 && locationWasExplicit && rawClasses.length > 0) {
            const locationMatchedAnything = rawClasses.some((c) =>
                classMatchesLocation(c, resolvedLocation),
            );
            if (!locationMatchedAnything) {
                // Joins with commas plus a final "and" (Oxford-comma style) so
                // three-or-more locations read naturally, e.g.
                // "Albertson, East Meadow, and Fresh Meadows".
                const locationsList =
                    KNOWN_LOCATIONS.length > 2
                        ? `${KNOWN_LOCATIONS.slice(0, -1).join(", ")}, and ${KNOWN_LOCATIONS[KNOWN_LOCATIONS.length - 1]}`
                        : KNOWN_LOCATIONS.join(" and ");
                summary = `I don't have a location called '${location.trim()}' — we have three locations: ${locationsList}. Which one would you like?`;
            }
        }
        const classNameWasExplicit = Boolean(className && className.trim());
        if (!summary && classes.length === 0 && classNameWasExplicit) {
            const dayLabelForMessage =
                dayPrefix(resolvedDate) === "Today"
                    ? "today"
                    : dayPrefix(resolvedDate).toLowerCase();
            // dayLabelForMessage already starts with "on " for non-today/tomorrow
            // dates (e.g. "on saturday, august 26th"), so don't double it up.
            const dayPhrase = dayLabelForMessage.startsWith("on ")
                ? dayLabelForMessage
                : `on ${dayLabelForMessage}`;
            summary = `I don't see a class called '${className.trim()}' ${dayPhrase} at ${resolvedLocation}. Would you like to hear the full schedule for that day instead?`;
        }
        if (!summary) {
            summary = buildSpokenSummary(
                classes,
                resolvedDate,
                remainingCount,
                resolvedLocation,
            );
        }

        console.log("Spoken summary:", summary);

        return res.status(200).json({
            response: summary,
            moreClasses:
                remainingCount > 0
                    ? filteredClasses.slice(MAX_CLASSES_IN_SUMMARY).map((c) => {
                        const simplified = simplifyClass(c);
                        return `${simplified.name} at ${simplified.time} with ${simplified.instructor} at ${simplified.location}`;
                    })
                    : [],
        });
    } catch (err) {
        console.error("Failed to fetch/build today's schedule from Mindbody:", err);
        return res.status(200).json({
            response:
                "I'm having trouble pulling up the schedule right now, someone from our team will follow up.",
        });
    }
});

app.listen(PORT, () => {
    console.log(`GHL webhook test server listening on http://localhost:${PORT}`);
});
