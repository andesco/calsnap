<div align="center">
  <img src="calsnap-icon.svg" alt="CalSnap Logo" width="128" height="128">

  <h1>CalSnap<br /><small>Custom TeamSnap Calendars</small></h1>
</div>

CalSnap serves custom team calendar that are more detailed, clear, and usable. CalSnap deploys as a Cloudflare Worker (serverless function), connects to your TeamSnap account, and serves `.ics` iCalendar subscriptions for each team.

**“TeamSnap already has calendars! Why use this?”**

While TeamSnap supports calendar subscriptions, events lack useful information, team names are too long, and descriptions are messy.

CalSnap uses the TeamSnap API so that your calendars include:

- a custom team name (shorter or more descriptive)
- links to individual TeamSnap event pages
- arrival times (minutes early)
- event notes by team manager or coach
- venue addresses and map-aware locations when TeamSnap provides valid coordinates

You can also change your personal TeamSnap game and event reminder email preferences directly in CalSnap.

When a venue has valid latitude and longitude values, CalSnap emits the Apple Calendar extension `X-APPLE-STRUCTURED-LOCATION` to ensure Apple Calendar displays the location on a map with the correct title. It also emits the standard `GEO` property, so clients other than Apple Calendar can use the coordinates, with the text `LOCATION` value as a fallback.

![Apple Calendar map example](assets/map-example.png)

> Thanks to [Fastmail’s Text-JSCalendar](https://github.com/fastmail/Text-JSCalendar) and [@brong](https://github.com/brong) for their work on Apple calendar interoperability.

Try the [CalSnap settings demo](https://andesco.github.io/calsnap/) to see how you can customize your TeamSnap team calendars:

<div align="center">

## <a href="https://andesco.github.io/calsnap/">demo: CalSnap settings</a>

#### Calendar Event Titles:
<table>
  <tr>
      <td><b>CalSnap
      <td><b>TeamSnap
  <tr>
    <td>Leafs vs. Forest Hill Knights
    <td>North Toronto Leafs 2014 U12 AAA…
  <tr>
    <td>Leafs vs. East York Lynx
    <td>North Toronto Leafs 2014 U12 AAA…
  <tr>
    <td>Leafs: Game
    <td>North Toronto Leafs 2014 U12 AAA…
</table>

#### Calendar Event Details:

<table>
   <tr>
      <td><b>CalSnap
      <td><b>TeamSnap
   <tr>
      <td>
         Leafs vs. Forest Hill Knights<br />
         GitHub Arena<br />
         101 Command Line Ave.<br />
      <td>
         North Toronto Leafs 2014 U12 AAA…<br />
         101 Command Line Ave.<br />
         &nbsp;
   <tr>
      <td>
         Away at Forest Hill Knights<br />
         Uniform: White<br />
         GitHub Arena<br />
         Rink B<br />
         Arrival: 1:20 PM · 40 min.<br />
         Notes: limited parking<br />
         <a href="https://go.teamsnap.com/12345/schedule/view_event/67890">TeamSnap event page link</a>
      <td>
         Location: GitHub Arena - Rink B<br />
         Uniform: White (Arrival Time: 1:20<br />
         PM (Eastern Time (US & Canada)))<br />
         &nbsp;<br />
         &nbsp;<br />
         &nbsp;<br />
         &nbsp;<br />
</table>

</div>

## Reminder Emails

Use the CalSnap settings page (`/settings`) to change reminder email preferences for each team:

1. Find your team’s **Reminder Emails** section, above **Calendar**.
2. Choose a preference separately for **Game reminder** and **Event reminders**:
   - **Use team default** follows the team’s reminder settings.
   - **Send reminder email** enables your personal reminder emails.
   - **Don’t send reminder email** turns off your personal reminder emails.
3. Click **Save** in the **Reminder Emails** section. Changes are saved to TeamSnap.

These settings affect automatic game and event reminders only. Schedule changes and team messages are unaffected.

If CalSnap asks you to reconnect, use **Reconnect TeamSnap** (or visit `/auth`) and approve access, then try saving again. CalSnap requests read and write access so it can load your teams and update your reminder preferences.


## Setup

### step 1. Deploy Cloudflare Worker

#### option A: Cloudflare Dashboard

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/andesco/calsnap)

1. <nobr>Workers & Pages</nobr> ⇢ <nobr>Create an application</nobr> ⇢ <nobr>[Clone a repository](https://dash.cloudflare.com/?to=/:account/workers-and-pages/create/deploy-to-workers)</nobr>
2. Git repository URL:
    ```
    http://github.com/andesco/calsnap
    ```

#### option B: Wrangler CLI

1. Clone the repository:
    ```bash
    git clone https://github.com/andesco/calsnap.git
    cd calsnap
    npm install
    ```

2. Set your environment variables in `wrangler.toml`, then deploy: \
   `npx wrangler deploy` \
   Wrangler creates the KV namespace and writes its ID to `wrangler.toml`. Do not commit that ID to a public repository.

   To use an existing namespace, copy `wrangler.toml` to `wrangler.local.toml`, add the namespace `id` to the copy, and run `npx wrangler deploy --config wrangler.local.toml`.

> [!Note]
> Note the URL of your new worker: \
  <nobr>`https://calsnap.{subdomain}.workers.dev`</nobr>


### step 2. Create TeamSnap Application

1. [TeamSnap authentication](https://auth.teamsnap.com/) ⇢ [Your Account](https://auth.teamsnap.com/) ⇢ [Your Applications](https://auth.teamsnap.com/oauth/applications) ⇢ [New Application](https://auth.teamsnap.com/oauth/applications/new)

2. Name: `TeamSnap Custom Calendar` \
   Description: `Cloudflare Worker` \
   Redirect URI: <nobr>`https://calsnap.{subdomain}.workers.dev`</nobr>

3. Client ID: `{your Client ID}` \
   Client Secret: `{your Client Secret}`
   
### step 3. Setup Cloudflare Worker

#### option a: Cloudflare Dashboard

1. [Workers & Pages](https://dash.cloudflare.com/?to=/:account/workers-and-pages/) ⇢ `{worker}` ⇢ Settings: <nobr>Variables and Secrets: Add:</nobr>
2.  Type: `Text`\
    Variable name: `TEAMSNAP_CLIENT_ID`\
    Value: `{your Client ID}`
3.  Type: `Secret`\
    Variable name: `TEAMSNAP_CLIENT_SECRET`\
    Value: `{your Client Secret}`

#### option b: Wrangler CLI

1. set your environment variables `wrangler.toml`:
    ```toml wrangler.toml
    [vars]
    ALLOWED_USER_EMAIL = "{your TeamSnap email}"
    TEAMSNAP_CLIENT_ID = "{your Client ID}"
    ```
2. Set your secrets with Wrangler CLI:
    ```bash
    wrangler secret put TEAMSNAP_CLIENT_SECRET
    ```
### step 4.

1. Open your Cloudflare Worker in a browser:
<nobr>`https://calsnap.{subdomain}.workers.dev`</nobr>
2. Authenticate with TeamSnap.

&nbsp;

## Authentication

CalSnap uses TeamSnap OAuth. On first visit the worker redirects you to TeamSnap to authorize, then stores tokens in a Cloudflare Durable Object, which refreshes them one request at a time.

- **Login:** visit the root URL — you’ll be redirected to TeamSnap automatically.
- **Logout:** visit `/logout` to clear your session. When the connection owner (the first allowed email) logs out, CalSnap also removes the shared TeamSnap tokens and all other sessions.

If your tokens become stale, the worker refreshes them. It clears them, and asks you to sign in again, only when TeamSnap rejects them. A temporary TeamSnap failure keeps the connection.

&nbsp;

## Required Environment Variables

- **`ALLOWED_USER_EMAIL`**
  - Plain Text
  - Comma-separated TeamSnap email addresses permitted to access settings, for example `owner@example.com,guest@example.com`. A single email still works. The first address owns the shared TeamSnap calendar connection; additional permitted users can access its settings without replacing that connection.
- **`TEAMSNAP_CLIENT_ID`**
  - Plain Text
  - lient ID from your TeamSnap OAuth application.
- **`TEAMSNAP_CLIENT_SECRET`**
  - Encrypted Secret
  - Client Secret from your TeamSnap OAuth application.

## Configuration Files

The repository has two public templates:

- `wrangler.toml`: used by the Deploy to Cloudflare button, `npm run deploy`, and `npm run dev`.
- `cloudflare.config.ts`: used by the `cf` CLI.

When you change a binding, variable name, or compatibility date, change both files. The KV binding has no ID in either file, so that Cloudflare can [create the namespace automatically](https://developers.cloudflare.com/workers/wrangler/configuration/#automatic-provisioning). Do not add an empty `id`. Do not commit real values to these files.

To use your own values with `cf`, create `cloudflare.local.config.ts` with the same default export as `cloudflare.config.ts`. It is gitignored. `npm run deploy:local` and `npm run dev:local` require it. When it exists, `npm run deploy` stops, so that the blank template values cannot replace your own. Only a missing file is ignored by the template; an error inside it stops the command.

Use one tool to deploy a given Worker. The two files declare the Durable Object differently, and a change of tool on a live Worker is not tested.

Wrangler requires Node.js 22 or later. `cf` requires Node.js 22.23, 24.22, or 26.12, or a later release in the same major version.

## Cache Control

CalSnap caches the generated calendar for up to 1 hour to improve performance and reduce API calls. Changes made in TeamSnap, including cancelled games, can take up to an hour to appear in CalSnap. Calendar apps then refresh subscriptions on their own schedule, so a change can take longer to show up in your calendar. You can control caching behavior with URL query parameters:

#### Query Parameters

- **`?cache=off`** \
  bypass reading from cache (still writes new data to cache)

- **`?refresh=true`** \
  force cache refresh (clears old cache and regenerates)

> [!TIP]
> Use `refresh=true` when you need fresh data immediately after making changes in CalSnap or TeamSnap.

## Deep Links & Mobile App Integration

CalSnap includes `go.teamsnap.com` links in calendar events that should open in the TeamSnap mobile app via Universal Links (iOS) or App Links (Android).

#### Supported Universal Link Patterns

According to TeamSnap’s app association configuration ([apple-app-site-association](https://go.teamsnap.com/.well-known/apple-app-site-association)), these URL patterns are supported:

- `https://go.teamsnap.com/PodAccess/*`
- `https://go.teamsnap.com/{teamId}/home/`
- `https://go.teamsnap.com/{teamId}/assignments/`
- `https://go.teamsnap.com/{teamId}/roster/`
- `https://go.teamsnap.com/paywall*`
- `https://go.teamsnap.com/tab/content`
- `https://go.teamsnap.com/content/item`

These patterns are not fully supported by TeamSnap mobile apps. Based on testing, the TeamSnap app:

- will open when clicking these links;
- will not navigate to the specified team, tab, or event.

CalSnap uses event-specific URLs in the format:
```
https://go.teamsnap.com/{teamId}/schedule/view_event/{eventId}
```

This link will open the specified event in a browser, but not in the TeamSnap app. This is a limitation of TeamSnap’s current deep linking implementation.

[demo]: https://andesco.github.io/calsnap/
