# Direct picture to the mosque's screens

During a live the studio composes the picture and sits on the same network as the TVs. A screen that asks gets the
picture straight from here by WebRTC. Only the signalling (a few SDP texts) goes through the back office. The server side
and the TV page are described in `docs/screen-receiver.md` of the sada repository.

## How it works

- `LiveEventsLoop` (`src/core/live/live-events.ts`) holds one long poll, `GET /studio/live/events`, while a live is sent.
  It brings three things: the live state changed, a screen asks for the picture, a screen left. The main process makes
  the calls, because it holds the device secret (`src/main/live-events.ts`).
- `DirectScreens` (`src/core/transport/direct-screens.ts`) opens one `RTCPeerConnection` per screen with the very tracks
  WHIP publishes: scene, overlays, processed sound and mute included. Nothing is composed twice.
- H.264 is chosen on the sender itself. Codec preferences are not enough for the side that answers: Chromium sends the
  first codec of the offer (VP8).
- `WebRtcHideLocalIpsWithMdns` is off for this application, so the answer carries plain addresses.

## Rules

- Four screens at most, one encoding each. Beyond that the screen is refused and stays on the relay.
- The broadcast comes first. When its own encoder lacks CPU for 5 seconds in a row, the latest screen is let go and none
  is taken for 2 minutes. A slow uplink is no reason: that screen would then load the internet connection even more.
- A rehearsal is never sent to a screen, and neither is a live composed by the server.
- All screens are closed at the end of the live, when the server says this device does not feed the live (`409`), and on
  quit.
- An older server answers `404`: the normal polling goes on, and the route is tried again every 5 minutes.

## Scenes taken in the web control room

The same long poll makes the studio read the live state as soon as it changes. The 3 s polling stays as a safety net.
Every scene is rendered ahead, one per second once the likely ones are ready, so a scene never waits for its picture. The
fade itself is the server's choreography (`contract/studio.json`): 1.05 s, of which the first 0.35 s show no change
between two full screens.

Measured in the application on one Mac, against a simulated server, from the change on the server to the picture received
(five scenes; template pages answered in 150 ms):

| | Before | Now |
|---|---|---|
| The picture starts to change | 0.6 to 3.4 s | 0.2 to 0.5 s |
| The new scene is complete (fade included) | 1.0 to 4.0 s | 0.8 to 0.9 s |
