/**
 * CalSnap · TeamSnap Custom Calendar
 * Shared calendar connection with email-restricted settings access
 */

// The name of the KV namespace binding in wrangler.toml
const KV_NAMESPACE = 'CALSNAP_CALENDAR_STORE';

// Constants for the TeamSnap OAuth2 flow
const TEAMSNAP_OAUTH_URL = 'https://auth.teamsnap.com/oauth/authorize';
const TEAMSNAP_TOKEN_URL = 'https://auth.teamsnap.com/oauth/token';
const TEAMSNAP_API_URL = 'https://api.teamsnap.com/v3';
const SETTINGS_SESSION_COOKIE = 'calsnap_settings_session';
const SETTINGS_SESSION_TTL_SECONDS = 60 * 60 * 24 * 14;

// Thrown by fetchTeamSnapData when tokens are missing or rejected by TeamSnap.
// Distinct from a null return, which signals a non-auth API failure.
class AuthError extends Error {}

// Thrown when a token refresh fails for a reason that may pass (outage, rate
// limit, network). The stored connection is kept, so the request can be retried.
class UnavailableError extends Error {}

const TOKEN_REFRESH_TIMEOUT_MS = 10000;
const LEGACY_AUTH_KEYS = ['oauth_access_token', 'oauth_refresh_token', 'oauth_expires_at'];

function toStoredAuth(tokenData, previousRefreshToken) {
  return {
    accessToken: tokenData.access_token,
    refreshToken: tokenData.refresh_token || previousRefreshToken || null,
    expiresAt: tokenData.expires_in ? Date.now() + tokenData.expires_in * 1000 : null,
  };
}

/**
 * Durable Object that owns the shared TeamSnap tokens.
 * Every read, refresh, sign-in and sign-out runs one at a time. The queue is
 * necessary because other requests can reach the object during a token fetch.
 */
export class TeamSnapAuth {
  constructor(state, env) {
    this.storage = state.storage;
    this.env = env;
    this.queue = Promise.resolve();
  }

  async fetch(request) {
    const { operation, ...args } = await request.json();
    const result = this.queue.then(() => {
      if (operation === 'getToken') return this.getToken(args.rejectedToken);
      if (operation === 'connect') return this.save(toStoredAuth(args.tokenData));
      if (operation === 'disconnect') return this.save({});
      if (operation === 'invalidate') return this.invalidate(args.accessToken);
      throw new Error(`Unknown auth operation: ${operation}`);
    });
    this.queue = result.catch(() => {});
    return Response.json((await result) || {});
  }

  // An empty object means signed out. A missing record means that tokens from
  // an earlier version may still be in KV, so import them once.
  async load() {
    const stored = await this.storage.get('auth');
    if (stored) return stored;
    const [accessToken, refreshToken, expiresAt] = await Promise.all(
      LEGACY_AUTH_KEYS.map(key => this.env[KV_NAMESPACE].get(key))
    );
    const auth = { accessToken, refreshToken, expiresAt: Number(expiresAt) || null };
    await this.save(auth);
    return auth;
  }

  async save(auth) {
    await this.storage.put('auth', auth);
    await Promise.all(LEGACY_AUTH_KEYS.map(key => this.env[KV_NAMESPACE].delete(key)));
  }

  // Only clear the connection if the rejected token is still the current one.
  async invalidate(accessToken) {
    const auth = await this.load();
    if (auth.accessToken === accessToken) await this.save({});
  }

  async getToken(rejectedToken) {
    const auth = await this.load();
    const expired = auth.expiresAt && Date.now() >= auth.expiresAt;
    if (auth.accessToken && !expired && auth.accessToken !== rejectedToken) {
      return { status: 'ok', accessToken: auth.accessToken };
    }
    if (!auth.refreshToken) {
      await this.save({});
      return { status: 'signed_out' };
    }

    let response;
    let body;
    try {
      response = await fetch(TEAMSNAP_TOKEN_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'refresh_token',
          refresh_token: auth.refreshToken,
          client_id: this.env.TEAMSNAP_CLIENT_ID,
          client_secret: this.env.TEAMSNAP_CLIENT_SECRET,
        }),
        signal: AbortSignal.timeout(TOKEN_REFRESH_TIMEOUT_MS),
      });
      body = await response.json();
    } catch (error) {
      console.error('Error refreshing token:', response?.status, error);
      // A rejected grant must be identified by its body, so keep the tokens.
      return { status: 'unavailable' };
    }

    if (response.ok && body?.access_token) {
      const next = toStoredAuth(body, auth.refreshToken);
      await this.save(next);
      console.log('Token refreshed successfully');
      return { status: 'ok', accessToken: next.accessToken };
    }

    console.error('Token refresh failed:', response.status, body?.error);
    if ((response.status === 400 || response.status === 401) && body?.error === 'invalid_grant') {
      await this.save({});
      return { status: 'signed_out' };
    }
    return { status: 'unavailable' };
  }
}

async function callTeamSnapAuth(env, operation, args = {}) {
  const namespace = env.TEAMSNAP_AUTH;
  const stub = namespace.get(namespace.idFromName('shared'));
  const response = await stub.fetch('https://teamsnap-auth/', {
    method: 'POST',
    body: JSON.stringify({ operation, ...args }),
  });
  if (!response.ok) throw new Error(`TeamSnap auth operation failed: ${operation}`);
  return response.json();
}

// Returns null when signed out. Pass the token TeamSnap rejected to replace it.
async function getAccessToken(env, rejectedToken) {
  const result = await callTeamSnapAuth(env, 'getToken', { rejectedToken });
  if (result.status === 'unavailable') throw new UnavailableError('Token refresh is unavailable');
  return result.status === 'ok' ? result.accessToken : null;
}

// Fold by UTF-8 octets, without splitting a Unicode character (RFC 5545).
function foldCalendarLine(line) {
  const encoder = new TextEncoder();
  let result = '';
  let length = 0;
  for (const character of line) {
    const size = encoder.encode(character).length;
    if (length + size > 75) {
      result += '\r\n ';
      length = 1;
    }
    result += character;
    length += size;
  }
  return result + '\r\n';
}

function generateLocationProperties(name, location = {}) {
  const locality = [location.city, location.state, location.postal_code]
    .filter(Boolean).join(' ');
  const address = [location.address, locality, location.country]
    .filter(Boolean).join(', ');
  const title = name || location.name || '';
  const locationText = [title, address].filter(Boolean).join('\n');
  if (!locationText) return '';

  const escapedText = locationText.replace(/\\/g, '\\\\').replace(/\r\n|\r|\n/g, '\\n')
    .replace(/;/g, '\\;').replace(/,/g, '\\,');
  let properties = foldCalendarLine(`LOCATION:${escapedText}`);
  const coordinate = (value, limit) => {
    if (typeof value !== 'number' && typeof value !== 'string') return null;
    if (typeof value === 'string' && !value.trim()) return null;
    const number = Number(value);
    return Number.isFinite(number) && Math.abs(number) <= limit ? number : null;
  };
  const latitude = coordinate(location.latitude, 90);
  const longitude = coordinate(location.longitude, 180);
  if (latitude !== null && longitude !== null) {
    // Apple Calendar expects the full address in X-TITLE. Keep the value in
    // Apple's text-escape form so it can resolve the location when imported.
    const escapeAppleText = value => value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')
      .replace(/\r\n|\r|\n/g, '\\n');
    properties += foldCalendarLine(`GEO:${latitude};${longitude}`);
    const parameters = [
      'VALUE=URI',
      'X-APPLE-RADIUS=100',
      'X-APPLE-REFERENCEFRAME=0',
      `X-TITLE="${escapeAppleText(locationText)}"`,
    ];
    properties += foldCalendarLine(
      `X-APPLE-STRUCTURED-LOCATION;${parameters.join(';')}:geo:${latitude},${longitude}`
    );
  }
  return properties;
}

// =============================================================================
// CALENDAR GENERATION FUNCTIONS (PRESERVED FROM ORIGINAL)
// =============================================================================

/**
 * Serves the iCalendar feed for a given calendar token.
 */
async function serveCalendar(request, env, calendarId, forceText = false) {
  console.log('Serving calendar for ID:', calendarId);

  // Parse calendar token to get team info
  const tokenData = await parseCalendarToken(calendarId, env);
  if (!tokenData) {
    return errorResponse(request, 'Calendar not found', 'This calendar link is invalid or has expired. Ask the person who shared it for a new link.', 404);
  }
  const { teamId, filterType } = tokenData;

  // Check for cache bypass parameter
  const url = new URL(request.url);
  const cacheOff = url.searchParams.get('cache') === 'off';
  const forceRefresh = url.searchParams.get('refresh') === 'true';

  if (cacheOff) {
    console.log('Cache bypass enabled - skipping cache check');
  }

  // Check for conditional request headers
  const ifModifiedSince = request.headers.get('If-Modified-Since');
  const ifNoneMatch = request.headers.get('If-None-Match');

  // Check for cached calendar data and last update timestamp (unless cache is off)
  const cacheKey = `calendar_${calendarId}`;
  const lastUpdateKey = `${cacheKey}_lastupdate`;
  const cachedIcs = (cacheOff || forceRefresh) ? null : await env[KV_NAMESPACE].get(cacheKey);
  const cachedLastUpdate = (cacheOff || forceRefresh) ? null : await env[KV_NAMESPACE].get(lastUpdateKey);

  // Clear cache if refresh is requested
  if (forceRefresh) {
    console.log('Force refresh enabled - clearing cache');
    await env[KV_NAMESPACE].delete(cacheKey);
    await env[KV_NAMESPACE].delete(lastUpdateKey);
  }

  // Handle conditional requests with cached data
  if (cachedIcs && cachedLastUpdate) {
    const lastModified = new Date(parseInt(cachedLastUpdate));
    const etag = `"${calendarId}-${cachedLastUpdate}"`;

    // Check If-Modified-Since header
    if (ifModifiedSince) {
      const ifModifiedSinceDate = new Date(ifModifiedSince);
      if (lastModified <= ifModifiedSinceDate) {
        return new Response(null, {
          status: 304,
          headers: {
            'Last-Modified': lastModified.toUTCString(),
            'ETag': etag,
            'Cache-Control': 'public, max-age=3600',
          }
        });
      }
    }

    // Check If-None-Match header (ETag)
    if (ifNoneMatch && ifNoneMatch === etag) {
      return new Response(null, {
        status: 304,
        headers: {
          'Last-Modified': lastModified.toUTCString(),
          'ETag': etag,
          'Cache-Control': 'public, max-age=3600',
        }
      });
    }
  }

  // Fetch team data to get the actual team name
  let actualTeamName = null;
  try {
    const teamData = await fetchTeamSnapData(`/teams/${teamId}`, env);
    if (teamData && teamData.collection && teamData.collection.items && teamData.collection.items.length > 0) {
      actualTeamName = teamData.collection.items[0].data.find(d => d.name === 'name').value;
    }
  } catch (error) {
    console.warn(`Could not fetch team name for team ${teamId}:`, error);
  }

  let eventsData;
  try {
    const teamEventsResponse = await fetchTeamSnapResponse(`/events/search?team_id=${teamId}`, env);

    if (!teamEventsResponse.ok) {
      const errorText = await teamEventsResponse.text();
      console.error(`TeamSnap API error for team ${teamId}:`, teamEventsResponse.status, errorText);
      return errorResponse(request, 'Could not load calendar', 'CalSnap could not load the team schedule from TeamSnap. Please try again shortly.', 502);
    }

    eventsData = await teamEventsResponse.json();
  } catch (error) {
    console.error('Error fetching team events:', error);
    if (error instanceof AuthError) {
      return errorResponse(request, 'Calendar temporarily unavailable', 'The calendar connection has expired. The calendar owner needs to reconnect TeamSnap in CalSnap.', 401);
    }
    if (error instanceof UnavailableError) {
      return errorResponse(request, 'Calendar temporarily unavailable', 'CalSnap could not renew its TeamSnap connection. Please try again shortly.', 503);
    }
    return errorResponse(request, 'Could not load calendar', 'CalSnap could not reach TeamSnap. Please try again shortly.', 502);
  }

  if (!eventsData || !eventsData.collection || !eventsData.collection.items) {
    console.log('No events found for team:', teamId);
    eventsData = { collection: { items: [] } };
  }

  let events = eventsData.collection.items;

  // Filter out cancelled events
  events = events.filter(event => {
    const isCanceled = event.data?.find(d => d.name === 'is_canceled')?.value;
    return !isCanceled;
  });

  // Apply filter
  if (filterType === 'games') {
    events = events.filter(event => {
      const gameType = event.data?.find(d => d.name === 'game_type')?.value;
      const opponentName = event.data?.find(d => d.name === 'opponent_name')?.value;
      return gameType === 'Game' || opponentName;
    });
  }

  // Get the latest event update time for caching
  let latestEventUpdate = 0;
  events.forEach(event => {
    const updatedAt = event.data?.find(d => d.name === 'updated_at')?.value;
    if (updatedAt) {
      const updateTime = new Date(updatedAt).getTime();
      if (updateTime > latestEventUpdate) {
        latestEventUpdate = updateTime;
      }
    }
  });

  // If we have cached data and events haven't changed, return cached version
  if (cachedIcs && cachedLastUpdate && latestEventUpdate <= parseInt(cachedLastUpdate)) {
    const lastModified = new Date(parseInt(cachedLastUpdate));
    const etag = `"${calendarId}-${cachedLastUpdate}"`;

    return new Response(cachedIcs, {
      headers: {
        'Content-Type': 'text/calendar; charset=utf-8',
        'Content-Disposition': `attachment; filename="${teamId}_${filterType}.ics"`,
        'Last-Modified': lastModified.toUTCString(),
        'ETag': etag,
        'Cache-Control': 'public, max-age=3600',
      },
    });
  }

  // Get custom team name for calendar title
  const customTeamName = await env[KV_NAMESPACE].get(`custom_team_name_${teamId}`);
  const calendarName = customTeamName || actualTeamName || '';

  // Generate calendar
  let icsContent = 'BEGIN:VCALENDAR\r\n';
  icsContent += 'VERSION:2.0\r\n';
  icsContent += 'PRODID:-//TeamSnap Custom Calendar//TeamSnap Events//EN\r\n';
  icsContent += 'CALSCALE:GREGORIAN\r\n';
  icsContent += 'METHOD:PUBLISH\r\n';

  // Add calendar name if available
  if (calendarName) {
    icsContent += `X-WR-CALNAME:${calendarName}\r\n`;
  }

  for (const event of events) {
    const eventData = {};
    event.data.forEach(d => {
      eventData[d.name] = d.value;
    });


    const startTime = eventData.start_date;
    const endTime = eventData.end_date;

    if (!startTime) continue;

    const startDate = new Date(startTime);
    const endDate = endTime ? new Date(endTime) : new Date(startDate.getTime() + 2 * 60 * 60 * 1000);

    const formatDate = (date) => {
      return date.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
    };

    const generateEventDescription = (event) => {
      let desc = '';

      // Title line - use proper Home/Away format for games
      if (event.is_game && event.opponent_name) {
        if (event.game_type === 'Home') {
          desc += `Home vs. ${event.opponent_name}\\n`;
        } else if (event.game_type === 'Away') {
          desc += `Away at ${event.opponent_name}\\n`;
        } else {
          // Fallback if game_type is unclear
          desc += `${event.label || 'TBD'} vs. ${event.opponent_name}\\n`;
        }
      }

      // Uniform (all events)
      if (event.uniform) desc += `Uniform: ${event.uniform}\\n`;

      // Location (all events)
      if (event.location_name) {
        desc += `\\n${event.location_name}`;
        if (event.additional_location_details && event.additional_location_details !== 'TBD') {
          desc += `\\n${event.additional_location_details}`;
        }
        desc += `\\n`;
      }

      // Arrival time (games only)
      if (event.is_game && event.arrival_date && event.minutes_to_arrive_early) {
        const timeOptions = {
          hour: 'numeric',
          minute: '2-digit'
        };
        if (event.time_zone_iana_name) {
          timeOptions.timeZone = event.time_zone_iana_name;
        }
        const arrivalTime = new Date(event.arrival_date).toLocaleTimeString('en-US', timeOptions);
        desc += `Arrival: ${arrivalTime} · ${event.minutes_to_arrive_early} min. early\\n`;
      }
      
      // Notes (all events)
      if (event.notes) desc += `\\n${event.notes}\\n`;

      return desc;
    };

    const generateEventFromTemplate = async (eventData, customTitle, formatDate) => {
      let description = generateEventDescription(eventData);
      description = description.replace(/\n/g, '\\n').replace(/,/g, '\\,');

      const updatedAt = eventData.updated_at ? new Date(eventData.updated_at) : new Date();
      let eventBlock = 'BEGIN:VEVENT\r\n';
      eventBlock += `UID:teamsnap-${eventData.id}@teamsnap.com\r\n`;
      eventBlock += `DTSTART:${formatDate(startDate)}\r\n`;
      eventBlock += `DTEND:${formatDate(endDate)}\r\n`;
      eventBlock += `SUMMARY:${customTitle.replace(/,/g, '\\,')}\r\n`;

      if (description) {
        eventBlock += `DESCRIPTION:${description}\r\n`;
      }

      // Enhanced LOCATION field with address
      if (eventData.location_name || eventData.location_id) {
        const location = {};

        // Fetch location address if location_id is available
        if (eventData.location_id) {
          try {
            const locationData = await fetchTeamSnapData(`/locations/${eventData.location_id}`, env);
            if (locationData?.collection?.items?.[0]) {
              locationData.collection.items[0].data.forEach(field => {
                location[field.name] = field.value;
              });

            }
          } catch (error) {
            console.warn(`Could not fetch location data for location ${eventData.location_id}:`, error);
          }
        }

        eventBlock += generateLocationProperties(eventData.location_name, location);
      }

      // Set URL to TeamSnap event page
      const eventUrl = `https://go.teamsnap.com/${teamId}/schedule/view_event/${eventData.id}`;
      eventBlock += `URL:${eventUrl}\r\n`;

      eventBlock += `LAST-MODIFIED:${formatDate(updatedAt)}\r\n`;
      eventBlock += `DTSTAMP:${formatDate(new Date())}\r\n`;
      eventBlock += 'END:VEVENT\r\n';

      return eventBlock;
    };

    let customTitle;
    if (eventData.is_game) {
      // Games: Use existing custom format {custom name} vs {opponent}
      customTitle = await generateEventTitle(eventData, teamId, env, actualTeamName);
    } else {
      // Non-games: Use formatted_title, fallback to formatted_title_for_multi_team with team name replacement
      if (eventData.formatted_title) {
        // Add custom team name with colon before the event title
        const customTeamName = await env[KV_NAMESPACE].get(`custom_team_name_${teamId}`);
        const teamName = customTeamName || actualTeamName || 'Team';
        customTitle = `${teamName}: ${eventData.formatted_title}`;
      } else if (eventData.formatted_title_for_multi_team) {
        // Replace API team name with custom name
        customTitle = eventData.formatted_title_for_multi_team;
        // Get custom team name for replacement
        const customTeamName = await env[KV_NAMESPACE].get(`custom_team_name_${teamId}`);
        if (actualTeamName && customTeamName && customTitle.includes(actualTeamName)) {
          customTitle = customTitle.replace(actualTeamName, customTeamName);
        }
      } else {
        // Final fallback
        customTitle = eventData.label || eventData.name || 'Event';
      }
    }

    // Use template-based event generation
    icsContent += await generateEventFromTemplate(eventData, customTitle, formatDate);
  }

  icsContent += 'END:VCALENDAR\r\n';

  // Cache the generated calendar and update timestamp
  if (latestEventUpdate > 0) {
    await env[KV_NAMESPACE].put(cacheKey, icsContent, { expirationTtl: 3600 });
    await env[KV_NAMESPACE].put(lastUpdateKey, latestEventUpdate.toString(), { expirationTtl: 3600 });
  }

  const lastModified = new Date(latestEventUpdate || Date.now());
  const etag = `"${calendarId}-${latestEventUpdate || Date.now()}"`;

  // Check if user wants to view as text instead of download
  const formatAsText = forceText || url.searchParams.get('format') === 'text';

  const headers = {
    'Last-Modified': lastModified.toUTCString(),
    'ETag': etag,
    'Cache-Control': 'public, max-age=3600',
  };

  if (formatAsText) {
    // Display as plain text in browser - force inline display
    headers['Content-Type'] = 'text/plain; charset=utf-8';
    headers['Content-Disposition'] = 'inline';
    headers['X-Content-Type-Options'] = 'nosniff';
  } else {
    // Normal calendar download
    headers['Content-Type'] = 'text/calendar; charset=utf-8';
    headers['Content-Disposition'] = `attachment; filename="${teamId}_${filterType}.ics"`;
  }

  return new Response(icsContent, { headers });
}

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, character => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  })[character]);
}

function decodeCalendarText(value) {
  return value
    .replace(/\\[nN]/g, '\n')
    .replace(/\\,/g, ',')
    .replace(/\\;/g, ';')
    .replace(/\\\\/g, '\\');
}

function parseCalendarDate(value) {
  const match = value.match(/^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})(Z)?)?$/);
  if (!match) return null;

  const [, year, month, day, hour = '00', minute = '00', second = '00'] = match;
  const timestamp = Date.UTC(
    Number(year), Number(month) - 1, Number(day),
    Number(hour), Number(minute), Number(second)
  );

  // CalSnap emits UTC timestamps. Treat date-only values as UTC midnight too.
  // If a future feed adds a local floating time, UTC is a predictable fallback.
  return Number.isFinite(timestamp) ? new Date(timestamp) : null;
}

function parseCalendarEvents(icsContent) {
  const lines = icsContent.replace(/\r\n[ \t]|\n[ \t]|\r[ \t]/g, '').split(/\r\n|\n|\r/);
  const events = [];
  let currentEvent = null;

  for (const line of lines) {
    if (line === 'BEGIN:VEVENT') {
      currentEvent = {};
      continue;
    }

    if (line === 'END:VEVENT') {
      if (currentEvent) events.push(currentEvent);
      currentEvent = null;
      continue;
    }

    if (!currentEvent) continue;
    const separator = line.indexOf(':');
    if (separator < 0) continue;

    const property = line.slice(0, separator).split(';', 1)[0].toUpperCase();
    const value = line.slice(separator + 1);
    if (['SUMMARY', 'LOCATION'].includes(property)) {
      currentEvent[property.toLowerCase()] = decodeCalendarText(value);
    } else if (property === 'DTSTART' || property === 'DTEND') {
      currentEvent[property.toLowerCase()] = parseCalendarDate(value);
    }
  }

  return events;
}

function previewHtmlResponse(html, status = 200) {
  return new Response(html, {
    status,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    },
  });
}

function renderErrorPage(title, message, status, { actionHref = '/settings', actionLabel = 'Open CalSnap', allow } = {}) {
  const response = previewHtmlResponse(`<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="theme-color" content="#f4f7fb">
  <title>${escapeHtml(title)} · CalSnap</title>
  <style>
    *{box-sizing:border-box}
    body{margin:0;background:#f4f7fb;color:#17212b;font:16px/1.5 system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif}
    .shell{max-width:760px;margin:0 auto;padding:2rem 1.25rem 4rem}
    .brand{display:flex;align-items:center;gap:.7rem;font-weight:700;letter-spacing:.015em}
    .brand img{width:34px;height:34px;object-fit:contain}
    article{margin-top:2rem;background:#fff;border:1px solid #dce4ec;border-radius:1rem;padding:2rem;box-shadow:0 12px 40px #17324d0d}
    .eyebrow{margin:0 0 .6rem;color:#647484;font-size:.8rem;font-weight:600}
    h1{margin:0;font-size:clamp(1.65rem,6vw,2.4rem);line-height:1.15;letter-spacing:-.03em;overflow-wrap:anywhere}
    .message{margin:1rem 0 1.5rem;color:#536474;overflow-wrap:anywhere}
    .button{display:inline-flex;justify-content:center;align-items:center;min-height:2.75rem;padding:.6rem 1rem;border-radius:.55rem;background:#006ff5;color:#fff;text-decoration:none;font-size:.9rem;font-weight:600}
    .button:hover{background:#002e66}
    .button:focus-visible{outline:3px solid #8fc1ff;outline-offset:3px}
    @media(max-width:600px){.shell{padding:1.2rem .85rem 3rem}article{padding:1.5rem;margin-top:1.5rem}.button{width:100%}}
  </style>
</head>
<body><main class="shell">
  <div class="brand"><img src="/calsnap-icon.svg" alt=""><span>CalSnap</span></div>
  <article aria-labelledby="error-title">
    <p class="eyebrow">Error ${status}</p>
    <h1 id="error-title">${escapeHtml(title)}</h1>
    <p class="message">${escapeHtml(message)}</p>
    <a class="button" href="${escapeHtml(actionHref)}">${escapeHtml(actionLabel)}</a>
  </article>
</main></body>
</html>`, status);
  if (allow) response.headers.set('Allow', allow);
  return response;
}

function errorResponse(request, title, message, status, options = {}) {
  if (new URL(request.url).pathname.startsWith('/api/')) {
    return new Response(JSON.stringify({ error: message, title }), {
      status,
      headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...(options.allow ? { Allow: options.allow } : {}) },
    });
  }
  // Calendar subscribers expect a feed, while people opening a link need a page.
  if (/\.(ics|txt)$/.test(new URL(request.url).pathname) && !request.headers.get('Accept')?.includes('text/html')) {
    return new Response(message, { status, headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' } });
  }
  return renderErrorPage(title, message, status, options);
}

function renderCalendarPreview({ calendarName, feedUrl, events }) {
  const subscribeUrl = feedUrl.replace(/^https:/, 'webcal:');

  const eventMarkup = events.length ? events.map(event => {
    const start = event.dtstart;
    const end = event.dtend;
    const startIso = start.toISOString();
    const endIso = end instanceof Date && Number.isFinite(end.getTime()) ? end.toISOString() : '';
    const dateLabel = start.toLocaleDateString('en-US', {
      weekday: 'long', month: 'long', day: 'numeric', year: 'numeric', timeZone: 'UTC',
    });
    const startTimeLabel = start.toLocaleTimeString('en-US', {
      hour: 'numeric', minute: '2-digit', timeZone: 'UTC',
    });
    const endTimeLabel = end instanceof Date && Number.isFinite(end.getTime())
      ? end.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', timeZone: 'UTC' })
      : '';
    const location = event.location
      ? `<p class="event-location">${escapeHtml(event.location).replace(/\r\n|\r|\n/g, '<br>')}</p>`
      : '';

    return `<li class="event-card">
      <div class="event-when">
        <time class="event-date" datetime="${escapeHtml(startIso)}" data-start="${escapeHtml(startIso)}">${escapeHtml(dateLabel)}</time>
        <time class="event-clock" datetime="${escapeHtml(startIso)}" data-start="${escapeHtml(startIso)}" data-end="${escapeHtml(endIso)}">${escapeHtml(startTimeLabel)}${endTimeLabel ? ` – ${escapeHtml(endTimeLabel)}` : ''}</time>
      </div>
      <div class="event-content">
        <h3>${escapeHtml(event.summary || 'Untitled event')}</h3>
        ${location}
      </div>
    </li>`;
  }).join('') : '<li class="empty-state"><h3>No upcoming events</h3><p>There are no events in this calendar during the next 90 days.</p></li>';

  return previewHtmlResponse(`<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="theme-color" content="#f4f7fb">
  <title>${escapeHtml(calendarName)} · Calendar Preview</title>
  <style>
    :root{color-scheme:light;--ink:#17212b;--muted:#647484;--blue:#0866d8;--blue-dark:#064a9b;--pale:#eaf3ff;--line:#dce4ec;--surface:#fff}
    *{box-sizing:border-box}
    body{margin:0;background:#f4f7fb;color:var(--ink);font:16px/1.5 system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif}
    .shell{max-width:900px;margin:0 auto;padding:2rem 1.25rem 4rem}
    .brand{display:flex;align-items:center;gap:.7rem;color:var(--ink);font-weight:700;letter-spacing:.015em}
    .brand img{width:34px;height:34px;object-fit:contain}
    .hero{padding:2.25rem 0 1.5rem}
    .eyebrow{margin:0 0 .5rem;color:var(--blue);font-size:.76rem;font-weight:750;letter-spacing:.12em;text-transform:uppercase}
    h1{margin:0;font-size:clamp(2rem,7vw,3.25rem);line-height:1.08;letter-spacing:-.04em;overflow-wrap:anywhere}
    .panel{background:var(--surface);border:1px solid var(--line);border-radius:1rem;box-shadow:0 12px 40px #17324d0d}
    .feeds{padding:1rem;margin-bottom:2rem}
    .feed-row{display:grid;grid-template-columns:auto auto minmax(0,1fr);align-items:center;gap:.6rem}
    .button,.copy-button{display:inline-flex;justify-content:center;align-items:center;min-height:2.3rem;padding:.45rem .8rem;border:1px solid var(--blue);border-radius:.55rem;background:var(--blue);color:#fff;text-decoration:none;font:inherit;font-size:.82rem;font-weight:600;line-height:1.2;white-space:nowrap;cursor:pointer}
    .button:hover,.copy-button:hover{background:var(--blue-dark);border-color:var(--blue-dark);color:#fff}
    .copy-button{background:var(--pale);border-color:transparent;color:var(--blue-dark)}
    .copy-button.copied{background:#198754;color:#fff}
    .feed-url{display:block;min-width:0;padding:.55rem .65rem;border-radius:.45rem;background:#f3f7fb;color:#33475b;font:.76rem/1.4 ui-monospace,SFMono-Regular,Menlo,monospace;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;cursor:pointer}
    .feed-url:focus-visible,.button:focus-visible,.copy-button:focus-visible{outline:3px solid #8fc1ff;outline-offset:2px}
    .events-heading{display:flex;align-items:end;justify-content:space-between;gap:1rem;margin:0 0 .85rem}
    .events-heading h2{margin:0;font-size:1.1rem;letter-spacing:-.015em}
    .events-heading p{margin:.15rem 0 0;color:var(--muted);font-size:.88rem}
    .event-list{display:grid;gap:.75rem;margin:0;padding:0;list-style:none}
    .event-card{display:grid;grid-template-columns:minmax(130px,190px) minmax(0,1fr);gap:1.15rem;padding:1.15rem 1.25rem}
    .event-when{align-self:start;color:#405466;font-size:.86rem}
    .event-date,.event-clock{display:block}
    .event-date{font-weight:700}
    .event-clock{margin-top:.2rem;color:var(--muted)}
    .event-content{min-width:0}
    .event-content h3{margin:0 0 .45rem;font-size:1.08rem;line-height:1.3;overflow-wrap:anywhere}
    .event-location{margin:.35rem 0 0;color:#536474;font-size:.9rem;overflow-wrap:anywhere}
    .empty-state{padding:2rem;text-align:center;background:var(--surface);border:1px solid var(--line);border-radius:1rem}
    .empty-state h3{margin:0 0 .3rem}
    .empty-state p{margin:0;color:var(--muted)}
    .footer{padding-top:1.5rem;color:#82909d;text-align:center;font-size:.8rem}
    @media(max-width:650px){.shell{padding:1.2rem .85rem 3rem}.hero{padding-top:1.8rem}.feed-row{grid-template-columns:auto auto minmax(0,1fr)}.feed-url{grid-column:1/-1;grid-row:2}.event-card{grid-template-columns:1fr;gap:.65rem}.events-heading{align-items:start;flex-direction:column}}
  </style>
</head>
<body>
  <main class="shell">
    <div class="brand"><img src="/calsnap-icon.svg" alt=""><span>CalSnap</span></div>
    <header class="hero">
      <p class="eyebrow">Calendar preview</p>
      <h1>${escapeHtml(calendarName)}</h1>
    </header>

    <section class="panel feeds" aria-label="Calendar subscription">
      <div class="feed-row">
        <a class="button" href="${escapeHtml(subscribeUrl)}">Subscribe</a>
        <button class="copy-button" type="button" data-copy-url="${escapeHtml(feedUrl)}">Copy</button>
        <code class="feed-url" role="button" tabindex="0" aria-label="Copy calendar URL" data-copy-url="${escapeHtml(feedUrl)}">${escapeHtml(feedUrl)}</code>
      </div>
    </section>

    <section aria-labelledby="events-title">
      <div class="events-heading"><div><h2 id="events-title">Events</h2><p>Showing events in the next 90 days.</p></div><span>${events.length} ${events.length === 1 ? 'event' : 'events'}</span></div>
      <ol class="event-list">${eventMarkup}</ol>
    </section>
    <footer class="footer">Calendar links are ready to use in your calendar app.</footer>
  </main>
  <script>
    document.querySelectorAll('.event-card').forEach(card => {
      const date = card.querySelector('.event-date');
      const clock = card.querySelector('.event-clock');
      const start = new Date(clock.dataset.start);
      if (Number.isNaN(start.getTime())) return;
      date.textContent = new Intl.DateTimeFormat(undefined, {
        weekday: 'long', month: 'long', day: 'numeric', year: 'numeric',
      }).format(start);
      const timeOptions = { hour: 'numeric', minute: '2-digit' };
      let label = new Intl.DateTimeFormat(undefined, timeOptions).format(start);
      if (clock.dataset.end) {
        const end = new Date(clock.dataset.end);
        if (!Number.isNaN(end.getTime())) {
          label += ' – ' + new Intl.DateTimeFormat(undefined, timeOptions).format(end);
        }
      }
      clock.textContent = label;
    });

    async function copyCalendarUrl(value, button) {
      try {
        await navigator.clipboard.writeText(value);
      } catch (error) {
        const textArea = document.createElement('textarea');
        textArea.value = value;
        textArea.style.position = 'fixed';
        textArea.style.opacity = '0';
        document.body.appendChild(textArea);
        textArea.select();
        document.execCommand('copy');
        textArea.remove();
      }
      if (button) {
        const originalText = button.textContent;
        button.textContent = 'Copied';
        button.classList.add('copied');
        setTimeout(() => { button.textContent = originalText; button.classList.remove('copied'); }, 1800);
      }
    }
    document.querySelectorAll('[data-copy-url]').forEach(element => {
      element.addEventListener('click', () => copyCalendarUrl(element.dataset.copyUrl, element.matches('button') ? element : null));
      if (element.matches('code')) element.addEventListener('keydown', event => {
        if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); copyCalendarUrl(element.dataset.copyUrl); }
      });
    });
  </script>
</body>
</html>`);
}

async function serveCalendarPreview(request, env, calendarId) {
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return errorResponse(request, 'Request not supported', 'Open this calendar link in your browser to view it.', 405, { allow: 'GET, HEAD' });
  }

  const tokenData = await parseCalendarToken(calendarId, env);
  if (!tokenData || !tokenData.teamId || !['all', 'games'].includes(tokenData.filterType)) {
    return renderErrorPage('Calendar not found', 'This calendar link is invalid or has expired.', 404);
  }

  const teamId = tokenData.teamId;
  const customTeamName = await env[KV_NAMESPACE].get(`custom_team_name_${teamId}`);
  const calendarName = customTeamName || 'CalSnap Calendar';

  const feedUrl = new URL(request.url);
  feedUrl.pathname = `/${calendarId}.ics`;
  const feedRequest = new Request(feedUrl, {
    method: 'GET',
    headers: { Accept: 'text/calendar' },
  });
  const feedResponse = await serveCalendar(feedRequest, env, calendarId, true);
  if (!feedResponse.ok) {
    const status = feedResponse.status === 401 ? 503 : feedResponse.status;
    const title = feedResponse.status === 401 ? 'Calendar temporarily unavailable' : 'Could not load calendar';
    const message = feedResponse.status === 401
      ? 'The calendar could not be refreshed right now. Please try again shortly.'
      : 'CalSnap could not load this calendar. Please try again shortly.';
    return renderErrorPage(title, message, status);
  }

  const icsContent = await feedResponse.text();
  const now = Date.now();
  const horizon = now + 90 * 24 * 60 * 60 * 1000;
  const events = parseCalendarEvents(icsContent)
    .filter(event => event.dtstart instanceof Date && Number.isFinite(event.dtstart.getTime()))
    .filter(event => event.dtstart.getTime() >= now && event.dtstart.getTime() <= horizon)
    .sort((a, b) => a.dtstart.getTime() - b.dtstart.getTime());

  const html = renderCalendarPreview({
    calendarName,
    feedUrl: new URL(`/${calendarId}.ics`, new URL(request.url).origin).toString(),
    events,
  });

  if (request.method === 'HEAD') {
    return new Response(null, { status: html.status, headers: html.headers });
  }
  return html;
}

/**
 * Generates calendar token for team/filter combination.
 */
async function generateCalendarToken(teamId, filterType, env, teamName) {
  const clientSecret = env.TEAMSNAP_CLIENT_SECRET || 'fallback-salt';
  const data = `${teamName}:${filterType}:${clientSecret}`;
  const encoder = new TextEncoder();
  const dataBuffer = encoder.encode(data);
  const hashBuffer = await crypto.subtle.digest('SHA-256', dataBuffer);
  const hashArray = Array.from(new Uint8Array(hashBuffer));
  const hashHex = hashArray.map(b => b.toString(16).padStart(2, '0')).join('');
  return hashHex.substring(0, 32);
}

/**
 * Parses a calendar token to extract team ID and filter type.
 */
async function parseCalendarToken(token, env) {
  const mapping = await env[KV_NAMESPACE].get(`calendar_token:${token}`);
  return mapping ? JSON.parse(mapping) : null;
}

/**
 * Helper function to generate custom event titles.
 * @param {Object} eventData - The event data from TeamSnap API
 * @param {string} teamId - The team ID
 * @param {Object} env - The Cloudflare Workers environment containing KV bindings
 * @param {string} actualTeamName - The actual team name from TeamSnap
 * @returns {Promise<string>} The formatted event title
 */
async function generateEventTitle(eventData, teamId, env, actualTeamName) {
  const customName = env ? await env[KV_NAMESPACE].get(`custom_team_name_${teamId}`) : null;
  const removeOpponentNames = env ? await env[KV_NAMESPACE].get(`remove_opponent_names_${teamId}`) : null;
  return generateEventTitleSync(eventData, customName, actualTeamName, removeOpponentNames === 'true');
}

/**
 * Synchronous helper function to generate custom event titles.
 * @param {Object} event - The event data
 * @param {string|null} customTeamName - Custom team name override
 * @param {string} actualTeamName - The actual team name from TeamSnap
 * @param {boolean} removeOpponentNames - Whether to hide opponent names from game titles
 * @returns {string} The formatted event title
 */
function generateEventTitleSync(event, customTeamName, actualTeamName, removeOpponentNames = false) {
  const teamName = customTeamName || actualTeamName || 'Team';

  const originalTitle = event.formatted_title_for_multi_team || event.formatted_title || event.name || 'Untitled Event';

  const isGame = event.game_type === 'Game' || event.opponent_name;

  if (isGame && event.opponent_name) {
    // If removeOpponentNames is enabled, use simple "Team: Game" format
    if (removeOpponentNames) {
      return `${teamName}: Game`;
    }
    return `${teamName} vs. ${event.opponent_name}`;
  } else if (isGame) {
    // For games without opponent data, keep original title format regardless of removeOpponentNames setting
    let title = originalTitle;
    if (actualTeamName && customTeamName) {
      title = title.replace(new RegExp(actualTeamName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi'), customTeamName);
    }
    return title;
  } else {
    let title = originalTitle;
    if (actualTeamName && customTeamName) {
      title = title.replace(new RegExp(actualTeamName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi'), customTeamName);
    }
    return title;
  }
}

/**
 * Helper function to fetch data from TeamSnap API, handling token refresh.
 */
async function fetchTeamSnapResponse(endpoint, env, options = {}) {
  const accessToken = await getAccessToken(env);
  if (!accessToken) throw new AuthError('No valid access token');

  const requestWithToken = token => {
    const headers = new Headers(options.headers || {});
    headers.set('Authorization', `Bearer ${token}`);
    if (!headers.has('Accept')) headers.set('Accept', 'application/json');

    const url = endpoint.startsWith('http') ? endpoint : `${TEAMSNAP_API_URL}${endpoint}`;
    return fetch(url, { ...options, headers });
  };

  const response = await requestWithToken(accessToken);

  if (response.status === 401) {
    console.log('Token rejected, attempting refresh...');
    const newToken = await getAccessToken(env, accessToken);
    if (!newToken) throw new AuthError('Token refresh failed');
    const retryResponse = await requestWithToken(newToken);
    if (retryResponse.status === 401) {
      await callTeamSnapAuth(env, 'invalidate', { accessToken: newToken });
      throw new AuthError('Token invalid after refresh');
    }
    return retryResponse;
  }

  return response;
}

async function fetchTeamSnapData(endpoint, env) {
  const response = await fetchTeamSnapResponse(endpoint, env);
  return response.ok ? await response.json() : null;
}

function getTeamSnapItemFields(item) {
  return Object.fromEntries((item?.data || []).map(field => [field.name, field.value]));
}

function normalizeReminderPreference(value) {
  return ['team', 'member', 'none'].includes(value) ? value : 'team';
}

async function loadTeamScheduleReminders(teamId, env) {
  const response = await fetchTeamSnapData(
    `/members_preferences/search?team_id=${encodeURIComponent(teamId)}`,
    env
  );
  const preferenceItem = response?.collection?.items?.[0];
  if (!preferenceItem) return null;

  const fields = getTeamSnapItemFields(preferenceItem);
  return {
    game: normalizeReminderPreference(fields.game_reminder_preference),
    event: normalizeReminderPreference(fields.event_reminder_preference),
  };
}

// =============================================================================
// SIMPLE OAUTH IMPLEMENTATION
// =============================================================================

/**
 * Check if user is authenticated.
 */
async function isAuthenticated(env) {
  return !!(await getAccessToken(env));
}

function getAllowedUserEmails(env) {
  return String(env.ALLOWED_USER_EMAIL || '').split(',')
    .map(email => email.trim().toLowerCase()).filter(Boolean);
}

function isAllowedUserEmail(email, env) {
  return typeof email === 'string' && getAllowedUserEmails(env).includes(email.trim().toLowerCase());
}

function getCookieValue(request, cookieName) {
  const cookieHeader = request.headers.get('Cookie') || '';
  const prefix = `${cookieName}=`;
  const cookie = cookieHeader.split(';').map(value => value.trim())
    .find(value => value.startsWith(prefix));
  return cookie ? cookie.slice(prefix.length) : null;
}

async function getSettingsSessionId(request, env) {
  const sessionId = getCookieValue(request, SETTINGS_SESSION_COOKIE);
  if (!sessionId || !/^[0-9a-f-]{36}$/i.test(sessionId) || !env.ALLOWED_USER_EMAIL) return null;

  const sessionEmail = await env[KV_NAMESPACE].get(`settings_session:${sessionId}`);
  return isAllowedUserEmail(sessionEmail, env) ? sessionId : null;
}

async function hasSettingsSession(request, env) {
  return !!(await getSettingsSessionId(request, env));
}

async function clearSettingsSessions(env) {
  let cursor;
  do {
    const options = cursor
      ? { prefix: 'settings_session:', cursor }
      : { prefix: 'settings_session:' };
    const page = await env[KV_NAMESPACE].list(options);
    await Promise.all(page.keys.map(key => env[KV_NAMESPACE].delete(key.name)));
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
}

/**
 * Start OAuth authorization flow.
 */
function startOAuth(request, env) {
  const { TEAMSNAP_CLIENT_ID } = env;
  const workerUrl = new URL(request.url).origin;

  const params = new URLSearchParams({
    client_id: TEAMSNAP_CLIENT_ID,
    redirect_uri: `${workerUrl}/auth-callback`,
    response_type: 'code',
    scope: 'read write',
  });

  const authorizationUrl = `${TEAMSNAP_OAUTH_URL}?${params.toString()}`;
  return Response.redirect(authorizationUrl, 302);
}

/**
 * Handle OAuth callback.
 */
async function handleOAuthCallback(request, env) {
  const url = new URL(request.url);
  const code = url.searchParams.get('code');

  if (!code) {
    return errorResponse(request, 'Sign-in was not completed', 'TeamSnap did not complete sign-in. Please try again and approve access to CalSnap.', 400, { actionHref: '/auth', actionLabel: 'Try signing in again' });
  }

  try {
    const workerUrl = url.origin;

    const response = await fetch(TEAMSNAP_TOKEN_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code: code,
        redirect_uri: `${workerUrl}/auth-callback`,
        client_id: env.TEAMSNAP_CLIENT_ID,
        client_secret: env.TEAMSNAP_CLIENT_SECRET,
      }),
    });

    if (!response.ok) {
      const errorText = await response.text();
      console.error('Token exchange failed:', response.status, errorText);
      return errorResponse(request, 'Could not sign in', 'CalSnap could not complete your TeamSnap sign-in. Please try again shortly.', 502, { actionHref: '/auth', actionLabel: 'Try signing in again' });
    }

    const tokenData = await response.json();

    // Check the account before replacing the shared TeamSnap token.
    const userResponse = await fetch(`${TEAMSNAP_API_URL}/me`, {
      headers: {
        Authorization: `Bearer ${tokenData.access_token}`,
        'Accept': 'application/json',
      },
    });

    if (!userResponse.ok) {
      return errorResponse(request, 'Could not verify your account', 'CalSnap could not check your TeamSnap account. Please try signing in again shortly.', 502, { actionHref: '/auth', actionLabel: 'Try signing in again' });
    }

    const userData = await userResponse.json();
    const user = userData?.collection?.items?.[0];
    const userFields = getTeamSnapItemFields(user);
    if (!getAllowedUserEmails(env).length) {
      return errorResponse(request, 'CalSnap is not ready', 'Account access has not been configured. Contact the CalSnap owner for help.', 503);
    }
    if (!isAllowedUserEmail(userFields.email, env)) {
      return errorResponse(request, 'This account does not have access', 'CalSnap is private. The TeamSnap account you signed in with is not permitted to use it. Sign in with an authorized account, or contact the CalSnap owner to request access.', 403, { actionHref: '/auth', actionLabel: 'Try another TeamSnap account' });
    }

    // The first permitted account owns the shared calendar connection. Additional
    // permitted accounts get settings sessions without replacing its credentials.
    if (userFields.email.trim().toLowerCase() === getAllowedUserEmails(env)[0]) {
      await clearSettingsSessions(env);
      await callTeamSnapAuth(env, 'connect', { tokenData });
      await env[KV_NAMESPACE].put('oauth_user_info', JSON.stringify(userData));
    } else if (!(await isAuthenticated(env))) {
      return errorResponse(request, 'Calendar connection needs attention', 'The CalSnap owner needs to reconnect TeamSnap before you can use these settings. Please contact the owner and try again afterward.', 503);
    }

    const sessionId = crypto.randomUUID();
    await env[KV_NAMESPACE].put(`settings_session:${sessionId}`, userFields.email, {
      expirationTtl: SETTINGS_SESSION_TTL_SECONDS,
    });

    console.log('OAuth successful, redirecting to settings');
    return new Response(null, {
      status: 302,
      headers: {
        Location: `${workerUrl}/settings`,
        'Set-Cookie': `${SETTINGS_SESSION_COOKIE}=${sessionId}; Path=/; Max-Age=${SETTINGS_SESSION_TTL_SECONDS}; HttpOnly; Secure; SameSite=Lax`,
      },
    });

  } catch (error) {
    console.error('OAuth callback error:', error);
    return errorResponse(request, 'Could not sign in', 'CalSnap could not complete your TeamSnap sign-in. Please try again shortly.', 502, { actionHref: '/auth', actionLabel: 'Try signing in again' });
  }
}

// =============================================================================
// API ENDPOINTS
// =============================================================================

/**
 * Handle API requests.
 */
async function handleApiRequest(request, env) {
  const url = new URL(request.url);
  const path = url.pathname;

  // Require both the connected TeamSnap account and its browser owner session.
  if (!(await hasSettingsSession(request, env)) || !(await isAuthenticated(env))) {
    return new Response(JSON.stringify({ error: 'Your CalSnap session has expired. Sign in to TeamSnap again to continue.', auth_required: true }), {
      status: 401,
      headers: { 'Content-Type': 'application/json' }
    });
  }

  if (path === '/api/teams') {
    return handleTeamsApi(request, env);
  }

  if (path === '/api/team-settings') {
    return handleTeamSettingsApi(request, env);
  }

  if (path === '/api/team-reminders') {
    return handleTeamRemindersApi(request, env);
  }

  return errorResponse(request, 'Page not found', 'This CalSnap page could not be found. Check the link or return to your settings.', 404);
}

/**
 * Handle teams API endpoint.
 */
async function handleTeamsApi(request, env) {
  try {
    const userData = await fetchTeamSnapData('/me', env);

    if (!userData || !userData.collection || !userData.collection.items || !userData.collection.items[0]) {
      return new Response(JSON.stringify({ error: 'CalSnap could not load your TeamSnap account. Please try again shortly.' }), {
        status: 500,
        headers: { 'Content-Type': 'application/json' }
      });
    }

    const user = userData.collection.items[0];
    const userEmail = user.data.find(d => d.name === 'email')?.value;
    const userId = user.data.find(d => d.name === 'id')?.value;

    // Validate user email against allowed email
    if (!getAllowedUserEmails(env).length) {
      return errorResponse(request, 'CalSnap is not ready', 'Account access has not been configured. Contact the CalSnap owner for help.', 503);
    }
    if (!isAllowedUserEmail(userEmail, env)) {
      return errorResponse(request, 'This account does not have access', 'Your TeamSnap account is not permitted to use CalSnap. Sign in with an authorized account, or contact the CalSnap owner to request access.', 403);
    }

    // Get teams
    const teamsResponse = await fetchTeamSnapData(`/teams/active?user_id=${userId}`, env);

    if (!teamsResponse || !teamsResponse.collection) {
      return new Response(JSON.stringify({ error: 'CalSnap could not load your teams from TeamSnap. Please try again shortly.' }), {
        status: 500,
        headers: { 'Content-Type': 'application/json' }
      });
    }

    const teams = teamsResponse.collection.items || [];
    const url = new URL(request.url);
    const workerUrl = url.origin;

    const teamsWithCalendars = await Promise.all(teams.map(async (team) => {
      const teamData = {};
      team.data.forEach(d => {
        teamData[d.name] = d.value;
      });

      // Get custom team name and opponent name removal setting
      const customName = await env[KV_NAMESPACE].get(`custom_team_name_${teamData.id}`);
      const removeOpponentNames = await env[KV_NAMESPACE].get(`remove_opponent_names_${teamData.id}`);
      const scheduleReminders = await loadTeamScheduleReminders(teamData.id, env);

      // Generate calendar tokens
      const allEventsToken = await generateCalendarToken(teamData.id, 'all', env, teamData.name);
      const gamesOnlyToken = await generateCalendarToken(teamData.id, 'games', env, teamData.name);

      // Store token mappings
      await env[KV_NAMESPACE].put(`calendar_token:${allEventsToken}`, JSON.stringify({
        teamId: teamData.id,
        filterType: 'all'
      }), { expirationTtl: 31536000 });

      await env[KV_NAMESPACE].put(`calendar_token:${gamesOnlyToken}`, JSON.stringify({
        teamId: teamData.id,
        filterType: 'games'
      }), { expirationTtl: 31536000 });

      return {
        id: teamData.id,
        name: teamData.name,
        divisionName: teamData.division_name || null,
        seasonName: teamData.season_name || null,
        customName: customName,
        removeOpponentNames: removeOpponentNames === 'true',
        scheduleReminders,
        calendars: {
          all: `${workerUrl}/${allEventsToken}.ics`,
          games: `${workerUrl}/${gamesOnlyToken}.ics`
        }
      };
    }));

    return new Response(JSON.stringify({
      user: { email: userEmail },
      teams: teamsWithCalendars
    }), {
      headers: { 'Content-Type': 'application/json' }
    });

  } catch (error) {
    if (error instanceof AuthError) {
      return new Response(JSON.stringify({ error: 'Your CalSnap session has expired. Sign in to TeamSnap again to continue.', auth_required: true }), {
        status: 401,
        headers: { 'Content-Type': 'application/json' }
      });
    }
    console.error('Teams API error:', error);
    return new Response(JSON.stringify({ error: 'CalSnap could not load your teams. Please try again shortly.' }), {
      status: 500,
      headers: { 'Content-Type': 'application/json' }
    });
  }
}

/**
 * Handle team settings API endpoint.
 */
async function handleTeamSettingsApi(request, env) {
  if (request.method === 'GET') {
    const url = new URL(request.url);
    const teamId = url.searchParams.get('teamId');

    if (!teamId) {
      return new Response(JSON.stringify({ error: 'Missing teamId' }), {
        status: 400,
        headers: { 'Content-Type': 'application/json' }
      });
    }

    const customName = await env[KV_NAMESPACE].get(`custom_team_name_${teamId}`);
    const removeOpponentNames = await env[KV_NAMESPACE].get(`remove_opponent_names_${teamId}`);

    return new Response(JSON.stringify({
      customName,
      removeOpponentNames: removeOpponentNames === 'true'
    }), {
      headers: { 'Content-Type': 'application/json' }
    });
  }

  if (request.method === 'POST') {
    const { teamId, customName, removeOpponentNames } = await request.json();

    if (!teamId) {
      return new Response(JSON.stringify({ error: 'Missing teamId' }), {
        status: 400,
        headers: { 'Content-Type': 'application/json' }
      });
    }

    if (customName) {
      await env[KV_NAMESPACE].put(`custom_team_name_${teamId}`, customName);
    } else {
      await env[KV_NAMESPACE].delete(`custom_team_name_${teamId}`);
    }

    // Handle removeOpponentNames setting
    if (removeOpponentNames !== undefined) {
      if (removeOpponentNames) {
        await env[KV_NAMESPACE].put(`remove_opponent_names_${teamId}`, 'true');
      } else {
        await env[KV_NAMESPACE].delete(`remove_opponent_names_${teamId}`);
      }
    }

    // Invalidate cached calendars when settings change
    // We need to get the team name to regenerate tokens
    let teamName = null;
    try {
      const teamData = await fetchTeamSnapData(`/teams/${teamId}`, env);
      if (teamData?.collection?.items?.length > 0) {
        teamName = teamData.collection.items[0].data.find(d => d.name === 'name').value;
      }
    } catch {
      // Cache invalidation is best-effort; don't fail the settings save
    }

    if (teamName) {
      const allEventsToken = await generateCalendarToken(teamId, 'all', env, teamName);
      const gamesOnlyToken = await generateCalendarToken(teamId, 'games', env, teamName);

      await env[KV_NAMESPACE].delete(`calendar_${allEventsToken}`);
      await env[KV_NAMESPACE].delete(`calendar_${allEventsToken}_lastupdate`);
      await env[KV_NAMESPACE].delete(`calendar_${gamesOnlyToken}`);
      await env[KV_NAMESPACE].delete(`calendar_${gamesOnlyToken}_lastupdate`);
    }

    return new Response(JSON.stringify({ success: true }), {
      headers: { 'Content-Type': 'application/json' }
    });
  }

  return errorResponse(request, 'Request not supported', 'This action does not support that request method.', 405, { allow: 'GET, POST' });
}

/**
 * Save personal game and event reminder preferences to the TeamSnap member profile.
 */
async function handleTeamRemindersApi(request, env) {
  if (request.method !== 'POST') {
    return errorResponse(request, 'Request not supported', 'Use the reminder settings form to save your preferences.', 405, { allow: 'POST' });
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return new Response(JSON.stringify({ error: 'Invalid JSON body' }), {
      status: 400,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return new Response(JSON.stringify({ error: 'Invalid reminder preferences' }), {
      status: 400,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  const teamId = String(body.teamId || '').trim();
  if (!/^\d+$/.test(teamId)) {
    return new Response(JSON.stringify({ error: 'A valid teamId is required' }), {
      status: 400,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  const validPreferences = new Set(['team', 'member', 'none']);
  const updates = {};
  if (body.gameReminderPreference !== undefined) {
    if (!validPreferences.has(body.gameReminderPreference)) {
      return new Response(JSON.stringify({ error: 'Invalid game reminder preference' }), {
        status: 400,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    updates.game_reminder_preference = body.gameReminderPreference;
  }
  if (body.eventReminderPreference !== undefined) {
    if (!validPreferences.has(body.eventReminderPreference)) {
      return new Response(JSON.stringify({ error: 'Invalid event reminder preference' }), {
        status: 400,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    updates.event_reminder_preference = body.eventReminderPreference;
  }
  if (Object.keys(updates).length === 0) {
    return new Response(JSON.stringify({ error: 'No reminder preferences were provided' }), {
      status: 400,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  try {
    const userData = await fetchTeamSnapData('/me', env);
    const user = userData?.collection?.items?.[0];
    const userFields = getTeamSnapItemFields(user);
    const userEmail = userFields.email;
    const userId = userFields.id;

    if (!isAllowedUserEmail(userEmail, env)) {
      return new Response(JSON.stringify({ error: 'Your TeamSnap account is not permitted to use CalSnap. Sign in with an authorized account, or contact the CalSnap owner to request access.' }), {
        status: 403,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    // Confirm this team is one of the authorized user's active teams before
    // writing through the shared TeamSnap OAuth token.
    const teamsResponse = await fetchTeamSnapData(
      `/teams/active?user_id=${encodeURIComponent(userId)}`,
      env
    );
    const hasTeam = (teamsResponse?.collection?.items || []).some(team =>
      String(getTeamSnapItemFields(team).id) === teamId
    );
    if (!hasTeam) {
      return new Response(JSON.stringify({ error: 'Team not found' }), {
        status: 404,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    const preferencesResponse = await fetchTeamSnapData(
      `/members_preferences/search?team_id=${encodeURIComponent(teamId)}`,
      env
    );
    const preferenceItem = preferencesResponse?.collection?.items?.[0];
    if (!preferenceItem?.href) {
      return new Response(JSON.stringify({ error: 'TeamSnap reminder preferences are unavailable' }), {
        status: 404,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    const itemUrl = new URL(preferenceItem.href);
    const apiBase = new URL(TEAMSNAP_API_URL);
    if (itemUrl.origin !== apiBase.origin || !itemUrl.pathname.startsWith(`${apiBase.pathname}/`)) {
      return new Response(JSON.stringify({ error: 'CalSnap could not load your reminder preferences from TeamSnap. Please try again shortly.' }), {
        status: 502,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    const fields = Object.entries(updates).map(([name, value]) => ({ name, value }));
    fields.push({ name: 'type', value: 'member_preferences' });
    const saveResponse = await fetchTeamSnapResponse(itemUrl.toString(), env, {
      method: 'PATCH',
      headers: {
        Accept: 'application/vnd.collection+json',
        'Content-Type': 'application/vnd.collection+json',
      },
      body: JSON.stringify({ template: { data: fields } }),
    });

    if (!saveResponse.ok) {
      console.error('TeamSnap reminder preference update failed:', saveResponse.status);
      return new Response(JSON.stringify(saveResponse.status === 403 ? {
        error: 'Reconnect TeamSnap to grant permission to save reminder preferences, then try saving again.',
        reauthorize_url: '/auth',
      } : { error: 'TeamSnap could not save these reminder preferences' }), {
        status: saveResponse.status === 403 ? 403 : 502,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    return new Response(JSON.stringify({
      success: true,
      scheduleReminders: {
        game: updates.game_reminder_preference,
        event: updates.event_reminder_preference,
      },
    }), {
      headers: { 'Content-Type': 'application/json' },
    });
  } catch (error) {
    if (error instanceof AuthError) {
      return new Response(JSON.stringify({ error: 'Your CalSnap session has expired. Sign in to TeamSnap again to continue.', auth_required: true }), {
        status: 401,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    console.error('Team reminder settings error:', error);
    return new Response(JSON.stringify({ error: 'Failed to save reminder preferences' }), {
      status: 500,
      headers: { 'Content-Type': 'application/json' },
    });
  }
}

// =============================================================================
// MAIN REQUEST HANDLER
// =============================================================================

export default {
  async fetch(request, env, ctx) {
    let response;
    try {
      response = await handleRequest(request, env, ctx);
    } catch (error) {
      console.error('CalSnap request failed:', error);
      response = error instanceof UnavailableError
        ? errorResponse(request, 'TeamSnap is not responding', 'CalSnap could not renew its TeamSnap connection. Please try again shortly.', 503)
        : errorResponse(request, 'Something went wrong', 'CalSnap could not complete this request. Please try again shortly. If the problem continues, contact the CalSnap owner.', 500);
    }
    if (response.status >= 400 && request.headers.get('Accept')?.includes('text/html') &&
        response.headers.get('Content-Type')?.includes('application/json')) {
      const problem = await response.json();
      const signIn = response.status === 401 || response.status === 403;
      response = renderErrorPage(problem.title || (signIn ? 'Could not access CalSnap' : 'Could not complete this request'),
        problem.error, response.status, {
          actionHref: signIn ? '/auth' : '/settings',
          actionLabel: signIn ? 'Sign in to TeamSnap' : 'Open CalSnap',
          allow: response.headers.get('Allow'),
        });
    }
    return request.method === 'HEAD'
      ? new Response(null, { status: response.status, headers: response.headers })
      : response;
  }
};

async function handleRequest(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname;

    // Handle API requests
    if (path.startsWith('/api/')) {
      return handleApiRequest(request, env);
    }

    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return errorResponse(request, 'Request not supported', 'Open this CalSnap page in your browser to continue.', 405, { allow: 'GET, HEAD' });
    }

    // Handle public calendar previews, e.g. /{calendar-token}/preview
    const previewMatch = path.match(/^\/([^/]+)\/preview\/?$/);
    if (previewMatch) {
      return serveCalendarPreview(request, env, previewMatch[1]);
    }

    // Handle iCalendar requests (public, no auth required)
    if (path.endsWith('.ics')) {
      const calendarId = path.substring(1, path.length - 4);
      return serveCalendar(request, env, calendarId);
    }

    // Handle text viewing of calendar (public, no auth required)
    if (path.endsWith('.txt')) {
      const calendarId = path.substring(1, path.length - 4);
      return serveCalendar(request, env, calendarId, true); // true = format as text
    }

    // Handle OAuth callback
    if (path === '/auth-callback') {
      return handleOAuthCallback(request, env);
    }

    // Allow an existing session to reconnect with the permissions needed to save reminders.
    if (path === '/auth') {
      return startOAuth(request, env);
    }

    // Handle logout
    if (path === '/logout') {
      const sessionId = await getSettingsSessionId(request, env);
      if (sessionId) {
        const sessionKey = `settings_session:${sessionId}`;
        const email = await env[KV_NAMESPACE].get(sessionKey);
        // Only the connection owner can disconnect the shared calendar.
        if (email?.trim().toLowerCase() === getAllowedUserEmails(env)[0]) {
          await clearSettingsSessions(env);
          await callTeamSnapAuth(env, 'disconnect');
        } else {
          await env[KV_NAMESPACE].delete(sessionKey);
        }
      }
      return new Response(`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Signed out – CalSnap</title>
  <link rel="stylesheet" href="https://cdn.jsdelivr.net/npm/@picocss/pico@2/css/pico.min.css">
</head>
<body>
  <main class="container" style="max-width:480px;margin-top:4rem;text-align:center;">
    <img src="/calsnap-icon.svg" alt="CalSnap" width="64" height="64" style="margin-bottom:1rem;">
    <h2>You've been signed out</h2>
    <p>Your CalSnap session has been cleared.</p>
    <a href="/" role="button">Sign back in</a>
  </main>
</body>
</html>`, {
        headers: {
          'Content-Type': 'text/html;charset=UTF-8',
          'Set-Cookie': `${SETTINGS_SESSION_COOKIE}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax`,
        },
      });
    }

    // Handle root page - smart routing
    if (path === '/') {
      const authenticated = await hasSettingsSession(request, env) && await isAuthenticated(env);
      if (authenticated) {
        return Response.redirect(`${url.origin}/settings`, 302);
      } else {
        return startOAuth(request, env);
      }
    }

    // Handle settings page
    if (path === '/settings') {
      const authenticated = await hasSettingsSession(request, env) && await isAuthenticated(env);
      if (!authenticated) {
        return startOAuth(request, env);
      }

      // Serve settings.html from assets
      return env.ASSETS.fetch(new Request(`${url.origin}/settings.html`, request));
    }

    return errorResponse(request, 'Page not found', 'This CalSnap page could not be found. Check the link or return to your settings.', 404);
}
